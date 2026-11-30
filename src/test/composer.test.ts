import * as assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ComposerGit, Scope, withScratch } from '../modules/composer/git';
import { collectChanges } from '../modules/composer/changes';
import { ModelResponseError } from '../modules/adaptor/BaseAdaptor';
import { requestedDraftCount } from '../modules/composer/draftCount';
import { DraftPreview, DraftProgress } from '../modules/composer/draftPreview';
import { buildPlan, parseGroups } from '../modules/composer/plan';
import { draftSource, mergeUnlocked, moveEdits, reorder } from '../modules/composer/curation';
import { plannerRequest, planGroups, requestsMessageEdit } from '../modules/composer/planner';
import { dependencyOrder, intermediateErrors, SequenceValidator } from '../modules/composer/validation';
import { applyPlan } from '../modules/composer/apply';

suite('Split commits', function () {
    this.timeout(30000);
    let root: string, git: ComposerGit;
    const filename = 'settings with spaces.ts';
    const original = 'const retries = 0;\r\nconst panel = false;';
    const target = 'const retries = 3;\r\nconst panel = true;';
    const file = () => join(root, filename);
    setup(async () => {
        root = await realpath(await mkdtemp(join(tmpdir(), 'pilot-compose-test-')));
        git = new ComposerGit(root, 'git');
        await git.run(['init', '-q', '-b', 'main']);
        await git.run(['config', 'user.name', 'Split Test']);
        await git.run(['config', 'user.email', 'split@example.invalid']);
        await git.run(['config', 'commit.gpgSign', 'false']);
        await git.run(['config', 'core.autocrlf', 'false']);
        await git.run(['config', 'core.hooksPath', join(root, '.git', 'hooks')]);
    });
    teardown(async () => { await rm(root, { recursive: true, force: true }); });

    async function stagePair() {
        await writeFile(file(), original);
        await git.run(['add', '--', filename]);
        await git.run(['commit', '-qm', 'Initial']);
        await writeFile(file(), target);
        await git.run(['add', '--', filename]);
    }
    async function source(scope: Scope) {
        const snapshot = await withScratch(dir => git.capture(scope, join(dir, 'index')));
        return { snapshot, files: await collectChanges(git, snapshot) };
    }
    function intent(purpose: string, anchorEdit: number) {
        return { purpose, anchorEdit, paths: [], dependsOn: [] };
    }
    async function pair() {
        const { snapshot, files } = await source('staged');
        const groups = parseGroups(JSON.stringify({ commits: [
            { message: 'fix: enable retries', edits: [1] }, { message: 'feat: enable panel', edits: [2] },
        ] }), files);
        return buildPlan(git, snapshot, files, groups);
    }

    test('Previews adjacent replacements separately, then creates the exact reviewed chain and preserves unstaged edits', async () => {
        await stagePair();
        const before = await git.text(['rev-parse', 'HEAD']);
        const worktreeText = target + '\n// local WIP';
        await writeFile(file(), worktreeText);
        const plan = await pair();
        assert.equal(await git.text(['rev-parse', 'HEAD']), before);
        assert.equal((await git.run(['show', ':' + filename])).toString(), target);
        assert.match(plan.drafts[0].files[0].patch, /\+const retries = 3/);
        assert.doesNotMatch(plan.drafts[0].files[0].patch, /\+const panel = true/);
        assert.match(plan.drafts[1].files[0].patch, /\+const panel = true/);
        plan.drafts[0].message = 'fix: retry requests\n\nHandle temporary failures.';
        await applyPlan(git, plan, false);
        assert.equal(await git.text(['log', '-1', '--format=%B', 'HEAD^']), plan.drafts[0].message);
        assert.equal((await git.run(['show', 'HEAD^:' + filename])).toString(), original.replace('0','3'));
        assert.equal((await git.run(['show', 'HEAD:' + filename])).toString(), target);
        assert.equal(await readFile(file(), 'utf8'), worktreeText);
        assert.equal(await git.text(['diff', '--cached']), '');
    });

    test('Reuses complete file blobs and hashes only intermediate contents', async () => {
        await stagePair();
        await writeFile(join(root, 'extra.md'), 'one new file\n');
        const { snapshot, files } = await source('working');
        const editIds = files.find(f => f.after.path === filename)!.edits.map(edit => edit.id);
        const extra = files.find(f => f.after.path === 'extra.md')!.edits[0].id;
        const run = git.run.bind(git);
        const hashed: string[] = [];
        git.run = (args, data, index) => {
            if (args[0] === 'hash-object') { hashed.push(String(data)); }
            return run(args, data, index);
        };
        const plan = await buildPlan(git, snapshot, files, [
            { message: 'Retry requests', edits: [extra, editIds[0]] },
            { message: 'Show panel', edits: [editIds[1]] },
        ]);
        assert.deepEqual(hashed, [original.replace('0', '3')]);
        assert.equal(plan.drafts[1].tree, snapshot.target);
    });

    test('Includes untracked files in working-tree scope and supports first commits on an unborn branch', async () => {
        await writeFile(file(), target);
        await writeFile(join(root,'image.bin'), Buffer.from([0,255,4]));
        const { snapshot, files } = await source('working');
        const groups = files.map(f => ({ message: 'add ' + f.after.path, edits: f.edits.map(e => e.id) }));
        const plan = await buildPlan(git, snapshot, files, groups);
        assert.equal(await git.text(['ls-files']), '');
        await applyPlan(git, plan, false);
        assert.equal(await git.text(['rev-list','--count','HEAD']), '2');
        assert.equal(await git.text(['status','--porcelain']), '');
        assert.deepEqual(await git.run(['show','HEAD:image.bin']), Buffer.from([0,255,4]));
        assert.equal(await git.text(['for-each-ref', 'refs/smart-git-pilot']), '');
    });

    test('Rejects omitted, duplicate and invented edit IDs', async () => {
        await stagePair();
        const { files } = await source('staged');
        assert.equal(files[0].edits.length, 2);
        for (const edits of [[1],[1,1,2],[1,2,3],['1-999999999'],[0],[]]) {
            assert.throws(() => parseGroups(JSON.stringify({ commits: [{ message: 'x', edits }] }), files));
        }
        assert.deepEqual(parseGroups('{"commits":[{"message":"x","edits":["1-2"]}]}', files)[0].edits, [1,2]);
    });

    test('Reorders and moves only the selected draft’s share of a file, including into a new draft', async () => {
        await stagePair();
        const extra = ['guide.md', 'widget.ts'];
        for (const path of extra) { await writeFile(join(root, path), path); }
        const { snapshot, files } = await source('working');
        const ids = (path: string) => files.find(f => f.after.path === path)!.edits.map(e => e.id);
        const [retry, panel] = ids(filename);
        const plan = await buildPlan(git, snapshot, files, [
            { message: 'Keep my message', edits: [retry, ...ids(extra[0])] },
            { message: 'Enable panel', edits: [panel] }, { message: 'Show widget', edits: ids(extra[1]) },
        ]);
        const split = moveEdits(plan, 0, plan.drafts[0].files.find(f => f.path === filename)!.ids, 'new');
        assert.equal(split.active, 1);
        let next = await buildPlan(git, snapshot, files, split.groups);
        assert.equal(next.drafts.length, 4);
        assert.equal(next.drafts[0].message, 'Keep my message');
        assert.deepEqual(next.drafts[1].edits, [retry]);
        assert.deepEqual(next.drafts[2].edits, [panel]);
        next = await buildPlan(git, snapshot, files, reorder(next, 2, 0));
        assert.match(next.drafts[0].files[0].patch, /\+const panel = true/);
        assert.doesNotMatch(next.drafts[0].files[0].patch, /\+const retries = 3/);
        const merge = moveEdits(next, 0, next.drafts[0].files[0].ids, 3);
        assert.equal(merge.active, 2);
        const merged = await buildPlan(git, snapshot, files, merge.groups);
        assert.equal(merged.drafts.length, 3);
        assert.equal(merged.drafts.at(-1)?.tree, snapshot.target);
        assert.throws(() => moveEdits(merged, 0, [-1], 1));
        assert.throws(() => moveEdits(merged, 0, merged.drafts[0].files[0].ids, 'new'));
        assert.equal(await git.text(['rev-parse', 'HEAD']), snapshot.head);
    });

    test('Moves a block or an adjacent line pair from the only file and recalculates locations after earlier insertions', async () => {
        const gap = Array.from({length: 8}, (_, i) => 'context ' + i);
        const originalLines = ['header', 'first', 'second', ...gap, 'last'];
        const updated = ['new header', 'header', 'FIRST', 'SECOND', ...gap, 'LAST'];
        await writeFile(file(), originalLines.join('\r\n'));
        await git.run(['add', '--', filename]);
        await git.run(['commit', '-qm', 'Initial']);
        await writeFile(file(), updated.join('\r\n'));
        const { snapshot, files } = await source('working');
        const [header, first, second, last] = files[0].edits.map(e => e.id);
        let plan = await buildPlan(git, snapshot, files, [
            { message: 'Add header', edits: [header] }, { message: 'Keep this title', edits: [first, second, last] },
        ]);
        const [pair, tail] = plan.drafts[1].files[0].blocks!;
        assert.deepEqual(pair.units.map(unit => unit.id), [first, second]);
        assert.deepEqual([pair.oldStart, pair.newStart, pair.removed, pair.added], [2, 2, 2, 2]);
        assert.deepEqual(pair.units[0], { id: first, removed: ['first\r\n'], added: ['FIRST\r\n'] });
        assert.deepEqual(tail.units[0], { id: last, removed: ['last'], added: ['LAST'] });
        assert.throws(() => moveEdits(plan, 1, [header], 'new'));
        assert.throws(() => moveEdits(plan, 1, [first, first], 'new'));
        const blockMove = moveEdits(plan, 1, tail.units.map(unit => unit.id), 'new');
        plan = await buildPlan(git, snapshot, files, blockMove.groups);
        const lineMove = moveEdits(plan, 1, [first], 2);
        plan = await buildPlan(git, snapshot, files, lineMove.groups);
        assert.equal(plan.drafts[1].message, 'Keep this title');
        assert.deepEqual(plan.drafts[1].edits, [second]);
        assert.match(plan.drafts[1].files[0].patch, /\+SECOND/);
        assert.doesNotMatch(plan.drafts[1].files[0].patch, /\+FIRST|\+LAST/);
        assert.equal((await git.run(['show', plan.drafts[1].tree + ':' + filename])).toString(),
            ['new header', 'header', 'first', 'SECOND', ...gap, 'last'].join('\r\n'));
        assert.equal(plan.drafts[2].tree, snapshot.target);
        assert.equal(await git.text(['rev-parse','HEAD']), snapshot.head);
        assert.equal(await git.text(['write-tree']), snapshot.staged);
    });

    test('Treats header-like text after a Unicode separator or bare CR as file content', async () => {
        await writeFile(file(), 'old value\n');
        await git.run(['add', '.']);
        await git.run(['commit', '-qm', 'Original text']);
        const line = 'new value\u2028@@ -88 +88 @@ example\rdiff --git a/not-a-file b/not-a-file\n';
        await writeFile(file(), line);
        const { snapshot, files } = await source('working');
        assert.equal(files[0].edits.length, 1);
        const plan = await buildPlan(git, snapshot, files, [{ message: 'Update text', edits: [1] }]);
        assert.deepEqual(plan.drafts[0].files.map(f => f.path), [filename]);
        assert.ok(plan.drafts[0].files[0].patch.includes('+' + line));
        assert.equal(plan.drafts[0].tree, snapshot.target);
    });

    test('Tracks interleaved lines of a new file and keeps an indivisible binary change whole', async () => {
        await writeFile(file(), 'same\nsame\nlast');
        await writeFile(join(root, 'image.bin'), Buffer.from([0,12,255]));
        const { snapshot, files } = await source('working');
        const [one, two, three] = files.find(f => f.after.path === filename)!.edits.map(e => e.id);
        const binary = files.find(f => f.after.path === 'image.bin')!.edits[0].id;
        const plan = await buildPlan(git, snapshot, files, [
            { message: 'Keep middle line', edits: [two] }, { message: 'Add remaining changes', edits: [one, three, binary] },
        ]);
        const binaryFile = plan.drafts[1].files.find(f => f.path === 'image.bin')!;
        assert.deepEqual(binaryFile.ids, [binary]);
        assert.equal(binaryFile.blocks, undefined);
        const blocks = plan.drafts[1].files.find(f => f.path === filename)!.blocks!;
        assert.deepEqual(blocks.map(b => [b.oldStart, b.newStart, b.units[0].id]), [[0,0,one],[1,2,three]]);
        assert.equal(plan.drafts[1].tree, snapshot.target);
    });

    test('A targeted AI split uses only the selected IDs, including nonconsecutive IDs', async () => {
        for (const path of ['a','b','c','d']) { await writeFile(join(root, path), path); }
        const { files } = await source('working');
        const subset = draftSource(files, [2,4]);
        const parse = (ids: number[]) => parseGroups(JSON.stringify({ commits: ids.map(id =>
            ({ message: 'part ' + id, edits: [id] })) }), subset);
        assert.equal(parse([4,2]).length, 2);
        assert.throws(() => parse([2,3]));
        assert.throws(() => parse([2]));
        const draft = { message: 'Current subject', edits: [2,4] };
        const request = plannerRequest({ model: 'model', files: subset, convention: 'Use Chinese.', guidance: 'Separate the fixes', previous: [draft], split: true })('Split');
        const prefix = request.messages[0].content;
        assert.ok(Array.isArray(prefix));
        const input = { ...JSON.parse(prefix[0].text), ...JSON.parse(String(request.messages[1].content)) };
        assert.deepEqual(input.files.map((f: {path: string}) => f.path), ['b','d']);
        assert.equal(input.guidance, 'Separate the fixes');
        assert.equal(input.messageStyle, 'Use Chinese.');
        assert.ok(!request.system?.includes(input.messageStyle));
        assert.deepEqual(input.previousDrafts, [draft]);
    });

    test('Locked boundaries preserve the reviewed patch even when both sides touch the same file', async () => {
        await writeFile(file(), 'one\ntwo\nthree\nfour\nfive');
        const { snapshot, files } = await source('working');
        const groups = [1,2,3,4,5].map(id => ({ message: 'Draft ' + id, edits: [id], locked: id === 3 }));
        const plan = await buildPlan(git, snapshot, files, groups);
        const revised = mergeUnlocked(groups, [{ message: 'Last', edits: [4,5] }, { message: 'First', edits: [1,2] }]);
        const next = await buildPlan(git, snapshot, files, revised);
        assert.deepEqual(next.drafts[1], plan.drafts[2]);
        assert.throws(() => mergeUnlocked(groups, [{ message: 'Both sides', edits: [2,4] }]));
        assert.throws(() => moveEdits(plan, 0, [1], 3));
        assert.throws(() => reorder(plan, 4, 0));
        assert.throws(() => moveEdits(plan, 2, [3], 3));
    });

    test('Recognizes message edits without dropping additional grouping instructions', () => {
        for (const text of ['只把提交说明改成中文，保持原分组', '把提交信息改为中文，保持原分组',
            '不要重新分组，只改提交说明', '只改提交说明，不要移动文件', '不改分組，只翻譯提交訊息',
            "Don't regroup, only translate the commit messages", 'Rewrite the commit titles without changing the grouping',
            'Only change the commit messages', 'Rewrite the commit titles and preserve the existing order']) {
            assert.equal(requestsMessageEdit(text), true, text);
        }
        for (const text of ['不要只改提交说明，还要重新分组', '只改提交说明和分组', '只改提交按钮的颜色',
            '不要重新分组，但要调整顺序和提交说明', "Don't only edit the commit messages",
            "Don't regroup, but move the tests and update the commit messages",
            'Only change the commit messages and change the grouping',
            'Only change the commit messages and move the tests to the last draft']) {
            assert.equal(requestsMessageEdit(text), false, text);
        }
    });

    test('Limits a 50-file refinement to the one unlocked diff and keeps locked paths as context', async () => {
        await Promise.all(Array.from({ length: 50 }, (_, i) =>
            writeFile(join(root, 'file-' + i.toString().padStart(2, '0')), 'unique contents ' + i)));
        const { files } = await source('working');
        const previous = files.map((f, index) => ({ message: 'Draft ' + index, edits: f.edits.map(e => e.id), locked: index < 49 }));
        const request = plannerRequest({ model: 'test', files, previous, guidance: '', convention: '' })('Revise');
        const data = request.messages[0].content;
        assert.ok(Array.isArray(data));
        const { files: sent } = JSON.parse(data[0].text);
        assert.deepEqual(sent.map((f: {path: string}) => f.path), ['file-49']);
        assert.deepEqual(JSON.parse(String(request.messages[1].content)).previousDrafts[0],
            { message: 'Draft 0', locked: true, paths: ['file-00'] });
    });

    test('Recognizes explicit commit counts separately from file counts, approximate requests and ranges', () => {
        for (const [guidance, count] of [
            ['拆分3个', 3], ['不要漏掉测试并拆成3笔提交', 3], ['分三次提交', 3], ['请分 3 个 commit', 3],
            ['拆成3个提交太多了，改成2个', 2], ['先拆成5笔提交，再改成3笔提交', 3], ['请把 5 个文件拆成三个提交，测试随实现。', 3], ['請拆成兩筆獨立提交', 2],
            ['提交数量：１２', 12], ['拆分成十一笔提交', 11], ['Make two commits', 2],
            ['Group the changes into exactly 3 atomic commits.', 3], ['split into three', 3], ['3 commits', 3],
            ['Split into 3 commits with tests in each.', 3], ['请按以下说明拆分3个提交', 3],
        ] as const) { assert.equal(requestedDraftCount(guidance), count, guidance); }
        for (const guidance of ['拆分3个文件', '3 commits already exist', '最多拆成3个提交', '拆成3至5笔',
            '大概三笔提交', 'Please split into at least 3 commits', 'Do not split into three commits',
            'Split into three or four commits', 'For each module make 3 commits', 'Fix issue #3', '']) {
            assert.equal(requestedDraftCount(guidance), undefined, guidance);
        }
    });

    test('Enforces three requested drafts during analysis and grouping, including correction and infeasible counts', async () => {
        for (const path of ['a', 'b', 'c', 'd', 'e']) { await writeFile(join(root, path), path); }
        const { files, snapshot } = await source('working');
        const ctx = { files, model: 'model', convention: '', guidance: '拆分3个' };
        const five = [1, 2, 3, 4, 5].map(id => ({ message: 'Edit ' + id, edits: [id] }));
        const three = [five[0], five[1], { message: 'Support', edits: [3, 4, 5] }];
        const analysis = (groups: typeof five) => JSON.stringify({ drafts: groups.map(g => intent(g.message, g.edits[0])) });
        const replies = [analysis(five), analysis(three), JSON.stringify({ commits: five }), JSON.stringify({ commits: three })];
        const attempts: string[] = [];
        const result = await planGroups(ctx, { instructions: [] }, async (request, { step, attempt }) => {
            const { context } = JSON.parse(String(request.messages[1].content));
            if (attempt === 2) {
                assert.match(context.error, /3.*5/);
                assert.equal(context.context.requiredEditableDraftCount, 3);
            } else { assert.equal(context.requiredEditableDraftCount, 3); }
            attempts.push(step + attempt);
            return replies.shift()!;
        }, () => {});
        assert.deepEqual(attempts, ['analyze_changes1', 'analyze_changes2', 'group_drafts1', 'group_drafts2']);
        assert.deepEqual(result.groups, three);
        const plan = await buildPlan(git, snapshot, files, result.groups);
        assert.equal(plan.drafts.at(-1)?.tree, snapshot.target);
        await assert.rejects(planGroups(ctx, { instructions: [] }, async () => analysis(five), () => {}), /3.*5/);
        let calls = 0;
        await assert.rejects(planGroups({ ...ctx, guidance: '拆成6笔提交' }, { instructions: [] },
            async () => { calls++; return ''; }, () => {}), /6.*1.*5/);
        assert.equal(calls, 0);

        // A follow-up without a new count must not silently discard the initial requirement.
        assert.equal(result.session.requiredCount, 3);
        await assert.rejects(planGroups({ ...ctx, previous: three, guidance: 'Put related work together' }, result.session,
            async () => JSON.stringify({ commits: five }), () => {}, { mode: 'refine' }), /3.*5/);
        const corrected = await planGroups({ ...ctx, previous: three, guidance: '改成2个' }, result.session,
            async () => JSON.stringify({ commits: [five[0], { message: 'Rest', edits: [2,3,4,5] }] }), () => {}, { mode: 'refine' });
        assert.equal(corrected.session.requiredCount, 2);
        await assert.rejects(planGroups({ ...ctx, targetCount: 4 }, { instructions: [] },
            async () => analysis(three), () => {}), /4.*3/);
        const previous = [three[0], { ...three[1], locked: true }, three[2]];
        await assert.rejects(planGroups({ ...ctx, previous, guidance: 'Make two commits' }, result.session,
            async () => { calls++; return ''; }, () => {}, { mode: 'refine' }), /2.*3.*5/);
        assert.equal(calls, 0);
        const refined = await planGroups({ ...ctx, previous }, result.session, async req => {
            assert.equal(JSON.parse(String(req.messages[1].content)).context.requiredEditableDraftCount, 2);
            return JSON.stringify({ commits: [three[0], three[2]] });
        }, () => {}, { mode: 'refine' });
        assert.deepEqual(refined.groups, previous);
    });

    test('Validates complete analysis assignments, splits within a file and orders prerequisites locally', async () => {
        await writeFile(file(), 'a\nb\nc\nd');
        const { files, snapshot } = await source('working');
        const drafts = [
            { purpose: 'Consumer', anchorEdit: 1, dependsOn: [2], message: 'Use API', edits: [1,3] },
            { purpose: 'API', anchorEdit: 2, dependsOn: [], message: 'Provide API', edits: [2,4] },
        ];
        const steps: string[] = [];
        const result = await planGroups({ files, guidance: 'two commits', convention: '', model: 'test' },
            { instructions: [] }, async (_, call) => { steps.push(call.step); return JSON.stringify({ drafts }); }, () => {});
        assert.deepEqual(steps, ['analyze_changes']);
        assert.deepEqual(result.groups.map(g => g.edits), [[2,4],[1,3]]);
        assert.equal(result.session.analysis?.some(d => 'edits' in d), false);
        const plan = await buildPlan(git, snapshot, files, result.groups);
        assert.equal(plan.drafts[1].tree, snapshot.target);
    });

    test('Falls back to grouping on incomplete, overlapping, unknown, or mismatched anchor assignments', async () => {
        await writeFile(file(), 'a\nb\nc');
        const { files } = await source('working');
        const intents = [intent('First', 1), intent('Second', 2)];
        const valid = [{ message: 'First', edits: [1,3] }, { message: 'Second', edits: [2] }];
        for (const spans of [[[1],[2]], [[1,3],[2,3]], [[1,4],[2]], [[2],[1,3]]]) {
            const calls: string[] = [];
            const result = await planGroups({ files, guidance: 'two commits', convention: '', model: 'test' },
                { instructions: [] }, async (_, call) => {
                    calls.push(call.step);
                    return call.step === 'analyze_changes' ? JSON.stringify({ drafts: intents.map((d,i) =>
                        ({ ...d, message: d.purpose, edits: spans[i] })) }) : JSON.stringify({ commits: valid });
                }, () => {});
            assert.deepEqual(calls, ['analyze_changes', 'group_drafts']);
            assert.deepEqual(result.groups, valid);
        }
    });

    test('Recovers once from a model output limit with a lean analysis, and propagates other provider errors', async () => {
        await writeFile(file(), 'a\nb');
        const { files } = await source('working');
        const ctx = { files, guidance: 'two commits', convention: '', model: 'test' };
        const calls: string[] = [];
        const result = await planGroups(ctx, { instructions: [] }, async (req, call) => {
            calls.push(call.step);
            if (call.step === 'analyze_changes' && call.attempt === 1) { throw new ModelResponseError('output limit', null, true); }
            if (call.step === 'analyze_changes') {
                assert.match(String(req.messages.at(-1)?.content), /without message or edits/);
                return JSON.stringify({ drafts: [intent('A', 1),intent('B', 2)] });
            }
            return JSON.stringify({ commits: [{ message: 'A', edits: [1] }, { message: 'B', edits: [2] }] });
        }, () => {});
        assert.deepEqual(calls, ['analyze_changes','analyze_changes','group_drafts']);
        assert.equal(result.groups.length, 2);
        let attempts = 0;
        await assert.rejects(planGroups(ctx, { instructions: [] }, async () => {
            attempts++; throw new ModelResponseError('connection closed', null);
        }, () => {}), /connection closed/);
        assert.equal(attempts, 1);
    });

    test('Falls back on a dependency cycle and keeps the diff prefix stable on retry', async () => {
        for (const path of ['a','b']) { await writeFile(join(root, path), path); }
        const { files } = await source('working');
        const ctx = { files, model: 'model', convention: '', guidance: '' };
        const replies = [
            JSON.stringify({ drafts: [{ ...intent('A', 1), dependsOn: [2] }, { ...intent('B', 2), dependsOn: [1] }] }),
            '{"commits":[{"message":"A","edits":[1]},{"message":"B","edits":[2]}]}',
            '{"order":[2,2]}', '{"order":[2,1]}',
        ];
        const requests = [];
        const result = await planGroups(ctx, { instructions: [] }, async req => {
            requests.push(req);
            assert.deepEqual(req.messages[0], plannerRequest(ctx)('').messages[0]);
            return replies.shift()!;
        }, () => {});
        assert.equal(requests.length, 4);
        assert.deepEqual(result.groups.map(g => g.message), ['B','A']);
    });

    test('Discards an incomplete preview on retry and reconciles the final dependency order', async () => {
        for (const path of ['a', 'b']) { await writeFile(join(root, path), path); }
        const { files } = await source('working');
        const events: DraftProgress[] = [];
        const preview = new DraftPreview(files, event => events.push(event));
        const ctx = { files, model: 'model', convention: '', guidance: '' };
        const replies = [
            '{}',
            JSON.stringify({ drafts: [
                { ...intent('A', 1), dependsOn: [2], supportingThemes: [{ purpose: 'Tests', reason: 'They verify A.' }] }, intent('B', 2),
            ] }),
            '{"commits":[{"message":"Rejected","edits":[1]},{"message":"Overlap","edits":[1]}]}',
            '{"commits":[{"message":"A","edits":[1]},{"message":"B","edits":[2]}]}',
        ];
        const steps: string[] = [];
        const result = await planGroups(ctx, { instructions: [] }, async (_request, _context, onText) => {
            const raw = replies.shift()!;
            for (const ch of raw) { onText?.(ch); }
            return raw;
        }, (_message, step) => {
            if (step && steps.at(-1) !== step) { steps.push(step); }
        }, { preview });
        assert.deepEqual(steps, ['analysis', 'analysisRetry', 'grouping', 'groupingRetry']);
        assert.equal(replies.length, 0);
        assert.equal(result.session.analysis?.length, 2);
        assert.deepEqual(result.groups.map(group => group.message), ['B', 'A']);
        assert.deepEqual(events.map(event => event.type === 'append' ? event.draft.message :
            event.type === 'replace' ? event.drafts.map(d => d.message) : event.type), ['Rejected', [], 'A', 'B', ['B','A']]);
    });

    test('Keeps five planned purposes distinct when the grouping model attempts to collapse them into two drafts', async () => {
        const purposes = ['Transport', 'Settings', 'Blame', 'Branches', 'Splitting'];
        for (const path of ['a','b','c','d','e','f']) { await writeFile(join(root, path), path); }
        const { files, snapshot } = await source('working');
        const ctx = { files, model: 'model', convention: '', guidance: '' };
        const drafts = purposes.map((purpose, i) => intent(purpose, i + 1));
        const groups = purposes.map((message, i) => ({ message, edits: i === 0 ? [1, 6] : [i + 1] }));
        const replies = [
            JSON.stringify({ drafts: [{ ...drafts[0], supportingThemes: [{ purpose: 'Transport tests' }] }, ...drafts.slice(1)] }),
            JSON.stringify({ drafts: [{ ...drafts[0], supportingThemes: [{ purpose: 'Transport tests', reason: 'They verify the transport.' }] }, ...drafts.slice(1)] }),
            JSON.stringify({ commits: [{ message: 'All features', edits: ['1-4'] }, { message: 'The rest', edits: [5, 6] }] }),
            JSON.stringify({ commits: groups }),
        ];
        const streamed: string[] = [];
        const progress: string[] = [];
        const preview = new DraftPreview(files, event => { if (event.type === 'append') { streamed.push(event.draft.message); } });
        const result = await planGroups(ctx, { instructions: [] }, async (_request, _context, onText) => {
            const reply = replies.shift()!;
            onText?.(reply);
            return reply;
        }, message => progress.push(message), { preview });
        assert.deepEqual(streamed, purposes);
        assert.deepEqual(result.groups, groups);
        assert.ok(progress.some(text => text.includes('6') && text.includes('5')));
        assert.equal(replies.length, 0);
        const plan = await buildPlan(git, snapshot, files, result.groups);
        assert.equal(plan.drafts.at(-1)?.tree, snapshot.target);
    });

    test('Automatic repair preserves current unlocked drafts while explicit refinement can merge them', async () => {
        for (const path of ['a','b','c','d']) { await writeFile(join(root, path), path); }
        const { files } = await source('working');
        const previous = [
            { message: 'Lock', edits: [1], locked: true },
            { message: 'Feature', edits: [2, 4] }, { message: 'Fix', edits: [3] },
        ];
        const ctx = { files, previous, model: 'model', convention: '', guidance: '' };
        // A manual split since analysis created the separate Fix draft.
        const session = { instructions: [], analysis: [intent('Lock', 1), intent('Feature', 2)] };
        const merged = { message: 'Together', edits: [2, 3, 4] };
        const answer = async () => JSON.stringify({ commits: [merged] });
        await assert.rejects(planGroups(ctx, session, answer, () => {}, { mode: 'repair', feedback: ['Missing dependency'] }));
        const adjusted = [{ message: 'Fix', edits: [3, 4] }, { message: 'Feature', edits: [2] }];
        const repaired = await planGroups(ctx, session, async () => JSON.stringify({ commits: adjusted }), () => {}, { mode: 'repair' });
        assert.deepEqual(repaired.groups, [previous[0], ...adjusted]);
        const refined = await planGroups({ ...ctx, guidance: 'Merge the two unlocked drafts' }, session, answer, () => {}, { mode: 'refine' });
        assert.deepEqual(refined.groups, [previous[0], merged]);
    });

    test('Shows a broken intermediate manifest even when the complete tree is correct', async () => {
        await writeFile(join(root, 'package.json'), '{\n"private":true\n}\n');
        const { snapshot, files } = await source('working');
        const draft = await buildPlan(git, snapshot, files, [{ message: 'Incomplete', edits: [1] }, { message: 'Finish', edits: [2,3] }]);
        const checked = await new SequenceValidator(git, new AbortController().signal).verify(draft, () => {});
        assert.deepEqual(checked.drafts[0].check?.issues.map(i => i.file), ['package.json']);
        assert.deepEqual(checked.drafts[1].check?.issues, []);
    });

    test('Warms both endpoints once, bounds overlapping checks, and keeps results in draft order', async () => {
        await writeFile(join(root, 'package.json'), '{\n"private":true\n}\n');
        const { snapshot, files } = await source('working');
        const groups = [1,2,3].map(id => ({ message: 'Part ' + id, edits: [id] }));
        const plan = await buildPlan(git, snapshot, files, groups);
        let release!: () => void;
        const targetGate = new Promise<void>(resolve => { release = resolve; });
        const read = git.run.bind(git);
        const trees: string[] = [];
        let active = 0, peak = 0;
        git.run = async (args, ...rest) => {
            if (args[0] !== 'ls-tree') { return read(args, ...rest); }
            const tree = args.at(-1)!;
            trees.push(tree);
            peak = Math.max(peak, ++active);
            try {
                if (tree === snapshot.target) { await targetGate; }
                if (tree === plan.drafts[0].tree) {
                    await new Promise<void>(resolve => setImmediate(resolve));
                    release();
                }
                return await read(args, ...rest);
            } finally { active--; }
        };
        try {
            const validator = new SequenceValidator(git, new AbortController().signal);
            await validator.prepareSnapshot(snapshot);
            assert.deepEqual(trees, [snapshot.base, snapshot.target]);
            const checked = await validator.verify(plan, () => {});
            assert.equal(peak, 2);
            assert.equal(trees.length, 4);
            assert.deepEqual(new Set(trees), new Set([snapshot.base, ...plan.drafts.map(d => d.tree)]));
            assert.deepEqual(checked.drafts.map(d => d.check?.issues.length), [1,1,0]);
        } finally { release(); }
    });

    test('Counts repeated intermediate diagnostics and requires a comparable final check for repairs', async () => {
        await stagePair();
        const plan = await pair();
        const missing = { file: 'caller.ts', code: 'TS2307', message: 'Module not found', missing: filename };
        const json = { file: 'package.json', code: 'JSON', message: 'Invalid JSON' };
        const [first, last] = plan.drafts;
        first.check = { checks: ['Git', 'JSON', 'TypeScript'], issues: [missing, missing], existing: 0 };
        last.check = { checks: ['Git', 'JSON', 'TypeScript'], issues: [missing], existing: 0 };
        assert.equal(intermediateErrors(plan).length, 1);
        assert.equal(dependencyOrder(plan)?.[0], last);
        last.check = { checks: ['Git', 'JSON'], issues: [], existing: 0, skipped: 'Compiler timeout' };
        first.check.issues.push(json);
        assert.deepEqual(intermediateErrors(plan), ['#1 package.json JSON Invalid JSON']);
        assert.equal(dependencyOrder(plan), undefined);
    });

    test('Checks a shared declaration with each project’s own resolution and the current Git tree', async () => {
        await writeFile(join(root, 'shared.d.ts'), 'export type Shared = string;\n');
        for (const [project, type] of [['a', 'string'], ['b', 'number'], ['c', 'boolean']]) {
            const folder = join(root, project);
            await mkdir(folder);
            await writeFile(join(folder, 'tsconfig.json'), JSON.stringify({ files: ['use.ts'], compilerOptions: {
                module: 'Node16', lib: ['ES5'], types: [], skipLibCheck: true,
                paths: { '@schema': ['./schema.d.ts'] }, strict: project === 'c',
            } }));
            await writeFile(join(folder, 'schema.d.ts'), 'export type Value = ' + type + ';\n');
            await writeFile(join(folder, 'use.ts'), 'import type { Shared } from "../shared";\nexport const value: Shared = "ok";\n');
        }
        await git.run(['add', '.']);
        await git.run(['commit', '-qm', 'Three TS projects']);
        await writeFile(join(root, 'shared.d.ts'), 'export type { Value as Shared } from "@schema";\n');
        const { snapshot, files } = await source('working');
        const plan = await buildPlan(git, snapshot, files, [{ message: 'Use project types', edits: files[0].edits.map(e => e.id) }]);
        const checked = await new SequenceValidator(git, new AbortController().signal).verify(plan, () => {});
        const result = checked.drafts[0].check!;
        assert.equal(result.skipped, undefined);
        assert.deepEqual(checked.baseline?.issues, []);
        assert.deepEqual(result.issues.map(({ file, code }) => [file, code]), [['b/use.ts', 'TS2322'], ['c/use.ts', 'TS2322']]);
    });

    test('Reports a missing TypeScript baseline without counting unknown diagnostics as new or existing', async () => {
        await writeFile(join(root, 'tsconfig.json'), '{"compilerOptions":{"skipLibCheck":true,"types":[]}}');
        await writeFile(join(root, 'app.ts'), 'const n: number = "bad";\n');
        await git.run(['add', '.']);
        await git.run(['commit', '-qm', 'Base']);
        await writeFile(join(root, 'package.json'), '{broken');
        const { snapshot, files } = await source('working');
        const plan = await buildPlan(git, snapshot, files, [{ message: 'Manifest', edits: files.flatMap(f => f.edits.map(e => e.id)) }]);
        const run = git.run.bind(git);
        git.run = (args, data, index) => args[0] === 'read-tree' && args[1] === snapshot.base ?
            Promise.reject(new Error('baseline unavailable')) : run(args, data, index);
        const checked = await new SequenceValidator(git, new AbortController().signal).verify(plan, () => {});
        const result = checked.drafts[0].check!;
        assert.ok(result.checks.includes('TypeScript'));
        assert.match(result.skipped!, /baseline unavailable/);
        assert.deepEqual(result.issues.map(issue => issue.code), ['JSON']);
        assert.equal(result.existing, 0);
    });

    test('Retries incomplete checks and starts fresh for a new capture of the same trees', async () => {
        await stagePair();
        const plan = await pair();
        const signal = new AbortController().signal;
        const previous = await new SequenceValidator(git, signal).verify(plan, () => {});
        const run = git.run.bind(git);
        const read: string[] = [];
        git.run = (args, data, index) => {
            if (args[0] === 'ls-tree') { read.push(args.at(-1)!); }
            return run(args, data, index);
        };
        previous.drafts[0].check!.skipped = 'simulated incomplete check';
        const checked = await new SequenceValidator(git, signal, previous).verify(plan, () => {});
        assert.deepEqual(read, [plan.drafts[0].tree]);
        assert.equal(checked.drafts[0].check?.skipped, undefined);
        read.length = 0;
        const fresh = await withScratch(dir => git.capture('staged', join(dir, 'index')));
        await new SequenceValidator(git, signal, checked).verify({ ...plan, snapshot: fresh }, () => {});
        assert.deepEqual(new Set(read), new Set([fresh.base, ...plan.drafts.map(draft => draft.tree)]));
    });

    test('Working-tree scope reviews the disk version of partially staged files and preserves renames and modes', async () => {
        await stagePair();
        await writeFile(file(), target + '\n// unstaged on disk\n');
        await writeFile(join(root, 'runner'), '#!/bin/sh\nexit 0\n');
        await chmod(join(root, 'runner'), 0o755);
        const { snapshot, files } = await source('working');
        const plan = await buildPlan(git, snapshot, files, files.map(f => ({
            message: 'Update ' + f.after.path, edits: f.edits.map(edit => edit.id),
        })));
        assert.equal((await git.run(['show', ':' + filename])).toString(), target);
        await applyPlan(git, plan, false);
        assert.equal(await git.text(['status', '--porcelain']), '');
        assert.match(await git.text(['ls-tree', 'HEAD', 'runner']), /^100755 /);
        await git.run(['mv', 'runner', 'new runner']);
        const renamed = await source('staged');
        const renamedPlan = await buildPlan(git, renamed.snapshot, renamed.files, [{ message: 'Rename runner', edits: [1] }]);
        await applyPlan(git, renamedPlan, false);
        assert.match(await git.text(['ls-tree', 'HEAD', 'new runner']), /^100755 /);
        assert.equal(await git.text(['status', '--porcelain']), '');
    });

    test('Rejects stale previews, including switching to a branch at the same commit', async () => {
        await stagePair();
        const plan = await pair();
        await git.run(['switch','-c','other']);
        await assert.rejects(applyPlan(git, plan, false));
        await git.run(['switch','main']);
        await writeFile(file(), target + '\n');
        await git.run(['add','--',filename]);
        await assert.rejects(applyPlan(git, plan, false));
        assert.equal(await git.text(['rev-parse','HEAD']),plan.snapshot.head);
    });

    test('A failing second commit hook leaves the original branch, index and worktree intact', async () => {
        await stagePair();
        const plan = await pair();
        const hooks = join(root,'.private-hooks');
        await git.run(['config','core.hooksPath','.private-hooks']);
        await mkdir(hooks,{recursive:true});
        await writeFile(join(hooks,'commit-msg'), '#!/bin/sh\n! grep -q "enable panel" "$1"\n');
        await chmod(join(hooks,'commit-msg'),0o755);
        await assert.rejects(applyPlan(git,plan,false));
        assert.equal(await git.text(['rev-parse','HEAD']), plan.snapshot.head);
        assert.equal(await git.text(['write-tree']), plan.snapshot.staged);
        assert.equal(await readFile(file(),'utf8'),target);
        assert.equal((await git.text(['worktree','list','--porcelain'])).match(/^worktree /gm)?.length,1);
    });
});
