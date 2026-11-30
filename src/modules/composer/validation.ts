import { execFile } from 'node:child_process';
import { access, mkdir, symlink } from 'node:fs/promises';
import { join, posix, sep } from 'node:path';
import { env, l10n } from 'vscode';
import { ComposerGit, type Snapshot, withScratch } from './git';
import { mapConcurrent } from './mapConcurrent';
import { Draft, Group, Plan } from './plan';

interface Issue { file?: string; line?: number; code: string; message: string; missing?: string }
export interface DraftCheck { checks: string[]; issues: Issue[]; existing: number; skipped?: string }
export type CheckProgress = (index: number, result?: DraftCheck) => void;
export type TreeCheck = Omit<DraftCheck, 'existing'>;
const manifests = /(^|\/)(package|composer)\.json$/;

function runCompiler(library: string, root: string, configs: string[], signal: AbortSignal): Promise<Issue[]> {
    return new Promise((accept, reject) => {
        const child = execFile(process.execPath, [join(__dirname, 'typecheck.js'), library, root], {
            cwd: root, signal, timeout: 60000, maxBuffer: 8 * 1024 * 1024,
            env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', NODE_OPTIONS: '', NODE_PATH: '' },
        }, (err, data, stderr) => {
            if (err) { reject(new Error(stderr.trim() || err.message)); return; }
            try { accept(JSON.parse(data)); } catch (error) { reject(error); }
        });
        child.stdin?.on('error', () => {});
        child.stdin?.end(JSON.stringify(configs));
    });
}

async function checkTree(git: ComposerGit, tree: string, signal: AbortSignal): Promise<TreeCheck> {
    signal.throwIfAborted();
    const paths = (await git.text(['ls-tree', '-r', '-z', '--name-only', tree])).split('\0');
    const checks = ['Git'];
    const issues: Issue[] = [];
    for (const path of paths.filter(p => manifests.test(p))) {
        const contents = await git.text(['cat-file', 'blob', tree + ':' + path]);
        try { JSON.parse(contents); }
        catch { issues.push({ file: path, code: 'JSON', message: l10n.t('Invalid JSON syntax.') }); }
    }
    if (paths.some(p => manifests.test(p))) { checks.push('JSON'); }
    const configs = paths.filter(p => posix.basename(p) === 'tsconfig.json' && !p.split('/').includes('node_modules'));
    if (!configs.length) { return { checks, issues }; }
    const library = join(env.appRoot, 'extensions', 'node_modules', 'typescript', 'lib', 'typescript.js');
    try {
        await access(library);
        const found = await withScratch(async dir => {
            const root = join(dir, 'source'), index = join(dir, 'index');
            await mkdir(root);
            await git.run(['read-tree', tree], undefined, index);
            await git.run(['checkout-index', '--all', '--prefix=' + root + sep], undefined, index);
            // Mirror installed dependency locations for root projects and nested workspaces.
            const dirs = new Set(['.']);
            for (const path of paths.filter(p => configs.includes(p) || posix.basename(p) === 'package.json')) {
                for (let parent = posix.dirname(path); !dirs.has(parent); parent = posix.dirname(parent)) { dirs.add(parent); }
            }
            for (const folder of dirs) {
                const deps = join(git.root, folder, 'node_modules');
                try { await access(deps); await symlink(deps, join(root, folder, 'node_modules'), 'junction'); }
                catch (err) { if (!['EEXIST', 'ENOENT'].includes((err as NodeJS.ErrnoException).code ?? '')) { throw err; } }
            }
            return runCompiler(library, root, configs, signal);
        });
        checks.push('TypeScript');
        issues.push(...found);
    } catch (err) {
        signal.throwIfAborted();
        return { checks, issues, skipped: l10n.t('TypeScript check unavailable. {0}', String(err).slice(0, 300)) };
    }
    return { checks, issues };
}
function key(issue: Issue) { return JSON.stringify([issue.file, issue.code, issue.message]); }

function issueCounts(issues: Issue[]) {
    const counts = new Map<string, number>();
    for (const issue of issues) {
        const id = key(issue);
        counts.set(id, (counts.get(id) ?? 0) + 1);
    }
    return counts;
}

function excessIssues(issues: Issue[], reference: ReadonlyMap<string, number>) {
    const remaining = new Map(reference);
    return issues.filter(issue => {
        const id = key(issue), count = remaining.get(id) ?? 0;
        if (!count) { return true; }
        remaining.set(id, count - 1);
        return false;
    });
}

