import * as vscode from 'vscode';

const setting = 'composer.model';
const pendingKey = 'pendingComposerModel';

interface PendingModel { model: string; previous?: string }
interface ModelContext { readonly workspaceState: vscode.Memento; readonly globalState: vscode.Memento }
type ModelScope = { target: vscode.ConfigurationTarget; state: vscode.Memento; value?: string };

function scopes(context: ModelContext, config: vscode.WorkspaceConfiguration): ModelScope[] {
    const values = config.inspect<string>(setting);
    return [
        { target: vscode.ConfigurationTarget.Workspace, state: context.workspaceState, value: values?.workspaceValue },
        { target: vscode.ConfigurationTarget.Global, state: context.globalState, value: values?.globalValue },
    ];
}

export function composerModel(context: ModelContext, config: vscode.WorkspaceConfiguration): string {
    for (const { state, value } of scopes(context, config)) {
        const pending = state.get<PendingModel>(pendingKey);
        if (pending && pending.previous === value) { return pending.model; }
        if (value !== undefined) { break; }
    }
    return config.get<string>(setting, '').trim();
}

export async function saveComposerModel(context: ModelContext, config: vscode.WorkspaceConfiguration, model: string) {
    const [workspace, global] = scopes(context, config);
    const scope = workspace.value === undefined ? global : workspace;
    // Restart Extensions can load the new code while the window still has the
    // previous configuration schema. Record the user's choice at the same scope.
    if (config.inspect<string>(setting)?.defaultValue === undefined) {
        await scope.state.update(pendingKey, { model, previous: scope.value });
        return;
    }
    await config.update(setting, model, scope.target);
    if (scope.state.get(pendingKey)) { await scope.state.update(pendingKey, undefined); }
}

export async function restoreComposerModel(context: ModelContext, config: vscode.WorkspaceConfiguration) {
    if (config.inspect<string>(setting)?.defaultValue === undefined) { return; }
    for (const { target, state, value } of scopes(context, config)) {
        const pending = state.get<PendingModel>(pendingKey);
        if (!pending) { continue; }
        // A settings edit made since the model was selected takes precedence.
        if (pending.previous === value) { await config.update(setting, pending.model, target); }
        const latest = state.get<PendingModel>(pendingKey);
        if (latest?.model === pending.model && latest.previous === pending.previous) {
            await state.update(pendingKey, undefined);
        }
    }
}
