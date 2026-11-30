import * as assert from 'node:assert/strict';
import * as vscode from 'vscode';
import { composerModel, restoreComposerModel, saveComposerModel } from '../modules/configuration/composerModel';

function memento(): vscode.Memento {
    const data = new Map<string, unknown>();
    return {
        keys: () => [...data.keys()],
        get: <T>(key: string, fallback?: T) => (data.get(key) ?? fallback) as T,
        async update(key: string, value: unknown) {
            if (value === undefined) { data.delete(key); } else { data.set(key, value); }
        },
    };
}

function windowSettings() {
    const context = { globalState: memento(), workspaceState: memento() };
    const values: { globalValue?: string; workspaceValue?: string; defaultValue?: string } = {};
    const config = {
        get: () => values.workspaceValue ?? values.globalValue ?? values.defaultValue ?? '',
        inspect: () => ({ ...values }),
        async update(key: string, value: string, target: vscode.ConfigurationTarget) {
            assert.equal(key, 'composer.model');
            assert.notEqual(values.defaultValue, undefined, 'The window still uses the old settings schema');
            values[target === vscode.ConfigurationTarget.Global ? 'globalValue' : 'workspaceValue'] = value;
        },
    } as unknown as vscode.WorkspaceConfiguration;
    return { context, config, values };
}

suite('Composer settings after an extension update', () => {
    test('Can choose and change a split model before registration and save it when the schema is ready', async () => {
        const { context, config, values } = windowSettings();
        await saveComposerModel(context, config, 'first');
        assert.equal(composerModel(context, config), 'first');
        await saveComposerModel(context, config, 'second');
        await restoreComposerModel(context, config);
        assert.equal(values.globalValue, undefined);
        values.defaultValue = '';
        await restoreComposerModel(context, config);
        assert.equal(values.globalValue, 'second');
        assert.deepEqual(context.globalState.keys(), []);
        await saveComposerModel(context, config, 'third');
        assert.equal(values.globalValue, 'third');
        assert.equal(composerModel(context, config), 'third');
    });

    test('Honors workspace overrides and preserves an intervening settings edit', async () => {
        const { context, config, values } = windowSettings();
        await saveComposerModel(context, config, 'global selection');
        values.workspaceValue = 'workspace setting';
        assert.equal(composerModel(context, config), 'workspace setting');
        await saveComposerModel(context, config, 'workspace selection');
        assert.equal(composerModel(context, config), 'workspace selection');
        values.globalValue = 'manually edited';
        values.defaultValue = '';
        await restoreComposerModel(context, config);
        assert.equal(values.globalValue, 'manually edited');
        assert.equal(values.workspaceValue, 'workspace selection');
        assert.deepEqual(context.workspaceState.keys(), []);
        assert.deepEqual(context.globalState.keys(), []);
    });
});
