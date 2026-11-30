import { dirname, isAbsolute, relative, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type tsApi from 'typescript';

// Runs in a separate Node process. Load the editor's compiler and only request diagnostics.
// No project scripts, language-service plugins, build output or .tsbuildinfo writes.
const [, , library, root] = process.argv;
const ts: typeof tsApi = require(library);
const configs: string[] = JSON.parse(readFileSync(0, 'utf8'));
const diagnostics: tsApi.Diagnostic[] = [];
const projects = new Set<string>();
let declarations = ts.createDocumentRegistry(ts.sys.useCaseSensitiveFileNames, root);
const retained = new WeakSet<tsApi.SourceFile>();
const maxDeclarationChars = 16 * 1024 * 1024;
let retainedChars = 0;

// Share declaration syntax within this tree. Each project still resolves its own
// imports and performs its own checks. Bound the text held by the registry in a
// large monorepo. Existing programs keep any syntax trees they still need.
function declarationHost(settings: tsApi.CompilerOptions) {
    const host = ts.createCompilerHost(settings);
    const normalRead = host.getSourceFile;
    host.getSourceFile = (name, options, onError, fresh) => {
        if (fresh || typeof options === 'number' || options.jsDocParsingMode !== undefined || !/\.d\.[cm]?ts$/i.test(name)) {
            return normalRead(name, options, onError, fresh);
        }
        const text = host.readFile(name);
        if (text === undefined) { return undefined; }
        if (text.length > maxDeclarationChars) { return ts.createSourceFile(name, text, options); }
        if (retainedChars >= maxDeclarationChars) {
            declarations = ts.createDocumentRegistry(ts.sys.useCaseSensitiveFileNames, root);
            retainedChars = 0;
        }
        // Linked dependencies can change on disk even while the Git tree is unchanged.
        const version = createHash('sha256').update(text).digest('hex');
        const file = declarations.acquireDocument(name, settings, ts.ScriptSnapshot.fromString(text), version,
            ts.ScriptKind.TS, { ...options });
        if (!retained.has(file)) {
            retained.add(file);
            retainedChars += text.length;
        }
        return file;
    };
    return host;
}

for (const config of configs) {
    const filename = resolve(root, config);
    const local = relative(root, filename);
    if (projects.has(filename) || local.startsWith('..') || isAbsolute(local)) { continue; }
    projects.add(filename);
    const parsed = ts.getParsedCommandLineOfConfigFile(filename, {}, {
        ...ts.sys, onUnRecoverableConfigFileDiagnostic: d => diagnostics.push(d),
    });
    if (!parsed) { continue; }
    for (const ref of parsed.projectReferences ?? []) { configs.push(ts.resolveProjectReferencePath(ref)); }
    diagnostics.push(...parsed.errors);
    if (!parsed.fileNames.length) { continue; }
    const host = configs.length > 1 ? declarationHost(parsed.options) : undefined;
    const program = ts.createProgram({ rootNames: parsed.fileNames, options: parsed.options,
        projectReferences: parsed.projectReferences, host });
    diagnostics.push(...ts.getPreEmitDiagnostics(program));
}
const issues = ts.sortAndDeduplicateDiagnostics(diagnostics).filter(d => d.category === ts.DiagnosticCategory.Error).map(d => {
    const file = d.file && relative(root, d.file.fileName).split('\\').join('/');
    const line = d.file && d.start !== undefined ? d.file.getLineAndCharacterOfPosition(d.start).line + 1 : undefined;
    const message = ts.flattenDiagnosticMessageText(d.messageText, ' ').split(root).join('.');
    const specifier = d.code === 2307 && /Cannot find module '([^']+)'/.exec(message)?.[1];
    const missing = file && specifier && specifier.startsWith('.') ? relative(root, resolve(root, dirname(file), specifier)).split('\\').join('/') : undefined;
    return { file, line, code: 'TS' + d.code, message, missing };
});
process.stdout.write(JSON.stringify(issues));

