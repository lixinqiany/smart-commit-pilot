import { setTimeout as delay } from 'node:timers/promises';
import * as vscode from 'vscode';
import { GitService } from './GitService';
import type { Repository } from './typings/git';
import { Configurator } from '../configuration/Configurator';
import { AdaptorFactory } from '../adaptor/AdaptorFactory';
import { Venders } from '../configuration/configuration.constants';
import { TaskLog } from '../configuration/TaskLog';
import { messageRequest } from './messageRequest';

const t = vscode.l10n.t;

// The SCM setter updates the extension host immediately. The workbench echoes
// writes back asynchronously, so the getter can briefly show an older preview.
function commitInput(repository: Repository, setValue: (value: string) => void) {
    const original = repository.inputBox.value;
    const normalized = (value: string) => value.replace(/\r\n?/g, '\n');
    const previous = new Set<string>();
    let expected = normalized(original);
    let echoDeadline: number | undefined;
    function state() {
        const value = normalized(repository.inputBox.value);
        if (value === expected) {
            echoDeadline = undefined;
            return 'current';
        }
        if (!previous.has(value)) { return 'edited'; }
        // Undo can also select an older preview. Preserve it if the latest
        // write does not reappear within a second.
        const now = performance.now();
        echoDeadline ??= now + 1000;
        return now < echoDeadline ? 'pending' : 'conflict';
    }
    function write(value: string) {
        const observed = state();
        if (observed === 'current') {
            const next = normalized(value);
            if (next !== expected) {
                setValue(value);
                previous.add(expected);
                expected = next;
            }
        }
        return observed;
    }
    return {
        original, write,
        async finish(value: string, signal?: AbortSignal) {
            while (!signal?.aborted) {
                const observed = write(value);
                if (observed !== 'pending') { return observed; }
                await delay(20);
            }
        },
    };
}

export class CommitGenerator {
    private readonly pending = new Map<string, Promise<void>>();

    constructor(
        private readonly gitService: Pick<GitService, 'getRepository' | 'hasStagedChanges' | 'getStagedDiff' | 'setCommitMessage'>,
        private readonly configurator: Pick<Configurator, 'getBaseURLandSecrets' | 'getModel' | 'getPrompt' | 'log'>
    ) {}

    async run(rootUri?: vscode.Uri): Promise<void> {
        const repository = this.gitService.getRepository(rootUri);
        const key = repository.rootUri.toString();
        const pending = this.pending.get(key);
        if (pending) { return pending; }
        const generation = TaskLog.run(line => this.configurator.log(line), 'generate_commit_message', { repository: key },
            task => this.generate(repository, task)).catch(error => {
            const message = error instanceof Error ? error.message : String(error);
            void vscode.window.showErrorMessage(t('Smart Git Pilot: could not generate a commit message. {0}', message));
        }).finally(() => this.pending.delete(key));
        this.pending.set(key, generation);
        return generation;
    }

    private async generate(repository: Repository, task: TaskLog): Promise<void> {
        const input = commitInput(repository, value => this.gitService.setCommitMessage(value, repository));

        if (!this.gitService.hasStagedChanges(repository)) {
            task.stop('skipped', 'no_staged_changes');
            void vscode.window.showWarningMessage(t('Smart Git Pilot: stage changes before generating a commit message.'));
            return;
        }

        const venderInfo = await this.configurator.getBaseURLandSecrets();
        if (!venderInfo) {
            task.stop('skipped', 'provider_not_configured');
            void vscode.window.showErrorMessage(t('Smart Git Pilot: configure a provider first.'));
            return;
        }
        const model = this.configurator.getModel();
        if (!model) {
            task.stop('skipped', 'model_not_selected');
            void vscode.window.showErrorMessage(t('Smart Git Pilot: select a model first.'));
            return;
        }

        await vscode.window.withProgress({
            location: vscode.ProgressLocation.Notification, title: t('Generating commit message…'), cancellable: true,
        }, async (_progress, token) => {
            const abort = new AbortController();
            const subscription = token.onCancellationRequested(() => abort.abort());
            let conflict: string | undefined;
            let completed = false;
            const stopForConflict = (state: ReturnType<typeof input.write>) => {
                if (state === 'edited' || state === 'conflict') {
                    conflict = state === 'edited' ? 'commit_message_edited' : 'commit_message_input_conflict';
                    abort.abort();
                }
            };
            try {
                if (token.isCancellationRequested) { abort.abort(); return; }
                const diff = await this.gitService.getStagedDiff(repository);
                abort.signal.throwIfAborted();
                task.progress('read_staged_changes', { characters: diff.length });
                const adaptor = AdaptorFactory.create(venderInfo.provider as Venders, venderInfo.baseUrl, venderInfo.apiKey);
                const request = messageRequest(model, diff, this.configurator.getPrompt());
                let preview = '';
                let nextPreviewAt = 0;
                const response = await task.modelCall({ provider: venderInfo.provider, model, step: 'write_message', attempt: 1 },
                    abort.signal, () => adaptor.createMessage(request, abort.signal, delta => {
                        preview += delta;
                        const now = performance.now();
                        if (abort.signal.aborted || now < nextPreviewAt) { return; }
                        nextPreviewAt = now + 50;
                        stopForConflict(input.write(preview));
                    }));
                const message = response.content.map(part => part.text).join('\n');
                if (!message.trim()) { throw new Error(t('The model returned an empty commit message.')); }
                const state = await input.finish(message, abort.signal);
                if (state) { stopForConflict(state); }
                if (abort.signal.aborted) { return; }
                completed = true;
                task.progress('write_commit_message', { characters: message.length });
            } catch (error) {
                if (!abort.signal.aborted) { throw error; }
            } finally {
                if (!completed && !conflict) { await input.finish(input.original); }
                if (abort.signal.aborted) { task.stop('cancelled', conflict); }
                subscription.dispose();
            }
        });
    }
}