export class SequenceValidator {
    private readonly cache = new Map<string, TreeCheck>();
    private target?: { tree: string; ready: Promise<void> };
    constructor(private readonly git: ComposerGit, private readonly signal: AbortSignal, private readonly previous?: Plan) {}
    private async result(tree: string) {
        const cached = this.cache.get(tree);
        if (cached) { return cached; }
        const result = await checkTree(this.git, tree, this.signal);
        this.cache.set(tree, result);
        return result;
    }
    private async warm(tree: string) {
        // verify() retries a failed speculative read and reports a persistent error.
        try { await this.result(tree); } catch { /* Planning can still finish. */ }
    }
    prepareSnapshot({ base, target }: Snapshot): Promise<void> {
        const baseReady = this.warm(base);
        // Both endpoint trees are known before the model assigns any edits.
        if (target !== base) { this.target = { tree: target, ready: this.warm(target) }; }
        return baseReady;
    }
    async verify(plan: Plan, report: (text: string) => void, onCheck?: CheckProgress): Promise<Plan> {
        this.signal.throwIfAborted();
        // A new capture starts a new review. Only reuse completed checks within the same captured snapshot.
        const previous = this.previous?.snapshot === plan.snapshot ? this.previous : undefined;
        const reusable = new Map<string, DraftCheck>();
        if (previous?.baseline && !previous.baseline.skipped) {
            this.cache.set(plan.snapshot.base, previous.baseline);
            for (const draft of previous.drafts) {
                if (draft.check && !draft.check.skipped) { reusable.set(draft.tree, draft.check); }
            }
        }
        if (!this.cache.has(plan.snapshot.base)) { report(l10n.t('Checking the starting tree…')); }
        const base = await this.result(plan.snapshot.base);
        const baselineCounts = issueCounts(base.issues);
        const verifyDraft = async (draft: Draft, index: number): Promise<Draft> => {
            this.signal.throwIfAborted();
            const checked = reusable.get(draft.tree);
            if (checked) { onCheck?.(index, checked); return { ...draft, check: checked }; }
            if (onCheck) { onCheck(index); }
            else { report(l10n.t('Checking commit {0} of {1}…', index + 1, plan.drafts.length)); }
            if (this.target?.tree === draft.tree) { await this.target.ready; }
            const result = await this.result(draft.tree);
            this.signal.throwIfAborted();
            const missingBaseline = result.checks.includes('TypeScript') ? base.skipped : undefined;
            const comparable = missingBaseline ? result.issues.filter(issue => !issue.code.startsWith('TS')) : result.issues;
            const issues = excessIssues(comparable, baselineCounts);
            const check = { ...result, issues, existing: comparable.length - issues.length,
                ...(missingBaseline ? { skipped: l10n.t('Starting version: {0}', missingBaseline) } : {}) };
            onCheck?.(index, check);
            return { ...draft, check };
        };

        const drafts = [...plan.drafts];
        const order = [...drafts.keys()];
        // Put the already-running final check in the first pair of workers. With one or
        // two drafts it already has a slot, so keep their original progress order.
        if (this.target && order.length > 2 && this.target.tree === drafts.at(-1)?.tree) {
            order.unshift(order.pop()!);
        }
        await mapConcurrent(order, 2, async index => { drafts[index] = await verifyDraft(drafts[index], index); });
        return { ...plan, drafts, baseline: base };
    }
}

function intermediateIssues(plan: Plan) {
    const final = plan.drafts.at(-1)?.check;
    if (!final) { return []; }
    const counts = issueCounts(final.issues);
    return plan.drafts.slice(0, -1).flatMap((draft, index) =>
        excessIssues(draft.check?.issues ?? [], counts)
            .filter(issue => !final.skipped || !issue.code.startsWith('TS'))
            .map(issue => ({ index, issue })));
}

export function dependencyOrder(plan: Plan): Group[] | undefined {
    for (const { index, issue } of intermediateIssues(plan)) {
        if (plan.drafts[index].locked || !issue.missing) { continue; }
        const stem = issue.missing.replace(/\.[cm]?jsx?$/, '');
        const candidates = new Set([issue.missing, ...['ts', 'tsx', 'mts', 'cts', 'js', 'jsx', 'mjs', 'cjs', 'json'].flatMap(ext =>
            [stem + '.' + ext, stem + '/index.' + ext])]);
        for (let i = index + 1; i < plan.drafts.length && !plan.drafts[i].locked; i++) {
            if (!plan.drafts[i].files.some(file => candidates.has(file.path))) { continue; }
            const reordered = [...plan.drafts];
            reordered.splice(index, 0, ...reordered.splice(i, 1));
            return reordered;
        }
    }
}
export function intermediateErrors(plan: Plan): string[] {
    return intermediateIssues(plan).map(({ index, issue }) =>
        '#' + (index + 1) + ' ' + (issue.file ?? '') + ' ' + issue.code + ' ' + issue.message);
}
