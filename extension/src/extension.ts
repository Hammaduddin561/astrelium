import * as vscode from 'vscode';
import * as fs from 'fs';
import { exec } from 'child_process';
import { promisify } from 'util';
import fetch from 'node-fetch';
import { AuthService } from './auth/AuthService';
import { getLoginFlowHtml } from './auth/loginFlowHtml';
import { GitHubReposService } from './auth/GitHubRepos';
import { manageGitHubRepos } from './auth/githubReposUi';
import { buildEvidenceForPrompt, manageMemoryLayer, startWorkspaceMemoryAutoSync } from './memory/memoryUi';
import { ConversationMemory } from './memory/conversationMemory';
import { SkillsHost } from './skills/skillsHost';
import { manageSkills, skillsPromptFor } from './skills/skillsUi';
import { startAutonomousMission } from './orchestrator/autonomousUi';
import { AgentRuntime, readSettings } from './agentRuntime';
import { McpManager } from './mcp/mcpManager';
import * as path from 'path';

const execAsync = promisify(exec);

export function activate(context: vscode.ExtensionContext) {
    const auth = new AuthService(context);
    const githubRepos = new GitHubReposService(() => auth.getGitHubToken());
    const bundledSkills = path.join(context.extensionPath, 'skills');
    const skillsHost = new SkillsHost(context, bundledSkills);
    const mcpManager = new McpManager(context);
    context.subscriptions.push({ dispose: () => mcpManager.dispose() });
    mcpManager.connectEnabled();
    const provider = new ChatViewProvider(
        context.extensionUri,
        context,
        auth,
        githubRepos,
        skillsHost,
        mcpManager
    );
    
    context.subscriptions.push(
        vscode.window.registerWebviewViewProvider(ChatViewProvider.viewType, provider, {
            webviewOptions: { retainContextWhenHidden: true }
        })
    );

    // Workspace memory refreshes itself: indexed on startup, re-indexed after file changes.
    startWorkspaceMemoryAutoSync(context);

    context.subscriptions.push(
        vscode.commands.registerCommand('astrelium.signIn', async () => {
            await auth.logout();
            provider.showLogin();
        }),
        vscode.commands.registerCommand('astrelium.signOut', async () => {
            await auth.logout();
            provider.showLogin();
            vscode.window.showInformationMessage('Signed out of Astrelium');
        }),
        vscode.commands.registerCommand('astrelium.setOAuthClients', async () => {
            const google = await vscode.window.showInputBox({
                title: 'Google OAuth Client ID',
                prompt: 'From Google Cloud Console → Credentials',
                ignoreFocusOut: true
            });
            const microsoft = await vscode.window.showInputBox({
                title: 'Microsoft OAuth Client ID',
                prompt: 'From Azure App Registration → Application (client) ID',
                ignoreFocusOut: true
            });
            await auth.setOAuthClients({
                googleClientId: google || undefined,
                microsoftClientId: microsoft || undefined
            });
            vscode.window.showInformationMessage('OAuth client IDs saved for Astrelium');
        }),
        vscode.commands.registerCommand('astrelium.githubRepos', async () => {
            try {
                const session = await auth.getSession();
                if (!session.linked.github.connected) {
                    await auth.signInWithGitHub({ forceNewSession: true });
                }
                await manageGitHubRepos(githubRepos);
            } catch (error) {
                vscode.window.showErrorMessage(
                    error instanceof Error ? error.message : String(error)
                );
            }
        }),
        vscode.commands.registerCommand('astrelium.memory', async () => {
            await manageMemoryLayer();
        }),
        vscode.commands.registerCommand('astrelium.skills', async () => {
            await manageSkills(skillsHost);
        }),
        vscode.commands.registerCommand('astrelium.autonomous', async () => {
            await startAutonomousMission(skillsHost);
        }),
        vscode.commands.registerCommand('astrelium.explainSelection', async () => {
            await provider.runPromptFromEditor('/explain Explain the selected code clearly and concisely.');
        }),
        vscode.commands.registerCommand('astrelium.fixSelection', async () => {
            await provider.runPromptFromEditor('/fix Find and fix any bugs or issues in the selected code.');
        }),
        vscode.commands.registerCommand('astrelium.testsSelection', async () => {
            await provider.runPromptFromEditor('/tests Write unit tests for the selected code.');
        }),
        vscode.commands.registerCommand('astrelium.docsSelection', async () => {
            await provider.runPromptFromEditor('/doc Add clear documentation comments to the selected code.');
        })
    );
    context.subscriptions.push({ dispose: () => auth.dispose() });

    
    // Auto-analyze workspace when files change
    context.subscriptions.push(
        vscode.workspace.onDidSaveTextDocument((document) => {
            provider.analyzeWorkspaceChange(document);
        }),
        vscode.workspace.onDidOpenTextDocument(() => {
            provider.analyzeWorkspace();
        }),
        vscode.window.onDidChangeActiveTextEditor(() => {
            // Re-analyze when switching files to get current context
            provider.analyzeWorkspace();
        })
    );
    
    // Auto-analyze when workspace folders change
    context.subscriptions.push(
        vscode.workspace.onDidChangeWorkspaceFolders(() => {
            provider.analyzeWorkspace();
        })
    );
}

export function deactivate() {}

class ChatViewProvider implements vscode.WebviewViewProvider {
    public static readonly viewType = 'astrelium.chatView';
    private _view?: vscode.WebviewView;
    private _chatHistory: Array<{role: string, content: string, timestamp: number}> = [];
    private _savedSessions: Array<{id: string, title: string, timestamp: number, messages: any[]}> = [];
    private _workspaceAnalysis: any = {};
    private _projectContext: string = '';
    private _authed = false;
    private readonly _agent: AgentRuntime;

    constructor(
        private readonly _extensionUri: vscode.Uri,
        private readonly _context: vscode.ExtensionContext,
        private readonly _auth: AuthService,
        private readonly _githubRepos: GitHubReposService,
        private readonly _skills: SkillsHost,
        private readonly _mcp: McpManager
    ) {
        // Global memory: one store shared by every chat and every workspace.
        this._agent = new AgentRuntime({
            memory: new ConversationMemory(_context.globalStorageUri.fsPath),
            workspaceEvidence: (query) => buildEvidenceForPrompt(query),
            mcp: _mcp
        });
        this._mcp.onDidChange(() => this._sendMcpServers());
        this.loadChatHistory();
        this.analyzeWorkspace();
    }

    private _sendMcpServers() {
        this._view?.webview.postMessage({
            type: 'mcpServers',
            servers: this._mcp.getServers()
        });
    }

    public showLogin() {
        this._authed = false;
        if (!this._view) return;
        const nonce = getNonce();
        this._view.webview.html = getLoginFlowHtml(nonce, this._view.webview.cspSource);
    }

    private async renderForAuthState() {
        if (!this._view) return;
        const session = await this._auth.getSession();
        this._authed = session.authenticated;
        if (!session.authenticated) {
            const nonce = getNonce();
            this._view.webview.html = getLoginFlowHtml(nonce, this._view.webview.cspSource);
            return;
        }
        this._view.webview.html = this._getHtmlForWebview();
    }

    public resolveWebviewView(
        webviewView: vscode.WebviewView,
        context: vscode.WebviewViewResolveContext,
        _token: vscode.CancellationToken,
    ) {
        this._view = webviewView;

        webviewView.webview.options = {
            enableScripts: true,
            localResourceRoots: [this._extensionUri]
        };

        void this.renderForAuthState();

        // Keep the composer's editor chip in sync with the active file and selection (like Copilot Chat).
        let selectionTimer: ReturnType<typeof setTimeout> | undefined;
        const pushEditorContext = () => {
            webviewView.webview.postMessage({ type: 'editorContext', context: this._editorInfo() });
        };
        const subs: vscode.Disposable[] = [
            vscode.window.onDidChangeActiveTextEditor(() => pushEditorContext()),
            vscode.window.onDidChangeTextEditorSelection(() => {
                if (selectionTimer) clearTimeout(selectionTimer);
                selectionTimer = setTimeout(pushEditorContext, 150);
            })
        ];
        webviewView.onDidDispose(() => {
            if (selectionTimer) clearTimeout(selectionTimer);
            subs.forEach((d) => d.dispose());
        });
        setTimeout(pushEditorContext, 300);

        const getCustomProviders = () =>
            this._context.globalState.get<Array<{ id: string; name: string; baseUrl: string; models: string[] }>>(
                'astrelium.customProviders',
                []
            );
        // Adds a hasKey flag so the UI can show "key saved" without ever sending the secret to the webview.
        const getCustomProvidersWithKeys = async () =>
            Promise.all(
                getCustomProviders().map(async (p) => ({
                    ...p,
                    hasKey: Boolean(await this._context.secrets.get(`astrelium.customProviderKey.${p.id}`))
                }))
            );

        const pushModels = async () => {
            const ollamaModels = await this._agent.listLocalModels();
            const hasOpenAI = Boolean(await this._context.secrets.get('astrelium.apiKey.openai'));
            const hasAnthropic = Boolean(await this._context.secrets.get('astrelium.apiKey.anthropic'));
            webviewView.webview.postMessage({
                type: 'modelsList',
                ollama: ollamaModels,
                hasOpenAI,
                hasAnthropic,
                customProviders: await getCustomProvidersWithKeys(),
                preferredModel: readSettings().ollamaModel,
                defaultMode: readSettings().defaultMode
            });
        };
        setTimeout(() => { void pushModels(); }, 350);

        const pushSettings = async () => {
            const hasOpenAI = Boolean(await this._context.secrets.get('astrelium.apiKey.openai'));
            const hasAnthropic = Boolean(await this._context.secrets.get('astrelium.apiKey.anthropic'));
            webviewView.webview.postMessage({
                type: 'settingsData',
                settings: readSettings(),
                keys: { openai: hasOpenAI, anthropic: hasAnthropic },
                customProviders: await getCustomProvidersWithKeys()
            });
        };

        const promptForApiKey = async (provider: 'openai' | 'anthropic') => {
            const label = provider === 'openai' ? 'OpenAI' : 'Anthropic';
            const key = await vscode.window.showInputBox({
                prompt: `Enter your ${label} API key (saved securely in VS Code SecretStorage)`,
                password: true,
                ignoreFocusOut: true
            });
            if (key === undefined) return;
            const trimmed = key.trim();
            if (trimmed) {
                await this._context.secrets.store(`astrelium.apiKey.${provider}`, trimmed);
                vscode.window.showInformationMessage(`${label} provider set up.`);
            } else {
                await this._context.secrets.delete(`astrelium.apiKey.${provider}`);
                vscode.window.showInformationMessage(`${label} provider removed.`);
            }
            await pushModels();
        };

        webviewView.webview.onDidReceiveMessage(
            async (message) => {
                if (message.type === 'getMcpServers') {
                    this._sendMcpServers();
                    return;
                }
                if (message.type === 'saveMcpServer') {
                    await this._mcp.saveServer({
                        id: message.id,
                        name: String(message.name || '').trim(),
                        transport: message.transport === 'http' ? 'http' : 'stdio',
                        command: message.command,
                        args: Array.isArray(message.args) ? message.args : [],
                        url: message.url,
                        headers: message.headers && typeof message.headers === 'object' ? message.headers : undefined,
                        enabled: message.enabled !== false
                    });
                    return;
                }
                if (message.type === 'removeMcpServer') {
                    await this._mcp.removeServer(String(message.id || ''));
                    return;
                }
                if (message.type === 'toggleMcpServer') {
                    await this._mcp.toggleServer(String(message.id || ''), Boolean(message.enabled));
                    return;
                }
                if (message.type === 'retryMcpServer') {
                    void this._mcp.retryServer(String(message.id || ''));
                    return;
                }

                if (message.type === 'saveCustomProvider') {
                    const name = String(message.name || '').trim();
                    const baseUrl = String(message.baseUrl || '').trim();
                    const models = String(message.models || '')
                        .split(',')
                        .map((s) => s.trim())
                        .filter(Boolean);
                    const apiKey = String(message.apiKey || '').trim();
                    if (name && baseUrl && models.length) {
                        const id = String(message.id || `p_${Date.now()}`);
                        const list = getCustomProviders().filter((p) => p.id !== id);
                        list.push({ id, name, baseUrl, models });
                        await this._context.globalState.update('astrelium.customProviders', list);
                        if (apiKey) {
                            await this._context.secrets.store(`astrelium.customProviderKey.${id}`, apiKey);
                        }
                        await pushModels();
                        await pushSettings();
                    }
                    return;
                }

                if (message.type === 'getCustomProviderKey' && message.id) {
                    const id = String(message.id);
                    const apiKey = (await this._context.secrets.get(`astrelium.customProviderKey.${id}`)) || '';
                    webviewView.webview.postMessage({ type: 'customProviderKey', id, apiKey });
                    return;
                }

                if (message.type === 'removeCustomProvider' && message.id) {
                    const id = String(message.id);
                    const list = getCustomProviders().filter((p) => p.id !== id);
                    await this._context.globalState.update('astrelium.customProviders', list);
                    await this._context.secrets.delete(`astrelium.customProviderKey.${id}`);
                    await pushModels();
                    await pushSettings();
                    return;
                }

                if (message.type === 'getModels') {
                    await pushModels();
                    return;
                }

                if (message.type === 'getEffort') {
                    const rawProv = String(message.provider || 'ollama');
                    const effortProvider: 'ollama' | 'openai' | 'anthropic' =
                        rawProv === 'openai' || rawProv.startsWith('custom:')
                            ? 'openai'
                            : rawProv === 'anthropic'
                                ? 'anthropic'
                                : 'ollama';
                    const effortModel = String(message.model || '');
                    const info = await this._agent.getEffortInfo(effortProvider, effortModel);
                    webviewView.webview.postMessage({
                        type: 'effortInfo',
                        provider: rawProv,
                        model: effortModel,
                        levels: info.levels,
                        defaultLevel: info.defaultLevel
                    });
                    return;
                }

                if (message.type === 'listWorkspaceFiles') {
                    const uris = await vscode.workspace.findFiles(
                        '**/*',
                        '**/{node_modules,.git,out,dist,build,coverage,.next,.pnpm-store,.vscode-test,.agent-test-ws}/**',
                        5000
                    );
                    const files = uris
                        .map((u) => vscode.workspace.asRelativePath(u, false).replace(/\\/g, '/'))
                        .sort();
                    webviewView.webview.postMessage({ type: 'workspaceFiles', files });
                    return;
                }

                if (message.type === 'getSettings') {
                    await pushSettings();
                    return;
                }

                if (message.type === 'saveSettings' && message.settings) {
                    const s = message.settings as Record<string, unknown>;
                    const cfg = vscode.workspace.getConfiguration('astrelium');
                    const target = vscode.ConfigurationTarget.Global;
                    const entries: Array<[string, unknown]> = [
                        ['defaultMode', s.defaultMode === 'ask' ? 'ask' : 'agent'],
                        ['ollama.baseUrl', String(s.ollamaBaseUrl || 'http://localhost:11434')],
                        ['ollama.model', String(s.ollamaModel || '')],
                        ['includeEditorContext', Boolean(s.includeEditorContext)],
                        ['temperature', Math.min(2, Math.max(0, Number(s.temperature) || 0.2))],
                        ['contextWindow', Math.min(131072, Math.max(2048, Number(s.contextWindow) || 8192))],
                        ['maxToolSteps', Math.min(12, Math.max(1, Number(s.maxToolSteps) || 6))],
                        ['commandTimeoutSeconds', Math.min(300, Math.max(5, Number(s.commandTimeoutSeconds) || 20))]
                    ];
                    for (const [key, value] of entries) {
                        await cfg.update(key, value, target);
                    }
                    await pushSettings();
                    await pushModels();
                    pushEditorContext();
                    vscode.window.setStatusBarMessage('Astrelium settings saved', 2500);
                    return;
                }

                if (message.type === 'openVsCodeSettings') {
                    await vscode.commands.executeCommand('workbench.action.openSettings', 'astrelium');
                    return;
                }

                if (message.type === 'removeApiKey' && (message.provider === 'openai' || message.provider === 'anthropic')) {
                    await this._context.secrets.delete(`astrelium.apiKey.${message.provider}`);
                    await pushModels();
                    await pushSettings();
                    return;
                }

                if (message.type === 'setApiKey' && (message.provider === 'openai' || message.provider === 'anthropic')) {
                    await promptForApiKey(message.provider);
                    return;
                }

                if (message.type === 'addProvider') {
                    const pick = await vscode.window.showQuickPick(
                        [
                            { label: 'OpenAI', description: 'gpt-4o, gpt-4o-mini, o3-mini', value: 'openai' },
                            { label: 'Anthropic', description: 'Claude 3.7 Sonnet, Claude 3.5 Haiku', value: 'anthropic' }
                        ],
                        { placeHolder: 'Choose a cloud provider to set up' }
                    );
                    if (pick) {
                        await promptForApiKey(pick.value as 'openai' | 'anthropic');
                    }
                    return;
                }

                if (message.type === 'openFile' && message.path) {
                    await this._agent.openWorkspaceFile(String(message.path));
                    return;
                }

                if (message.type === 'insertCode' && typeof message.code === 'string') {
                    await this._insertCodeAtCursor(message.code, String(message.lang || ''));
                    return;
                }

                if (message.type === 'undoEdit' && message.editId) {
                    const result = await this._agent.undoEdit(String(message.editId));
                    webviewView.webview.postMessage({
                        type: 'undo_result',
                        editId: message.editId,
                        ok: result.ok,
                        message: result.message
                    });
                    return;
                }

                if (message.type === 'permissionResponse') {
                    const choice = message.choice === 'always' || message.choice === 'allow' ? message.choice : 'deny';
                    this._agent.resolvePermission(String(message.id || ''), choice);
                    return;
                }

                if (message.type === 'cancelAgent') {
                    this._agent.cancelActive();
                    webviewView.webview.postMessage({ type: 'agent_cancelled' });
                    return;
                }

                if (message.type === 'resetSession') {
                    this._agent.resetSession(String(message.sessionId || '1'));
                    return;
                }

                if (message.type === 'memory') {
                    try {
                        await manageMemoryLayer();
                    } catch (error) {
                        webviewView.webview.postMessage({
                            type: 'response',
                            text: `Memory: ${error instanceof Error ? error.message : String(error)}`
                        });
                    }
                    return;
                }

                if (message.type === 'skills') {
                    try {
                        await manageSkills(this._skills);
                    } catch (error) {
                        webviewView.webview.postMessage({
                            type: 'response',
                            text: `Skills: ${error instanceof Error ? error.message : String(error)}`
                        });
                    }
                    return;
                }

                if (message.type === 'autonomous') {
                    try {
                        await startAutonomousMission(this._skills);
                    } catch (error) {
                        webviewView.webview.postMessage({
                            type: 'response',
                            text: `Autonomous: ${error instanceof Error ? error.message : String(error)}`
                        });
                    }
                    return;
                }

                if (message.type === 'githubRepos') {
                    try {
                        const session = await this._auth.getSession();
                        if (!session.linked.github.connected) {
                            await this._auth.signInWithGitHub({ forceNewSession: true });
                        }
                        await manageGitHubRepos(this._githubRepos);
                    } catch (error) {
                        webviewView.webview.postMessage({
                            type: 'response',
                            text: `GitHub repos: ${error instanceof Error ? error.message : String(error)}`
                        });
                    }
                    return;
                }

                if (message.type === 'auth') {
                    try {
                        if (message.action === 'offline') {
                            await this._auth.continueOffline({});
                        } else if (message.action === 'signin') {
                            await this._auth.loginLocal({
                                email: message.email,
                                password: message.password
                            });
                        } else if (message.action === 'signup') {
                            await this._auth.signupLocal({
                                email: message.email,
                                password: message.password,
                                name: message.name
                            });
                        } else if (message.action === 'github') {
                            webviewView.webview.postMessage({
                                type: 'authInfo',
                                message: 'Complete GitHub sign-in in the IDE prompt…'
                            });
                            await this._auth.signInWithGitHub({ forceNewSession: true });
                        } else if (message.action === 'google' || message.action === 'microsoft') {
                            await this._auth.startOAuth(message.action);
                            webviewView.webview.postMessage({
                                type: 'authInfo',
                                message: 'Finish sign-in in the browser, then this panel will unlock.'
                            });
                            for (let i = 0; i < 90; i++) {
                                await new Promise((r) => setTimeout(r, 1000));
                                const s = await this._auth.getSession();
                                if (s.authenticated && (s.user?.method === message.action)) {
                                    await this.renderForAuthState();
                                    return;
                                }
                            }
                            throw new Error('Sign-in timed out — run Astrelium: Sign In again');
                        } else {
                            throw new Error('Unknown auth action');
                        }
                        await this.renderForAuthState();
                    } catch (error) {
                        webviewView.webview.postMessage({
                            type: 'authError',
                            message: error instanceof Error ? error.message : String(error)
                        });
                    }
                    return;
                }

                if (!this._authed) {
                    webviewView.webview.postMessage({
                        type: 'authError',
                        message: 'Sign in first'
                    });
                    return;
                }

                switch (message.type) {
                    case 'message':
                        try {
                            // Save user message to history
                            this.addToHistory('user', message.text);
                            
                            // First check for advanced commands
                            const advancedResponse = await this.handleAdvancedCommands(message.text);
                            if (advancedResponse) {
                                // This is an advanced command, handle it specially
                                this.addToHistory('assistant', advancedResponse);
                                webviewView.webview.postMessage({ type: 'response', text: advancedResponse });
                                return;
                            }
                            
                            const extraParts: string[] = [];
                            if (!message.noEditorContext) {
                                const editorBlock = this._editorContextBlock();
                                if (editorBlock) extraParts.push(editorBlock);
                            }
                            const mentionBlock = this._resolveMentionContext(String(message.text || ''));
                            if (mentionBlock) extraParts.push(mentionBlock);
                            const skillsBlock = skillsPromptFor(this._skills, message.text);
                            if (skillsBlock) extraParts.push(`Active skills:\n${skillsBlock}`);
                            const memoryEvidence = buildEvidenceForPrompt(message.text);
                            if (memoryEvidence) extraParts.push(`Memory evidence:\n${memoryEvidence}`);

                            const sessionId = String(message.sessionId || '1');
                            const mode = message.mode === 'ask' ? 'ask' : 'agent';
                            const rawProvider = String(message.provider || 'ollama');
                            let provider: 'ollama' | 'openai' | 'anthropic' =
                                rawProvider === 'openai' || rawProvider === 'anthropic'
                                    ? rawProvider
                                    : 'ollama';
                            let baseUrl: string | undefined;
                            let apiKey: string | undefined;
                            if (rawProvider.startsWith('custom:')) {
                                const customId = rawProvider.slice('custom:'.length);
                                const custom = getCustomProviders().find((p) => p.id === customId);
                                if (!custom) {
                                    throw new Error('Custom provider not found. Add it again in Settings.');
                                }
                                provider = 'openai';
                                baseUrl = custom.baseUrl;
                                apiKey = await this._context.secrets.get(`astrelium.customProviderKey.${customId}`);
                            } else if (provider !== 'ollama') {
                                apiKey = await this._context.secrets.get(`astrelium.apiKey.${provider}`);
                            }
                            const model = typeof message.model === 'string' && message.model ? message.model : undefined;
                            const effort = typeof message.effort === 'string' && message.effort ? message.effort : undefined;
                            const images = Array.isArray(message.images)
                                ? message.images
                                      .filter((img: any) => img && typeof img.base64 === 'string' && img.base64.length > 0)
                                      .map((img: any) => ({
                                          name: String(img.name || 'image.png'),
                                          mimeType: String(img.mimeType || 'image/png'),
                                          base64: String(img.base64)
                                      }))
                                : undefined;
                            const reply = await this._agent.runTurn({
                                sessionId,
                                userText: message.text,
                                extraContext: extraParts.join('\n\n'),
                                images,
                                mode,
                                provider,
                                model,
                                effort,
                                apiKey,
                                baseUrl,
                                onEvent: (ev) => webviewView.webview.postMessage(ev)
                            });

                            this.addToHistory('assistant', reply);
                            webviewView.webview.postMessage({
                                type: 'complete_response',
                                text: reply
                            });
                        } catch (error) {
                            const isAbort = error instanceof Error && error.name === 'AbortError';
                            const rawMsg = error instanceof Error ? error.message : 'Unknown error';
                            // Only suggest checking Ollama when the failure really looks like a connection problem.
                            const ollamaHint = /ECONNREFUSED|fetch failed|Ollama returned|No local chat model/i.test(rawMsg)
                                ? ' Make sure Ollama is running.'
                                : '';
                            const errorMsg = isAbort
                                ? 'Stopped by user.'
                                : `Error: ${rawMsg}.${ollamaHint}`;
                            this.addToHistory('system', errorMsg);
                            webviewView.webview.postMessage({
                                type: 'response',
                                text: errorMsg
                            });
                        }
                        break;
                        
                    case 'archiveSession':
                        if (Array.isArray(message.messages) && message.messages.length) {
                            this.archiveChatSession(String(message.title || 'Chat'), message.messages);
                        }
                        break;

                    case 'loadHistory':
                        this.sendHistoryToWebview(webviewView);
                        break;
                        
                    case 'clearHistory':
                        this.clearHistory();
                        webviewView.webview.postMessage({ type: 'historyCleared' });
                        break;
                }
            }
        );
    }

    public async analyzeWorkspace() {
        try {
            const workspaceFolders = vscode.workspace.workspaceFolders;
            if (!workspaceFolders) {
                this._projectContext = 'No workspace folder open';
                return;
            }

            const analysis = await this.performDeepWorkspaceAnalysis(workspaceFolders[0].uri.fsPath);
            this._workspaceAnalysis = analysis;
            this._projectContext = this.generateProjectContext(analysis);
            
            // Notify webview about workspace analysis
            if (this._view) {
                this._view.webview.postMessage({
                    type: 'workspaceAnalyzed',
                    analysis: analysis
                });
            }
        } catch (error) {
            console.log('Workspace analysis failed:', error);
        }
    }

    public analyzeWorkspaceChange(document: vscode.TextDocument) {
        // Re-analyze workspace when important files change
        const importantFiles = ['package.json', 'requirements.txt', 'pom.xml', 'Cargo.toml', 'go.mod'];
        const fileName = path.basename(document.fileName);
        
        if (importantFiles.includes(fileName)) {
            this.analyzeWorkspace();
        }
    }

    private async performDeepWorkspaceAnalysis(workspacePath: string): Promise<any> {
        const analysis: any = {
            projectType: 'Unknown',
            languages: [] as string[],
            frameworks: [] as string[],
            dependencies: {} as any,
            structure: {} as any,
            configs: [] as string[],
            scripts: {} as any,
            entry_points: [] as string[],
            test_files: [] as string[],
            documentation: [] as string[],
            git_info: {} as any,
            file_count: 0,
            total_lines: 0,
            main_files: [] as string[]
        };

        try {
            // Analyze project structure
            analysis.structure = await this.analyzeProjectStructure(workspacePath);
            
            // Detect project type and languages
            const detectedInfo = await this.detectProjectTypeAndLanguages(workspacePath);
            analysis.projectType = detectedInfo.type;
            analysis.languages = detectedInfo.languages;
            analysis.frameworks = detectedInfo.frameworks;
            
            // Analyze dependencies
            analysis.dependencies = await this.analyzeDependencies(workspacePath);
            
            // Find configuration files
            analysis.configs = await this.findConfigFiles(workspacePath);
            
            // Analyze scripts and commands
            analysis.scripts = await this.analyzeScripts(workspacePath);
            
            // Find entry points
            analysis.entry_points = await this.findEntryPoints(workspacePath);
            
            // Find test files
            analysis.test_files = await this.findTestFiles(workspacePath);
            
            // Find documentation
            analysis.documentation = await this.findDocumentation(workspacePath);
            
            // Get Git information
            analysis.git_info = await this.getGitInfo(workspacePath);
            
            // Calculate project statistics
            const stats = await this.calculateProjectStats(workspacePath);
            analysis.file_count = stats.fileCount;
            analysis.total_lines = stats.totalLines;
            analysis.main_files = stats.mainFiles;

        } catch (error) {
            console.log('Deep analysis error:', error);
        }

        return analysis;
    }

    private async analyzeProjectStructure(workspacePath: string): Promise<any> {
        const structure: any = {};
        
        try {
            const items = fs.readdirSync(workspacePath);
            for (const item of items) {
                if (item.startsWith('.') && item !== '.env' && item !== '.gitignore') continue;
                
                const itemPath = path.join(workspacePath, item);
                const stat = fs.statSync(itemPath);
                
                if (stat.isDirectory()) {
                    structure[item] = { type: 'directory', files: [] as string[] };
                    try {
                        const subItems = fs.readdirSync(itemPath);
                        structure[item].files = subItems.slice(0, 10); // Limit for performance
                    } catch (e) {
                        // Permission error, skip
                    }
                } else {
                    structure[item] = { type: 'file', size: stat.size };
                }
            }
        } catch (error) {
            console.log('Structure analysis error:', error);
        }
        
        return structure;
    }

    private async detectProjectTypeAndLanguages(workspacePath: string): Promise<{type: string, languages: string[], frameworks: string[]}> {
        const languages = new Set<string>();
        const frameworks = new Set<string>();
        let projectType = 'Unknown';
        
        try {
            const files = fs.readdirSync(workspacePath);
            
            // Check for specific project indicators
            if (files.includes('package.json')) {
                projectType = 'Node.js/JavaScript';
                languages.add('JavaScript');
                
                const packageJson = JSON.parse(fs.readFileSync(path.join(workspacePath, 'package.json'), 'utf8'));
                if (packageJson.dependencies) {
                    if (packageJson.dependencies.react) frameworks.add('React');
                    if (packageJson.dependencies.vue) frameworks.add('Vue.js');
                    if (packageJson.dependencies.angular || packageJson.dependencies['@angular/core']) frameworks.add('Angular');
                    if (packageJson.dependencies.express) frameworks.add('Express.js');
                    if (packageJson.dependencies.next) frameworks.add('Next.js');
                    if (packageJson.dependencies.typescript || packageJson.devDependencies?.typescript) {
                        languages.add('TypeScript');
                        projectType = 'Node.js/TypeScript';
                    }
                }
            }
            
            if (files.includes('requirements.txt') || files.includes('setup.py') || files.includes('pyproject.toml')) {
                projectType = 'Python';
                languages.add('Python');
                
                if (files.includes('requirements.txt')) {
                    const requirements = fs.readFileSync(path.join(workspacePath, 'requirements.txt'), 'utf8');
                    if (requirements.includes('django')) frameworks.add('Django');
                    if (requirements.includes('flask')) frameworks.add('Flask');
                    if (requirements.includes('fastapi')) frameworks.add('FastAPI');
                    if (requirements.includes('streamlit')) frameworks.add('Streamlit');
                }
            }
            
            if (files.includes('pom.xml') || files.includes('build.gradle')) {
                projectType = 'Java';
                languages.add('Java');
                
                if (files.includes('pom.xml')) {
                    const pom = fs.readFileSync(path.join(workspacePath, 'pom.xml'), 'utf8');
                    if (pom.includes('spring')) frameworks.add('Spring');
                }
            }
            
            if (files.includes('Cargo.toml')) {
                projectType = 'Rust';
                languages.add('Rust');
            }
            
            if (files.includes('go.mod')) {
                projectType = 'Go';
                languages.add('Go');
            }
            
            if (files.includes('composer.json')) {
                projectType = 'PHP';
                languages.add('PHP');
                
                const composer = JSON.parse(fs.readFileSync(path.join(workspacePath, 'composer.json'), 'utf8'));
                if (composer.require && composer.require['laravel/framework']) frameworks.add('Laravel');
            }
            
            // Scan for file extensions
            this.scanForLanguagesByExtension(workspacePath, languages);
            
        } catch (error) {
            console.log('Project type detection error:', error);
        }
        
        return {
            type: projectType,
            languages: Array.from(languages),
            frameworks: Array.from(frameworks)
        };
    }

    private scanForLanguagesByExtension(dirPath: string, languages: Set<string>, depth: number = 0): void {
        if (depth > 2) return; // Limit recursion depth
        
        try {
            const items = fs.readdirSync(dirPath);
            for (const item of items) {
                if (item.startsWith('.')) continue;
                
                const itemPath = path.join(dirPath, item);
                const stat = fs.statSync(itemPath);
                
                if (stat.isDirectory() && !['node_modules', 'venv', '__pycache__', 'target', 'build'].includes(item)) {
                    this.scanForLanguagesByExtension(itemPath, languages, depth + 1);
                } else if (stat.isFile()) {
                    const ext = path.extname(item).toLowerCase();
                    switch (ext) {
                        case '.js': languages.add('JavaScript'); break;
                        case '.ts': languages.add('TypeScript'); break;
                        case '.py': languages.add('Python'); break;
                        case '.java': languages.add('Java'); break;
                        case '.cpp': case '.cc': case '.cxx': languages.add('C++'); break;
                        case '.c': languages.add('C'); break;
                        case '.cs': languages.add('C#'); break;
                        case '.rs': languages.add('Rust'); break;
                        case '.go': languages.add('Go'); break;
                        case '.php': languages.add('PHP'); break;
                        case '.rb': languages.add('Ruby'); break;
                        case '.swift': languages.add('Swift'); break;
                        case '.kt': languages.add('Kotlin'); break;
                        case '.html': languages.add('HTML'); break;
                        case '.css': languages.add('CSS'); break;
                        case '.scss': case '.sass': languages.add('SCSS/Sass'); break;
                    }
                }
            }
        } catch (error) {
            // Permission error, skip
        }
    }

    private async analyzeDependencies(workspacePath: string): Promise<any> {
        const dependencies: any = {};
        
        try {
            // Node.js dependencies
            const packageJsonPath = path.join(workspacePath, 'package.json');
            if (fs.existsSync(packageJsonPath)) {
                const packageJson = JSON.parse(fs.readFileSync(packageJsonPath, 'utf8'));
                dependencies['npm'] = {
                    dependencies: packageJson.dependencies || {},
                    devDependencies: packageJson.devDependencies || {},
                    scripts: packageJson.scripts || {}
                };
            }
            
            // Python dependencies
            const requirementsPath = path.join(workspacePath, 'requirements.txt');
            if (fs.existsSync(requirementsPath)) {
                const requirements = fs.readFileSync(requirementsPath, 'utf8');
                dependencies['pip'] = requirements.split('\n').filter(line => line.trim() && !line.startsWith('#'));
            }
            
            // Java dependencies (Maven)
            const pomPath = path.join(workspacePath, 'pom.xml');
            if (fs.existsSync(pomPath)) {
                dependencies['maven'] = 'Found pom.xml - Maven project detected';
            }
            
            // Rust dependencies
            const cargoPath = path.join(workspacePath, 'Cargo.toml');
            if (fs.existsSync(cargoPath)) {
                const cargo = fs.readFileSync(cargoPath, 'utf8');
                dependencies['cargo'] = 'Found Cargo.toml - Rust project detected';
            }
            
        } catch (error) {
            console.log('Dependencies analysis error:', error);
        }
        
        return dependencies;
    }

    private async findConfigFiles(workspacePath: string): Promise<string[]> {
        const configFiles = [];
        const configPatterns = [
            '.env', '.env.local', '.env.production',
            'config.json', 'config.yaml', 'config.yml',
            'tsconfig.json', 'jsconfig.json',
            '.eslintrc.*', '.prettierrc.*',
            'webpack.config.js', 'vite.config.*',
            'docker-compose.yml', 'Dockerfile',
            '.gitignore', '.editorconfig'
        ];
        
        try {
            const files = fs.readdirSync(workspacePath);
            for (const file of files) {
                for (const pattern of configPatterns) {
                    if (pattern.includes('*')) {
                        const regex = new RegExp(pattern.replace('*', '.*'));
                        if (regex.test(file)) {
                            configFiles.push(file);
                        }
                    } else if (file === pattern) {
                        configFiles.push(file);
                    }
                }
            }
        } catch (error) {
            console.log('Config files search error:', error);
        }
        
        return configFiles;
    }

    private async analyzeScripts(workspacePath: string): Promise<any> {
        const scripts: any = {};
        
        try {
            // NPM scripts
            const packageJsonPath = path.join(workspacePath, 'package.json');
            if (fs.existsSync(packageJsonPath)) {
                const packageJson = JSON.parse(fs.readFileSync(packageJsonPath, 'utf8'));
                if (packageJson.scripts) {
                    scripts['npm'] = packageJson.scripts;
                }
            }
            
            // Python scripts
            const setupPyPath = path.join(workspacePath, 'setup.py');
            if (fs.existsSync(setupPyPath)) {
                scripts['python'] = 'Found setup.py';
            }
            
            // Makefile
            const makefilePath = path.join(workspacePath, 'Makefile');
            if (fs.existsSync(makefilePath)) {
                scripts['make'] = 'Found Makefile';
            }
            
        } catch (error) {
            console.log('Scripts analysis error:', error);
        }
        
        return scripts;
    }

    private async findEntryPoints(workspacePath: string): Promise<string[]> {
        const entryPoints = [];
        const entryPatterns = [
            'main.py', 'app.py', '__main__.py',
            'index.js', 'main.js', 'app.js', 'server.js',
            'index.ts', 'main.ts', 'app.ts', 'server.ts',
            'Main.java', 'App.java',
            'main.go',
            'main.rs',
            'index.html'
        ];
        
        try {
            for (const pattern of entryPatterns) {
                const filePath = path.join(workspacePath, pattern);
                if (fs.existsSync(filePath)) {
                    entryPoints.push(pattern);
                }
            }
            
            // Check src directory
            const srcPath = path.join(workspacePath, 'src');
            if (fs.existsSync(srcPath)) {
                for (const pattern of entryPatterns) {
                    const filePath = path.join(srcPath, pattern);
                    if (fs.existsSync(filePath)) {
                        entryPoints.push(`src/${pattern}`);
                    }
                }
            }
        } catch (error) {
            console.log('Entry points search error:', error);
        }
        
        return entryPoints;
    }

    private async findTestFiles(workspacePath: string): Promise<string[]> {
        const testFiles: string[] = [];
        
        try {
            this.scanForTestFiles(workspacePath, testFiles);
        } catch (error) {
            console.log('Test files search error:', error);
        }
        
        return testFiles;
    }

    private scanForTestFiles(dirPath: string, testFiles: string[], basePath: string = ''): void {
        try {
            const items = fs.readdirSync(dirPath);
            for (const item of items) {
                if (item.startsWith('.') || item === 'node_modules') continue;
                
                const itemPath = path.join(dirPath, item);
                const relativePath = basePath ? `${basePath}/${item}` : item;
                const stat = fs.statSync(itemPath);
                
                if (stat.isDirectory() && ['test', 'tests', '__tests__', 'spec'].includes(item)) {
                    testFiles.push(relativePath);
                } else if (stat.isFile()) {
                    if (item.includes('test') || item.includes('spec') || 
                        item.endsWith('.test.js') || item.endsWith('.test.ts') ||
                        item.endsWith('.spec.js') || item.endsWith('.spec.ts') ||
                        item.endsWith('_test.py') || item.endsWith('test_.py')) {
                        testFiles.push(relativePath);
                    }
                } else if (stat.isDirectory() && testFiles.length < 20) {
                    this.scanForTestFiles(itemPath, testFiles, relativePath);
                }
            }
        } catch (error) {
            // Permission error, skip
        }
    }

    private async findDocumentation(workspacePath: string): Promise<string[]> {
        const docFiles = [];
        const docPatterns = [
            'README.md', 'README.txt', 'README.rst',
            'CHANGELOG.md', 'CHANGELOG.txt',
            'LICENSE', 'LICENSE.md', 'LICENSE.txt',
            'CONTRIBUTING.md', 'CONTRIBUTING.txt',
            'docs', 'documentation', 'wiki'
        ];
        
        try {
            const files = fs.readdirSync(workspacePath);
            for (const file of files) {
                if (docPatterns.includes(file) || docPatterns.includes(file.toLowerCase())) {
                    docFiles.push(file);
                }
            }
        } catch (error) {
            console.log('Documentation search error:', error);
        }
        
        return docFiles;
    }

    private async getGitInfo(workspacePath: string): Promise<any> {
        const gitInfo: any = {};
        
        try {
            const gitPath = path.join(workspacePath, '.git');
            if (fs.existsSync(gitPath)) {
                gitInfo['hasGit'] = true;
                
                // Try to get git information
                try {
                    const { stdout: branch } = await execAsync('git branch --show-current', { cwd: workspacePath });
                    gitInfo['currentBranch'] = branch.trim();
                } catch (e) {
                    gitInfo['currentBranch'] = 'unknown';
                }
                
                try {
                    const { stdout: status } = await execAsync('git status --porcelain', { cwd: workspacePath });
                    gitInfo['hasChanges'] = status.trim().length > 0;
                } catch (e) {
                    gitInfo['hasChanges'] = false;
                }
            } else {
                gitInfo['hasGit'] = false;
            }
        } catch (error) {
            console.log('Git info error:', error);
            gitInfo['hasGit'] = false;
        }
        
        return gitInfo;
    }

    private async calculateProjectStats(workspacePath: string): Promise<{fileCount: number, totalLines: number, mainFiles: string[]}> {
        const stats = { fileCount: 0, totalLines: 0, mainFiles: [] };
        
        try {
            this.calculateStatsRecursive(workspacePath, stats, 0);
        } catch (error) {
            console.log('Stats calculation error:', error);
        }
        
        return stats;
    }

    private calculateStatsRecursive(dirPath: string, stats: any, depth: number): void {
        if (depth > 3) return; // Limit depth
        
        try {
            const items = fs.readdirSync(dirPath);
            for (const item of items) {
                if (item.startsWith('.') || ['node_modules', 'venv', '__pycache__', 'target', 'build', 'dist'].includes(item)) continue;
                
                const itemPath = path.join(dirPath, item);
                const stat = fs.statSync(itemPath);
                
                if (stat.isDirectory()) {
                    this.calculateStatsRecursive(itemPath, stats, depth + 1);
                } else if (stat.isFile()) {
                    stats.fileCount++;
                    
                    // Count lines for text files
                    const ext = path.extname(item).toLowerCase();
                    if (['.js', '.ts', '.py', '.java', '.cpp', '.c', '.cs', '.rs', '.go', '.php', '.rb', '.html', '.css'].includes(ext)) {
                        try {
                            const content = fs.readFileSync(itemPath, 'utf8');
                            const lines = content.split('\n').length;
                            stats.totalLines += lines;
                            
                            // Track main files
                            if (lines > 50 && stats.mainFiles.length < 10) {
                                const relativePath = path.relative(dirPath.split(path.sep)[0], itemPath);
                                stats.mainFiles.push(`${item} (${lines} lines)`);
                            }
                        } catch (e) {
                            // Binary file or permission error
                        }
                    }
                }
            }
        } catch (error) {
            // Permission error, skip
        }
    }

    private generateProjectContext(analysis: any): string {
        let context = `PROJECT ANALYSIS:\n`;
        context += `Type: ${analysis.projectType}\n`;
        context += `Languages: ${analysis.languages.join(', ')}\n`;
        
        if (analysis.frameworks.length > 0) {
            context += `Frameworks: ${analysis.frameworks.join(', ')}\n`;
        }
        
        context += `Files: ${analysis.file_count} files, ${analysis.total_lines} lines of code\n`;
        
        if (analysis.entry_points.length > 0) {
            context += `Entry Points: ${analysis.entry_points.join(', ')}\n`;
        }
        
        if (analysis.test_files.length > 0) {
            context += `Tests: ${analysis.test_files.length} test files found\n`;
        }
        
        if (analysis.git_info.hasGit) {
            context += `Git: Repository on branch ${analysis.git_info.currentBranch}\n`;
        }
        
        if (analysis.dependencies.npm) {
            const deps = Object.keys(analysis.dependencies.npm.dependencies || {});
            if (deps.length > 0) {
                context += `NPM Dependencies: ${deps.slice(0, 10).join(', ')}\n`;
            }
        }
        
        return context;
    }

    private _cachedLocalModel: { name: string; checkedAt: number } | undefined;

    private async _detectLocalModel(): Promise<string> {
        const now = Date.now();
        if (this._cachedLocalModel && now - this._cachedLocalModel.checkedAt < 30_000) {
            return this._cachedLocalModel.name;
        }
        const res = await fetch('http://localhost:11434/api/tags');
        if (!res.ok) {
            throw new Error(`Ollama not reachable (${res.status}). Start Ollama with a local model installed.`);
        }
        const data = await res.json() as { models?: Array<{ name?: string }> };
        const names = (data.models || [])
            .map(m => m.name || '')
            .filter(Boolean)
            .filter(n => !/embed|bge|minilm|e5/i.test(n));
        if (!names.length) {
            throw new Error('No local chat models found in Ollama. Run `ollama pull <model>` first.');
        }
        const preferred = names.find(n => /coder|codellama|deepseek-coder|starcoder|codestral/i.test(n)) || names[0];
        this._cachedLocalModel = { name: preferred, checkedAt: now };
        return preferred;
    }

    // Generate response using Ollama API
    private async generateResponse(prompt: string): Promise<string> {
        try {
            const detectedModel = await this._detectLocalModel();
            const response = await fetch('http://localhost:11434/api/generate', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    model: detectedModel,
                    prompt: prompt,
                    stream: false,
                    options: {
                        temperature: 0.7,
                        num_predict: 2000
                    }
                })
            });

            if (response.ok) {
                const data = await response.json() as any;
                return data.response || 'No response received';
            } else {
                return `Error: ${response.status} ${response.statusText}`;
            }
        } catch (error) {
            return `Error generating response: ${error}`;
        }
    }

    // Apply code changes directly to the current file
    private async applyCodeToCurrentFile(code: string, webviewView: vscode.WebviewView): Promise<void> {
        const activeEditor = vscode.window.activeTextEditor;
        if (!activeEditor) {
            webviewView.webview.postMessage({
                type: 'response',
                text: '❌ No active file to modify. Please open a file first.'
            });
            return;
        }

        try {
            // Create backup
            const originalContent = activeEditor.document.getText();
            const backupPath = activeEditor.document.fileName + '.backup';
            fs.writeFileSync(backupPath, originalContent);

            // Apply the code
            await activeEditor.edit(editBuilder => {
                const fullRange = new vscode.Range(
                    activeEditor.document.positionAt(0),
                    activeEditor.document.positionAt(originalContent.length)
                );
                editBuilder.replace(fullRange, code);
            });

            webviewView.webview.postMessage({
                type: 'response',
                text: `✅ Code applied to ${path.basename(activeEditor.document.fileName)}\n💾 Backup created: ${path.basename(backupPath)}`
            });

            // Save the file
            await activeEditor.document.save();

        } catch (error) {
            webviewView.webview.postMessage({
                type: 'response',
                text: `❌ Error applying code: ${error}`
            });
        }
    }

    // Helper method for advanced functions to create files without webview dependency
    private async createFilesFromResponse(response: string): Promise<void> {
        try {
            const workspaceFolder = vscode.workspace.workspaceFolders?.[0];
            if (!workspaceFolder) {
                return;
            }

            // Try to extract files from response
            const files = this.extractFilesFromResponse(response);
            
            if (files.length === 0) {
                // Try alternative format
                const alternativeFiles = this.extractAlternativeFormat(response);
                if (alternativeFiles.length > 0) {
                    files.push(...alternativeFiles);
                }
            }
            
            if (files.length === 0) {
                // Try code blocks
                const codeBlocks = this.extractCodeBlocks(response);
                for (const block of codeBlocks) {
                    const ext = this.getExtensionForLanguage(block.language);
                    const fileName = `generated_${Date.now()}${ext}`;
                    files.push({
                        path: fileName,
                        content: block.content
                    });
                }
            }

            // Create files
            for (const file of files) {
                const filePath = path.join(workspaceFolder.uri.fsPath, file.path);
                const dirPath = path.dirname(filePath);
                
                // Create directory if it doesn't exist
                if (!fs.existsSync(dirPath)) {
                    fs.mkdirSync(dirPath, { recursive: true });
                }
                
                // Write file
                fs.writeFileSync(filePath, file.content);
            }
        } catch (error) {
            console.log('Error creating files from response:', error);
        }
    }

    // Advanced AI Assistant Functions
    private async performCodeReview(filePath: string): Promise<string> {
        try {
            const content = fs.readFileSync(filePath, 'utf8');
            const reviewPrompt = `Please review this code for:\n1. Code quality and best practices\n2. Potential bugs or security issues\n3. Performance improvements\n4. Maintainability suggestions\n\nCode:\n${content}`;
            
            return await this.generateResponse(reviewPrompt);
        } catch (error) {
            return `Error reviewing code: ${error}`;
        }
    }

    private async suggestArchitecturalImprovements(): Promise<string> {
        if (!this._workspaceAnalysis) {
            await this.analyzeWorkspace();
        }
        
        const prompt = `Based on this project analysis:\n${JSON.stringify(this._workspaceAnalysis, null, 2)}\n\nSuggest architectural improvements, design patterns, and best practices for this ${this._workspaceAnalysis.projectType} project.`;
        
        return await this.generateResponse(prompt);
    }

    private async generateTestSuites(filePath: string): Promise<string> {
        try {
            const content = fs.readFileSync(filePath, 'utf8');
            const testPrompt = `Generate comprehensive test suites for this code. Include unit tests, integration tests, and edge cases:\n\n${content}`;
            
            const response = await this.generateResponse(testPrompt);
            
            // Try to create test files automatically
            await this.createFilesFromResponse(response);
            
            return response;
        } catch (error) {
            return `Error generating tests: ${error}`;
        }
    }

    private async optimizeCode(filePath: string): Promise<string> {
        try {
            const content = fs.readFileSync(filePath, 'utf8');
            const optimizePrompt = `Optimize this code for better performance, readability, and maintainability:\n\n${content}`;
            
            const response = await this.generateResponse(optimizePrompt);
            
            // Backup original file
            const backupPath = filePath + '.backup';
            fs.writeFileSync(backupPath, content);
            
            // Try to apply optimizations
            await this.createFilesFromResponse(response);
            
            return response;
        } catch (error) {
            return `Error optimizing code: ${error}`;
        }
    }

    private async explainCode(filePath: string): Promise<string> {
        try {
            const content = fs.readFileSync(filePath, 'utf8');
            const explainPrompt = `Explain this code in detail - what it does, how it works, and the logic behind each part:\n\n${content}`;
            
            return await this.generateResponse(explainPrompt);
        } catch (error) {
            return `Error explaining code: ${error}`;
        }
    }

    private async generateDocumentation(): Promise<string> {
        if (!this._workspaceAnalysis) {
            await this.analyzeWorkspace();
        }
        
        const prompt = `Generate comprehensive documentation for this project:\n${JSON.stringify(this._workspaceAnalysis, null, 2)}\n\nInclude README.md, API documentation, setup instructions, and user guides.`;
        
        const response = await this.generateResponse(prompt);
        
        // Try to create documentation files
        await this.createFilesFromResponse(response);
        
        return response;
    }

    private async refactorCode(filePath: string, refactorType: string): Promise<string> {
        try {
            const content = fs.readFileSync(filePath, 'utf8');
            const refactorPrompt = `Refactor this code using ${refactorType} pattern/approach:\n\n${content}`;
            
            const response = await this.generateResponse(refactorPrompt);
            
            // Backup original file
            const backupPath = filePath + '.backup';
            fs.writeFileSync(backupPath, content);
            
            // Apply refactoring
            await this.createFilesFromResponse(response);
            
            return response;
        } catch (error) {
            return `Error refactoring code: ${error}`;
        }
    }

    private async checkSecurity(): Promise<string> {
        if (!this._workspaceAnalysis) {
            await this.analyzeWorkspace();
        }
        
        const prompt = `Perform a security audit of this project. Check for:\n1. Common vulnerabilities\n2. Dependency security issues\n3. Configuration problems\n4. Data exposure risks\n\nProject details:\n${JSON.stringify(this._workspaceAnalysis, null, 2)}`;
        
        return await this.generateResponse(prompt);
    }

    private async generateMigrationPlan(fromTech: string, toTech: string): Promise<string> {
        if (!this._workspaceAnalysis) {
            await this.analyzeWorkspace();
        }
        
        const prompt = `Create a detailed migration plan to migrate this ${fromTech} project to ${toTech}:\n\nCurrent project:\n${JSON.stringify(this._workspaceAnalysis, null, 2)}\n\nInclude steps, code examples, and potential challenges.`;
        
        return await this.generateResponse(prompt);
    }

    private async analyzePerformance(): Promise<string> {
        if (!this._workspaceAnalysis) {
            await this.analyzeWorkspace();
        }
        
        // Find main files to analyze
        const mainFiles = this._workspaceAnalysis.entry_points || [];
        let codeContent = '';
        
        for (const file of mainFiles.slice(0, 3)) { // Analyze first 3 main files
            try {
                const workspacePath = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
                if (workspacePath) {
                    const filePath = path.join(workspacePath, file);
                    if (fs.existsSync(filePath)) {
                        codeContent += `\n\n=== ${file} ===\n${fs.readFileSync(filePath, 'utf8')}`;
                    }
                }
            } catch (error) {
                console.log(`Error reading ${file}:`, error);
            }
        }
        
        const prompt = `Analyze the performance of this code and suggest optimizations:\n\nProject type: ${this._workspaceAnalysis.projectType}\nMain files:${codeContent}`;
        
        return await this.generateResponse(prompt);
    }

    private async generateAPIDocumentation(): Promise<string> {
        if (!this._workspaceAnalysis) {
            await this.analyzeWorkspace();
        }
        
        // Find API-related files
        const workspacePath = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
        let apiContent = '';
        
        if (workspacePath) {
            // Look for common API file patterns
            const apiPatterns = ['app.js', 'server.js', 'main.py', 'app.py', 'routes', 'controllers', 'api'];
            
            for (const pattern of apiPatterns) {
                try {
                    const filePath = path.join(workspacePath, pattern);
                    if (fs.existsSync(filePath)) {
                        if (fs.statSync(filePath).isFile()) {
                            apiContent += `\n\n=== ${pattern} ===\n${fs.readFileSync(filePath, 'utf8')}`;
                        }
                    }
                } catch (error) {
                    continue;
                }
            }
        }
        
        const prompt = `Generate comprehensive API documentation for this project:\n\nProject: ${this._workspaceAnalysis.projectType}\nAPI Code:${apiContent}\n\nInclude endpoints, parameters, responses, examples, and OpenAPI/Swagger specifications.`;
        
        const response = await this.generateResponse(prompt);
        
        // Try to create API documentation files
        await this.createFilesFromResponse(response);
        
        return response;
    }

    // Get current file context for enhanced responses
    private getCurrentFileContext(): string {
        const activeEditor = vscode.window.activeTextEditor;
        if (!activeEditor) {
            return '\n\n=== NO FILE OPEN ===\nNo file is currently open in the editor.\n';
        }

        const fileName = path.basename(activeEditor.document.fileName);
        const fullPath = activeEditor.document.fileName;
        const fileContent = activeEditor.document.getText();
        const language = activeEditor.document.languageId;
        const lineCount = activeEditor.document.lineCount;
        const selection = activeEditor.selection;
        const cursorPosition = activeEditor.selection.active;
        
        let context = `\n\n=== CURRENT FILE CONTEXT ===\n`;
        context += `File: ${fileName}\n`;
        context += `Full Path: ${fullPath}\n`;
        context += `Language: ${language}\n`;
        context += `Lines: ${lineCount}\n`;
        context += `Cursor Position: Line ${cursorPosition.line + 1}, Column ${cursorPosition.character + 1}\n`;
        
        // Check if file is modified
        if (activeEditor.document.isDirty) {
            context += `Status: ⚠️ File has unsaved changes\n`;
        } else {
            context += `Status: ✅ File is saved\n`;
        }
        
        // Analyze file structure
        const imports = this.extractImports(fileContent, language);
        const functions = this.extractFunctions(fileContent, language);
        const classes = this.extractClasses(fileContent, language);
        
        if (imports.length > 0) {
            context += `Imports: ${imports.slice(0, 5).join(', ')}${imports.length > 5 ? ` (and ${imports.length - 5} more)` : ''}\n`;
        }
        
        if (functions.length > 0) {
            context += `Functions: ${functions.slice(0, 5).join(', ')}${functions.length > 5 ? ` (and ${functions.length - 5} more)` : ''}\n`;
        }
        
        if (classes.length > 0) {
            context += `Classes: ${classes.slice(0, 3).join(', ')}${classes.length > 3 ? ` (and ${classes.length - 3} more)` : ''}\n`;
        }
        
        if (!selection.isEmpty) {
            const selectedText = activeEditor.document.getText(selection);
            context += `\nSelected Text (lines ${selection.start.line + 1}-${selection.end.line + 1}):\n\`\`\`${language}\n${selectedText}\n\`\`\`\n`;
        }
        
        // Include relevant file content
        if (fileContent.length < 8000) {
            context += `\nFull File Content:\n\`\`\`${language}\n${fileContent}\n\`\`\`\n`;
        } else {
            // For large files, include context around cursor
            const lines = fileContent.split('\n');
            const cursorLine = cursorPosition.line;
            const startLine = Math.max(0, cursorLine - 25);
            const endLine = Math.min(lines.length, cursorLine + 25);
            const contextLines = lines.slice(startLine, endLine);
            
            context += `\nFile Content (around cursor, lines ${startLine + 1}-${endLine}):\n\`\`\`${language}\n${contextLines.join('\n')}\n\`\`\`\n`;
            
            if (startLine > 0) {
                context += `\n(File continues above...)\n`;
            }
            if (endLine < lines.length) {
                context += `\n(File continues below...)\n`;
            }
        }
        
        return context;
    }

    // Helper methods for code analysis
    private extractImports(content: string, language: string): string[] {
        const imports: string[] = [];
        const lines = content.split('\n');
        
        for (const line of lines.slice(0, 50)) { // Check first 50 lines
            const trimmed = line.trim();
            if (language === 'typescript' || language === 'javascript') {
                if (trimmed.startsWith('import ') && trimmed.includes('from')) {
                    const match = trimmed.match(/from\s+['"`]([^'"`]+)['"`]/);
                    if (match) imports.push(match[1]);
                } else if (trimmed.startsWith('const ') && trimmed.includes('require(')) {
                    const match = trimmed.match(/require\(['"`]([^'"`]+)['"`]\)/);
                    if (match) imports.push(match[1]);
                }
            } else if (language === 'python') {
                if (trimmed.startsWith('import ') || trimmed.startsWith('from ')) {
                    imports.push(trimmed.replace(/^(import|from)\s+/, '').split(' ')[0]);
                }
            }
        }
        
        return [...new Set(imports)]; // Remove duplicates
    }

    private extractFunctions(content: string, language: string): string[] {
        const functions: string[] = [];
        const lines = content.split('\n');
        
        for (const line of lines) {
            const trimmed = line.trim();
            if (language === 'typescript' || language === 'javascript') {
                const funcMatch = trimmed.match(/^(?:export\s+)?(?:async\s+)?function\s+(\w+)/);
                const arrowMatch = trimmed.match(/^(?:export\s+)?(?:const|let|var)\s+(\w+)\s*=\s*(?:async\s+)?\(/);
                if (funcMatch) functions.push(funcMatch[1]);
                if (arrowMatch) functions.push(arrowMatch[1]);
            } else if (language === 'python') {
                const match = trimmed.match(/^def\s+(\w+)/);
                if (match) functions.push(match[1]);
            }
        }
        
        return functions;
    }

    private extractClasses(content: string, language: string): string[] {
        const classes: string[] = [];
        const lines = content.split('\n');
        
        for (const line of lines) {
            const trimmed = line.trim();
            if (language === 'typescript' || language === 'javascript') {
                const match = trimmed.match(/^(?:export\s+)?class\s+(\w+)/);
                if (match) classes.push(match[1]);
            } else if (language === 'python') {
                const match = trimmed.match(/^class\s+(\w+)/);
                if (match) classes.push(match[1]);
            }
        }
        
        return classes;
    }

    // Enhanced message handling with advanced functions
    private async handleAdvancedCommands(message: string): Promise<string | null> {
        const lowerMessage = message.toLowerCase();
        
        if (lowerMessage.includes('review code') || lowerMessage.includes('code review')) {
            const activeEditor = vscode.window.activeTextEditor;
            if (activeEditor) {
                return await this.performCodeReview(activeEditor.document.fileName);
            } else {
                return "Please open a file to review.";
            }
        }
        
        if (lowerMessage.includes('suggest architecture') || lowerMessage.includes('architectural improvements')) {
            return await this.suggestArchitecturalImprovements();
        }
        
        if (lowerMessage.includes('generate tests') || lowerMessage.includes('create tests')) {
            const activeEditor = vscode.window.activeTextEditor;
            if (activeEditor) {
                return await this.generateTestSuites(activeEditor.document.fileName);
            } else {
                return "Please open a file to generate tests for.";
            }
        }
        
        if (lowerMessage.includes('optimize code') || lowerMessage.includes('optimize this')) {
            const activeEditor = vscode.window.activeTextEditor;
            if (activeEditor) {
                return await this.optimizeCode(activeEditor.document.fileName);
            } else {
                return "Please open a file to optimize.";
            }
        }
        
        if (lowerMessage.includes('explain code') || lowerMessage.includes('explain this')) {
            const activeEditor = vscode.window.activeTextEditor;
            if (activeEditor) {
                return await this.explainCode(activeEditor.document.fileName);
            } else {
                return "Please open a file to explain.";
            }
        }
        
        if (lowerMessage.includes('generate documentation') || lowerMessage.includes('create docs')) {
            return await this.generateDocumentation();
        }
        
        if (lowerMessage.includes('refactor')) {
            const activeEditor = vscode.window.activeTextEditor;
            if (activeEditor) {
                // Extract refactor type from message
                let refactorType = 'clean code principles';
                if (lowerMessage.includes('mvc')) refactorType = 'MVC';
                if (lowerMessage.includes('singleton')) refactorType = 'Singleton';
                if (lowerMessage.includes('factory')) refactorType = 'Factory';
                if (lowerMessage.includes('observer')) refactorType = 'Observer';
                
                return await this.refactorCode(activeEditor.document.fileName, refactorType);
            } else {
                return "Please open a file to refactor.";
            }
        }
        
        if (lowerMessage.includes('security audit') || lowerMessage.includes('check security')) {
            return await this.checkSecurity();
        }
        
        if (lowerMessage.includes('migrate') || lowerMessage.includes('migration plan')) {
            // Extract technologies from message
            let fromTech = this._workspaceAnalysis?.projectType || 'current project';
            let toTech = 'target technology';
            
            // Simple extraction - can be improved
            if (lowerMessage.includes('to react')) toTech = 'React';
            if (lowerMessage.includes('to vue')) toTech = 'Vue.js';
            if (lowerMessage.includes('to angular')) toTech = 'Angular';
            if (lowerMessage.includes('to python')) toTech = 'Python';
            if (lowerMessage.includes('to node')) toTech = 'Node.js';
            
            return await this.generateMigrationPlan(fromTech, toTech);
        }
        
        if (lowerMessage.includes('analyze performance') || lowerMessage.includes('performance analysis')) {
            return await this.analyzePerformance();
        }
        
        if (lowerMessage.includes('api documentation') || lowerMessage.includes('api docs')) {
            return await this.generateAPIDocumentation();
        }
        
        return null; // Not an advanced command, proceed with normal processing
    }

    private loadChatHistory() {
        try {
            const history = this._context.globalState.get<Array<{role: string, content: string, timestamp: number}>>('astrelium.chatHistory', []);
            if (Array.isArray(history)) {
                this._chatHistory = history;
            }
            const saved = this._context.globalState.get<Array<{id: string, title: string, timestamp: number, messages: any[]}>>('astrelium.savedSessions', []);
            if (Array.isArray(saved)) {
                this._savedSessions = saved;
            }
        } catch (error) {
            console.log('Failed to load chat history:', error);
        }
    }

    private saveChatHistory() {
        try {
            void this._context.globalState.update('astrelium.chatHistory', this._chatHistory);
            void this._context.globalState.update('astrelium.savedSessions', this._savedSessions);
        } catch (error) {
            console.log('Failed to save chat history:', error);
        }
    }

    private archiveChatSession(title: string, messages: any[]) {
        const clean = messages.map((m) => ({
            type: m.type || (m.role === 'user' ? 'user' : 'ai'),
            text: String(m.text || m.content || ''),
            meta: m.meta || undefined
        })).filter((m) => m.text);
        if (!clean.length) return;
        const firstUser = clean.find((m) => m.type === 'user');
        const label = (title && title !== 'Chat') ? title : (firstUser ? firstUser.text.slice(0, 40) : 'Chat');
        this._savedSessions.unshift({
            id: String(Date.now()),
            title: label,
            timestamp: Date.now(),
            messages: clean
        });
        if (this._savedSessions.length > 30) {
            this._savedSessions = this._savedSessions.slice(0, 30);
        }
        this.saveChatHistory();
    }

    private addToHistory(role: string, content: string) {
        this._chatHistory.push({
            role,
            content,
            timestamp: Date.now()
        });
        
        // Keep only last 50 messages
        if (this._chatHistory.length > 50) {
            this._chatHistory = this._chatHistory.slice(-50);
        }
        
        this.saveChatHistory();
    }

    private sendHistoryToWebview(webviewView: vscode.WebviewView) {
        webviewView.webview.postMessage({
            type: 'historyData',
            sessions: this._savedSessions,
            history: this._chatHistory
        });
    }

    private clearHistory() {
        this._chatHistory = [];
        this._savedSessions = [];
        this.saveChatHistory();
    }

    private detectCodeRequest(text: string): boolean {
        const codeKeywords = [
            'create', 'make', 'build', 'write', 'generate', 'develop', 'code',
            'project', 'app', 'application', 'website', 'script', 'program',
            'function', 'class', 'component', 'module', 'file', 'folder',
            'python', 'javascript', 'typescript', 'html', 'css', 'java', 'cpp', 'c++',
            'react', 'node', 'express', 'flask', 'django', 'vue', 'angular', 'api',
            'add', 'insert', 'modify', 'update', 'fix', 'implement', 'refactor'
        ];
        
        const lowerText = text.toLowerCase();
        
        // Check for explicit code modification requests
        const fileModificationPatterns = [
            /add.*function/i,
            /add.*method/i,
            /add.*class/i,
            /add.*variable/i,
            /modify.*file/i,
            /update.*code/i,
            /fix.*bug/i,
            /implement.*feature/i,
            /add.*to.*file/i,
            /insert.*function/i,
            /create.*function/i,
            /write.*function/i,
            /add.*display/i,
            /in this file/i,
            /to this file/i,
            /current file/i,
            /this code/i,
            /refactor.*code/i,
            /improve.*code/i,
            /optimize.*code/i,
            /add.*import/i,
            /add.*export/i
        ];
        
        // Check for project creation patterns
        const projectPatterns = [
            /create.*app/i,
            /make.*program/i,
            /build.*project/i,
            /write.*code/i,
            /generate.*file/i,
            /develop.*application/i,
            /new.*project/i,
            /start.*project/i
        ];
        
        // Check if any pattern matches
        const hasFileModification = fileModificationPatterns.some(pattern => pattern.test(text));
        const hasProjectCreation = projectPatterns.some(pattern => pattern.test(text));
        const hasCodeKeywords = codeKeywords.some(keyword => lowerText.includes(keyword));
        
        return hasFileModification || hasProjectCreation || hasCodeKeywords;
    }

    private async processCodeCreationResponse(response: string, webviewView: vscode.WebviewView) {
        try {
            const activeEditor = vscode.window.activeTextEditor;
            const hasActiveFile = activeEditor !== undefined;
            
            // Check if this looks like a modification to the current file
            const isFileModification = hasActiveFile && (
                response.includes('display function') ||
                response.includes('add function') ||
                response.includes('modify') ||
                response.includes('update') ||
                response.includes('insert') ||
                (response.includes('function') && response.length < 2000) // Short function responses
            );

            if (isFileModification) {
                // Extract just the code from the response
                const codeBlocks = this.extractCodeBlocks(response);
                if (codeBlocks.length > 0) {
                    const mainCode = codeBlocks[0]; // Use the first code block
                    await this.applyCodeToCurrentFile(mainCode.content, webviewView);
                    
                    webviewView.webview.postMessage({ 
                        type: 'complete_response', 
                        text: response 
                    });
                    return;
                }
            }

            // Extract files from the AI response
            const files = this.extractFilesFromResponse(response);
            const commands = this.extractCommandsFromResponse(response);
            
            // If no structured files found, try to parse differently
            if (files.length === 0) {
                const alternativeFiles = this.extractAlternativeFormat(response);
                if (alternativeFiles.length > 0) {
                    files.push(...alternativeFiles);
                }
            }
            
            if (files.length === 0) {
                // Try to create files from code blocks
                const codeBlocks = this.extractCodeBlocks(response);
                if (codeBlocks.length > 0) {
                    await this.createFilesFromCodeBlocks(codeBlocks, webviewView);
                }
                
                webviewView.webview.postMessage({ 
                    type: 'complete_response', 
                    text: response 
                });
                return;
            }

            // Get workspace folder
            const workspaceFolder = vscode.workspace.workspaceFolders?.[0];
            if (!workspaceFolder) {
                webviewView.webview.postMessage({ 
                    type: 'response', 
                    text: '❌ **Error**: Please open a workspace folder first.' 
                });
                return;
            }

            webviewView.webview.postMessage({ 
                type: 'response', 
                text: `📁 **Creating ${files.length} file(s)...**` 
            });

            let createdFiles: string[] = [];
            
            // Create files
            for (const file of files) {
                try {
                    const filePath = path.join(workspaceFolder.uri.fsPath, file.path);
                    const dirPath = path.dirname(filePath);
                    
                    // Create directory if it doesn't exist
                    if (!fs.existsSync(dirPath)) {
                        fs.mkdirSync(dirPath, { recursive: true });
                    }
                    
                    // Write file
                    fs.writeFileSync(filePath, file.content);
                    createdFiles.push(file.path);
                    
                    webviewView.webview.postMessage({ 
                        type: 'response', 
                        text: `✅ **Created**: \`${file.path}\`` 
                    });
                    
                    // Open the first file in VS Code
                    if (createdFiles.length === 1) {
                        const document = await vscode.workspace.openTextDocument(filePath);
                        await vscode.window.showTextDocument(document);
                    }
                    
                } catch (error) {
                    webviewView.webview.postMessage({ 
                        type: 'response', 
                        text: `❌ **Error creating** \`${file.path}\`: ${error}` 
                    });
                }
            }

            if (createdFiles.length > 0) {
                webviewView.webview.postMessage({ 
                    type: 'response', 
                    text: `🎉 **Successfully created**: ${createdFiles.join(', ')}\n\n🔧 **Running build commands...**` 
                });

                // Execute commands if any
                if (commands.compile) {
                    await this.executeCommand('Compiling', commands.compile, workspaceFolder.uri.fsPath, webviewView);
                }
                
                if (commands.run) {
                    await this.executeCommand('Running', commands.run, workspaceFolder.uri.fsPath, webviewView);
                }
                
                if (commands.test) {
                    await this.executeCommand('Testing', commands.test, workspaceFolder.uri.fsPath, webviewView);
                }
            }

            // Send the original AI response
            webviewView.webview.postMessage({ 
                type: 'response', 
                text: `\n\n**Original Response:**\n${response}` 
            });

        } catch (error) {
            webviewView.webview.postMessage({ 
                type: 'response', 
                text: `❌ **Error processing code creation**: ${error}` 
            });
        }
    }

    private extractAlternativeFormat(response: string): Array<{path: string, content: string}> {
        const files: Array<{path: string, content: string}> = [];
        
        // Look for filename.ext followed by code block
        const regex = /([a-zA-Z0-9_.-]+\.[a-zA-Z]+)\s*[\r\n]+```[\w]*[\r\n]+([\s\S]*?)[\r\n]+```/g;
        let match;
        
        while ((match = regex.exec(response)) !== null) {
            files.push({
                path: match[1],
                content: match[2].trim()
            });
        }
        
        return files;
    }

    private extractCodeBlocks(response: string): Array<{language: string, content: string}> {
        const blocks: Array<{language: string, content: string}> = [];
        const regex = /```(\w+)?\s*\n([\s\S]*?)\n```/g;
        let match;
        
        while ((match = regex.exec(response)) !== null) {
            blocks.push({
                language: match[1] || 'text',
                content: match[2].trim()
            });
        }
        
        return blocks;
    }

    private async createFilesFromCodeBlocks(codeBlocks: Array<{language: string, content: string}>, webviewView: vscode.WebviewView) {
        const workspaceFolder = vscode.workspace.workspaceFolders?.[0];
        if (!workspaceFolder) return;

        for (let i = 0; i < codeBlocks.length; i++) {
            const block = codeBlocks[i];
            const extension = this.getExtensionForLanguage(block.language);
            const filename = `generated_${i + 1}.${extension}`;
            
            try {
                const filePath = path.join(workspaceFolder.uri.fsPath, filename);
                fs.writeFileSync(filePath, block.content);
                
                webviewView.webview.postMessage({ 
                    type: 'response', 
                    text: `✅ **Created**: \`${filename}\` (${block.language})` 
                });
                
                if (i === 0) {
                    const document = await vscode.workspace.openTextDocument(filePath);
                    await vscode.window.showTextDocument(document);
                }
            } catch (error) {
                webviewView.webview.postMessage({ 
                    type: 'response', 
                    text: `❌ **Error creating** \`${filename}\`: ${error}` 
                });
            }
        }
    }

    private getExtensionForLanguage(language: string): string {
        const extensions: {[key: string]: string} = {
            'javascript': 'js',
            'typescript': 'ts',
            'python': 'py',
            'java': 'java',
            'cpp': 'cpp',
            'c': 'c',
            'html': 'html',
            'css': 'css',
            'json': 'json',
            'xml': 'xml',
            'yaml': 'yml',
            'sh': 'sh',
            'bash': 'sh',
            'powershell': 'ps1'
        };
        
        return extensions[language.toLowerCase()] || 'txt';
    }

    private extractFilesFromResponse(response: string): Array<{path: string, content: string}> {
        const files: Array<{path: string, content: string}> = [];
        const lines = response.split('\n');
        
        let currentFile: string | null = null;
        let currentContent: string[] = [];
        let inCodeBlock = false;
        
        for (let i = 0; i < lines.length; i++) {
            const line = lines[i].trim();
            
            // Check for FILE: declaration
            if (line.startsWith('FILE:')) {
                // Save previous file if exists
                if (currentFile && currentContent.length > 0) {
                    files.push({
                        path: currentFile,
                        content: currentContent.join('\n')
                    });
                }
                
                currentFile = line.substring(5).trim();
                currentContent = [];
                inCodeBlock = false;
            }
            // Check for code block start
            else if (line.startsWith('```') && currentFile) {
                if (inCodeBlock) {
                    // End of code block
                    inCodeBlock = false;
                } else {
                    // Start of code block
                    inCodeBlock = true;
                }
            }
            // Collect content inside code blocks
            else if (inCodeBlock && currentFile) {
                currentContent.push(lines[i]);
            }
        }
        
        // Save last file
        if (currentFile && currentContent.length > 0) {
            files.push({
                path: currentFile,
                content: currentContent.join('\n')
            });
        }
        
        return files;
    }

    private extractCommandsFromResponse(response: string): {compile?: string, run?: string, test?: string} {
        const commands: {compile?: string, run?: string, test?: string} = {};
        const lines = response.split('\n');
        
        for (const line of lines) {
            const trimmed = line.trim();
            if (trimmed.startsWith('COMPILE:')) {
                commands.compile = trimmed.substring(8).trim();
            } else if (trimmed.startsWith('RUN:')) {
                commands.run = trimmed.substring(4).trim();
            } else if (trimmed.startsWith('TEST:')) {
                commands.test = trimmed.substring(5).trim();
            }
        }
        
        return commands;
    }

    private async executeCommand(type: string, command: string, cwd: string, webviewView: vscode.WebviewView) {
        try {
            webviewView.webview.postMessage({ 
                type: 'response', 
                text: `🔧 ${type.toUpperCase()}: ${command}` 
            });

            const { stdout, stderr } = await execAsync(command, { cwd });
            
            if (stdout) {
                webviewView.webview.postMessage({ 
                    type: 'response', 
                    text: `✅ ${type.toUpperCase()} Output:\n\`\`\`\n${stdout}\n\`\`\`` 
                });
            }
            
            if (stderr) {
                webviewView.webview.postMessage({ 
                    type: 'response', 
                    text: `⚠️ ${type.toUpperCase()} Warnings:\n\`\`\`\n${stderr}\n\`\`\`` 
                });
                
                // If there are errors, try to debug
                if (type === 'compile' && stderr.includes('error')) {
                    await this.attemptDebug(stderr, cwd, webviewView);
                }
            }
            
        } catch (error: any) {
            webviewView.webview.postMessage({ 
                type: 'response', 
                text: `❌ ${type.toUpperCase()} Error: ${error.message}` 
            });
            
            // Try to debug compilation errors
            if (type === 'compile') {
                await this.attemptDebug(error.message, cwd, webviewView);
            }
        }
    }

    private async attemptDebug(errorMessage: string, cwd: string, webviewView: vscode.WebviewView) {
        try {
            webviewView.webview.postMessage({ 
                type: 'response', 
                text: '🔍 Analyzing errors and attempting to fix...' 
            });

            const detectedModel = await this._detectLocalModel();
            const response = await fetch('http://localhost:11434/api/generate', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    model: detectedModel,
                    prompt: `You are a debugging expert. Analyze this error and provide a fix:

Error: ${errorMessage}

Provide a specific solution to fix this error. If it's a code issue, provide the corrected code with clear instructions on which file to modify and what changes to make.`,
                    stream: false,
                    options: {
                        temperature: 0.3,
                        num_predict: 800
                    }
                })
            });

            if (response.ok) {
                const data = await response.json() as any;
                const debugSuggestion = data.response || 'No debug suggestion received';
                
                webviewView.webview.postMessage({ 
                    type: 'response', 
                    text: `🛠️ Debug Suggestion:\n${debugSuggestion}` 
                });
            }
        } catch (error) {
            webviewView.webview.postMessage({ 
                type: 'response', 
                text: `❌ Debug analysis failed: ${error}` 
            });
        }
    }

    /** Resolves #file:<path>, #problems, #selection, #codebase and @workspace/@terminal/@git/@vscode mentions. */
    private _resolveMentionContext(text: string): string {
        const blocks: string[] = [];
        const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;

        // #file:<relPath>  or  @<relPath> (when the @token is an existing workspace file)
        const fileMatches = Array.from(text.matchAll(/(?:#file:|(?:^|\s)@)([^\s]+)/g));
        if (root && fileMatches.length) {
            for (const m of fileMatches.slice(0, 4)) {
                const rel = m[1];
                const abs = path.resolve(root, rel);
                if (abs.startsWith(path.resolve(root)) && fs.existsSync(abs) && fs.statSync(abs).isFile()) {
                    const content = fs.readFileSync(abs, 'utf8').slice(0, 5000);
                    blocks.push(`Referenced file #file:${rel}:\n\`\`\`\n${content}\n\`\`\``);
                }
            }
        }

        // #problems -> active VS Code diagnostics (errors & warnings)
        if (/#problems\b/i.test(text)) {
            const allDiags = vscode.languages.getDiagnostics();
            const lines: string[] = [];
            for (const [uri, diags] of allDiags) {
                const rel = vscode.workspace.asRelativePath(uri, false);
                for (const d of diags) {
                    if (d.severity <= vscode.DiagnosticSeverity.Warning) {
                        const sev = d.severity === vscode.DiagnosticSeverity.Error ? 'ERROR' : 'WARN';
                        lines.push(`${rel}:${d.range.start.line + 1} [${sev}] ${d.message}`);
                        if (lines.length >= 30) break;
                    }
                }
                if (lines.length >= 30) break;
            }
            blocks.push(
                lines.length
                    ? `Workspace Problems (#problems):\n${lines.join('\n')}`
                    : 'Workspace Problems (#problems): No errors or warnings found.'
            );
        }

        // @participants
        if (/@workspace\b/i.test(text) || /#codebase\b/i.test(text)) {
            blocks.push('Participant @workspace: Inspect the workspace with list_files / search_files / read_file to answer accurately.');
        }
        if (/@terminal\b/i.test(text)) {
            blocks.push('Participant @terminal: Focus on terminal commands using run_command (PowerShell on Windows) and explain command output.');
        }
        if (/@git\b/i.test(text)) {
            blocks.push('Participant @git: Use run_command with git (e.g. git status, git diff, git log -n 5) to inspect repository state.');
        }
        if (/@vscode\b/i.test(text)) {
            blocks.push('Participant @vscode: Help with VS Code settings, keybindings, tasks, extensions, and editor workflows.');
        }

        return blocks.join('\n\n');
    }

    public async runPromptFromEditor(prompt: string): Promise<void> {
        await vscode.commands.executeCommand('workbench.view.extension.astrelium-sidebar');
        setTimeout(() => {
            if (!this._view) return;
            this._view.webview.postMessage({ type: 'editorContext', context: this._editorInfo() });
            this._view.webview.postMessage({ type: 'runPrompt', text: prompt });
        }, 200);
    }

    /** Snapshot of the active editor: file name, language, and selection (if any). */
    private _editorInfo(): {
        fileName: string;
        relPath: string;
        language: string;
        selection?: { startLine: number; endLine: number };
    } | null {
        if (!readSettings().includeEditorContext) return null;
        const editor = vscode.window.activeTextEditor;
        if (!editor || editor.document.uri.scheme !== 'file') return null;
        const doc = editor.document;
        const relPath = vscode.workspace.asRelativePath(doc.uri, false);
        const info: {
            fileName: string;
            relPath: string;
            language: string;
            selection?: { startLine: number; endLine: number };
        } = {
            fileName: relPath.split(/[\\/]/).pop() || relPath,
            relPath,
            language: doc.languageId
        };
        if (!editor.selection.isEmpty) {
            info.selection = {
                startLine: editor.selection.start.line + 1,
                endLine: editor.selection.end.line + 1
            };
        }
        return info;
    }

    /**
     * Builds the context block sent with each message, the way Copilot Chat attaches
     * the active file / selection: selected code if any, otherwise the start of the file.
     */
    private _editorContextBlock(): string {
        const editor = vscode.window.activeTextEditor;
        const info = this._editorInfo();
        if (!editor || !info) return '';
        const doc = editor.document;
        const lines = [`Active editor: ${info.relPath} (${info.language})`];
        if (!editor.selection.isEmpty) {
            const selText = doc.getText(editor.selection).slice(0, 4000);
            lines.push(
                `Selected code (lines ${info.selection!.startLine}-${info.selection!.endLine}):`,
                '```' + info.language,
                selText,
                '```'
            );
        } else {
            const fileText = doc.getText().slice(0, 3000);
            if (fileText.trim()) {
                lines.push('File content (start):', '```' + info.language, fileText, '```');
            }
        }
        return lines.join('\n');
    }

    private async _insertCodeAtCursor(code: string, lang: string): Promise<void> {
        const editor = vscode.window.activeTextEditor;
        if (!editor) {
            const doc = await vscode.workspace.openTextDocument({ content: code, language: lang || 'plaintext' });
            await vscode.window.showTextDocument(doc);
            return;
        }
        await editor.edit((eb) => {
            if (editor.selection.isEmpty) {
                eb.insert(editor.selection.active, code);
            } else {
                eb.replace(editor.selection, code);
            }
        });
    }

    private _getHtmlForWebview(): string {
        const workspaceName = vscode.workspace.workspaceFolders?.[0]?.name || 'Local Workspace';
        const safeWorkspace = workspaceName
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;');
        return `<!DOCTYPE html>
            <html lang="en">
            <head>
                <meta charset="UTF-8">
                <meta name="viewport" content="width=device-width, initial-scale=1.0">
                <title>Astrelium Agent</title>
                <style>
                    :root {
                        --bg: var(--vscode-sideBar-background, var(--vscode-editor-background, #0d0f13));
                        --surface: var(--vscode-editor-background, #13161c);
                        --accent: var(--vscode-textLink-foreground, var(--vscode-focusBorder, #7aa2ff));
                        --surface-2: var(--vscode-list-hoverBackground, var(--vscode-toolbar-hoverBackground, #181c24));
                        --user-bg: var(--vscode-input-background, #20252f);
                        --user-border: var(--vscode-input-border, var(--vscode-panel-border, #323947));
                        --border: var(--vscode-panel-border, var(--vscode-widget-border, #252a34));
                        --border-subtle: var(--vscode-sideBarSectionHeader-border, var(--vscode-panel-border, #1c2028));
                        --fg: var(--vscode-foreground, #eef1f6);
                        --fg-soft: var(--vscode-editor-foreground, var(--vscode-foreground, #cfd5e0));
                        --fg-muted: var(--vscode-descriptionForeground, #8b93a5);
                        --fg-dim: var(--vscode-disabledForeground, var(--vscode-descriptionForeground, #6c7486));
                        --white: var(--vscode-button-background, #ffffff);
                        --btn-fg: var(--vscode-button-foreground, #0d0f13);
                        --code-bg: var(--vscode-textCodeBlock-background, #1b2029);
                        --code-head: var(--vscode-editorWidget-background, #101319);
                        --scroll-thumb: var(--vscode-scrollbarSlider-background, #272c36);
                    }
                    * { box-sizing: border-box; }
                    html, body { height: 100%; margin: 0; padding: 0; }
                    body {
                        font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Inter, Roboto, sans-serif;
                        font-size: 13px;
                        color: var(--fg);
                        background: var(--bg);
                        line-height: 1.5;
                        display: flex;
                        flex-direction: column;
                        overflow: hidden;
                    }

                    /* Top Tab Bar */
                    .tab-bar {
                        display: flex;
                        align-items: center;
                        justify-content: space-between;
                        height: 36px;
                        padding: 0 8px 0 6px;
                        background: var(--bg);
                        border-bottom: 1px solid var(--border-subtle);
                        flex-shrink: 0;
                        gap: 6px;
                    }
                    .tabs {
                        display: flex;
                        align-items: center;
                        gap: 4px;
                        min-width: 0;
                        flex: 1;
                        overflow-x: auto;
                        scrollbar-width: none;
                    }
                    .tabs::-webkit-scrollbar { display: none; }
                    .tab {
                        display: inline-flex;
                        align-items: center;
                        gap: 6px;
                        height: 28px;
                        padding: 0 9px;
                        border-radius: 6px;
                        font-size: 12px;
                        color: var(--fg-muted);
                        background: transparent;
                        border: 1px solid transparent;
                        cursor: pointer;
                        white-space: nowrap;
                        max-width: 170px;
                    }
                    .tab.active {
                        color: var(--fg);
                        background: var(--surface);
                        border-color: var(--border);
                        font-weight: 500;
                    }
                    .tab-label { overflow: hidden; text-overflow: ellipsis; }
                    .tab-close {
                        font-size: 12px;
                        color: var(--fg-muted);
                        line-height: 1;
                        opacity: 0.75;
                        padding: 0 2px;
                    }
                    .tab-close:hover { color: var(--fg); opacity: 1; }
                    .tab-actions {
                        display: flex;
                        align-items: center;
                        gap: 2px;
                        flex-shrink: 0;
                    }
                    .icon-btn {
                        width: 26px;
                        height: 26px;
                        padding: 0;
                        border: none;
                        border-radius: 6px;
                        background: transparent;
                        color: var(--fg-muted);
                        cursor: pointer;
                        display: inline-flex;
                        align-items: center;
                        justify-content: center;
                        transition: background 0.15s ease, color 0.15s ease;
                    }
                    .icon-btn:hover { background: var(--surface-2); color: var(--fg); }

                    /* Sub-header Bar */
                    .sub-bar {
                        display: flex;
                        align-items: center;
                        justify-content: space-between;
                        padding: 6px 10px;
                        border-bottom: 1px solid var(--border-subtle);
                        background: var(--bg);
                        flex-shrink: 0;
                        gap: 6px;
                    }
                    .context-pill {
                        display: inline-flex;
                        align-items: center;
                        gap: 6px;
                        padding: 3px 9px;
                        border-radius: 6px;
                        border: 1px solid var(--border);
                        background: var(--surface);
                        color: var(--fg-muted);
                        font-size: 11px;
                        min-width: 0;
                        white-space: nowrap;
                        overflow: hidden;
                        text-overflow: ellipsis;
                        cursor: pointer;
                    }
                    .context-pill:hover { border-color: var(--accent); color: var(--fg); }
                    .context-pill strong { color: var(--fg-soft); font-weight: 500; }
                    .context-dot {
                        width: 6px;
                        height: 6px;
                        border-radius: 50%;
                        background: #22c55e;
                        flex-shrink: 0;
                    }
                    .context-pill.busy .context-dot {
                        background: #f59e0b;
                        animation: pulseDot 1.1s ease-in-out infinite;
                    }
                    @keyframes pulseDot {
                        0%, 100% { opacity: 0.35; }
                        50% { opacity: 1; }
                    }
                    .sub-right {
                        display: flex;
                        align-items: center;
                        gap: 6px;
                        flex-shrink: 0;
                    }
                    .pill-btn {
                        padding: 3px 8px;
                        border-radius: 6px;
                        border: 1px solid var(--border);
                        background: var(--surface);
                        color: var(--fg-muted);
                        font-family: inherit;
                        font-size: 11px;
                        cursor: pointer;
                        white-space: nowrap;
                        transition: border-color 0.15s ease, color 0.15s ease;
                    }
                    .pill-btn:hover { border-color: var(--accent); color: var(--fg); }

                    /* Chat Stream */
                    .chat-container {
                        flex: 1;
                        min-height: 0;
                        overflow-y: auto;
                        padding: 14px 12px 10px;
                        display: flex;
                        flex-direction: column;
                        gap: 14px;
                        scroll-behavior: smooth;
                    }
                    .chat-container::-webkit-scrollbar { width: 5px; }
                    .chat-container::-webkit-scrollbar-track { background: transparent; }
                    .chat-container::-webkit-scrollbar-thumb { background: var(--scroll-thumb); border-radius: 3px; }

                    /* Messages */
                    @keyframes fadeIn {
                        from { opacity: 0; transform: translateY(3px); }
                        to { opacity: 1; transform: translateY(0); }
                    }
                    .msg-user {
                        align-self: flex-end;
                        max-width: 86%;
                        background: var(--user-bg);
                        border: 1px solid var(--user-border);
                        border-radius: 8px;
                        padding: 8px 12px;
                        color: var(--fg);
                        font-size: 13px;
                        line-height: 1.45;
                        white-space: pre-wrap;
                        word-wrap: break-word;
                    }
                    .msg-ai {
                        position: relative;
                        width: 100%;
                        color: #e4e4e7;
                        font-size: 13px;
                        line-height: 1.6;
                    }
                    .ai-meta {
                        font-size: 12px;
                        color: var(--fg-muted);
                        margin-bottom: 8px;
                    }
                    .file-link {
                        color: var(--vscode-textLink-foreground, #3794ff);
                        text-decoration: none;
                        cursor: pointer;
                    }
                    .file-link:hover { text-decoration: underline; }
                    .ai-head {
                        display: flex;
                        align-items: center;
                        justify-content: space-between;
                        margin-bottom: 6px;
                    }
                    .ai-brand {
                        display: inline-flex;
                        align-items: center;
                        gap: 7px;
                        font-size: 13px;
                        font-weight: 600;
                        color: var(--fg);
                    }
                    .ai-body { white-space: pre-wrap; }
                    .ai-body strong { color: #ffffff; font-weight: 600; }
                    .ai-body ul { margin: 6px 0; padding-left: 18px; }
                    .ai-body li { margin: 3px 0; }
                    .msg-copy {
                        background: transparent;
                        border: none;
                        color: var(--fg-muted);
                        font-size: 11px;
                        cursor: pointer;
                        opacity: 0;
                        padding: 2px 6px;
                        border-radius: 4px;
                        transition: opacity 0.15s ease;
                    }
                    .msg-ai:hover .msg-copy { opacity: 1; }
                    .msg-copy:hover { background: var(--surface-2); color: var(--fg); }

                    /* Inline permission card */
                    .perm-card {
                        border: 1px solid var(--border);
                        background: var(--surface-1);
                        border-radius: 10px;
                        padding: 10px 12px;
                        display: flex;
                        flex-direction: column;
                        gap: 6px;
                    }
                    .perm-title { font-weight: 600; font-size: 12.5px; color: var(--fg); }
                    .perm-label { font-size: 12px; color: var(--fg-muted); }
                    .perm-detail {
                        margin: 0;
                        padding: 8px;
                        max-height: 160px;
                        overflow: auto;
                        font-size: 11.5px;
                        background: var(--surface-2);
                        border-radius: 6px;
                        white-space: pre-wrap;
                        word-break: break-word;
                    }
                    .perm-actions { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 2px; }
                    .perm-btn {
                        padding: 5px 10px;
                        border-radius: 6px;
                        border: 1px solid var(--border);
                        background: var(--surface-2);
                        color: var(--fg);
                        font-size: 12px;
                        cursor: pointer;
                    }
                    .perm-btn:hover { background: var(--surface-3, var(--surface-2)); }
                    .perm-allow { background: var(--accent); color: #fff; border-color: transparent; }
                    .perm-deny { color: var(--fg-muted); }

                    .composer.drag-over {
                        border-color: var(--accent) !important;
                        box-shadow: 0 0 0 2px rgba(59, 130, 246, 0.25);
                    }
                    .chip-thumb {
                        width: 18px;
                        height: 18px;
                        object-fit: cover;
                        border-radius: 3px;
                        margin-right: 4px;
                    }
                    .msg-images {
                        display: flex;
                        flex-wrap: wrap;
                        gap: 6px;
                        margin-bottom: 6px;
                    }
                    .msg-img {
                        max-width: 180px;
                        max-height: 140px;
                        border-radius: 6px;
                        border: 1px solid var(--border);
                        object-fit: cover;
                    }

                    /* Tool Activity Cards (matches Kiro/Astrelium dark card style) */
                    .tool-card {
                        display: flex;
                        align-items: center;
                        justify-content: space-between;
                        padding: 8px 11px;
                        border-radius: 8px;
                        border: 1px solid var(--border);
                        background: var(--surface);
                        gap: 8px;
                        font-size: 12px;
                    }
                    .tool-left {
                        display: flex;
                        align-items: center;
                        gap: 8px;
                        color: var(--fg-soft);
                        min-width: 0;
                        overflow: hidden;
                    }
                    .tool-check {
                        width: 16px;
                        height: 16px;
                        border-radius: 50%;
                        border: 1px solid var(--border);
                        color: var(--fg-muted);
                        display: inline-flex;
                        align-items: center;
                        justify-content: center;
                        font-size: 10px;
                        flex-shrink: 0;
                    }
                    .tool-chip {
                        display: inline-flex;
                        align-items: center;
                        gap: 5px;
                        padding: 2px 8px;
                        border-radius: 5px;
                        background: var(--code-bg);
                        border: 1px solid var(--border);
                        font-family: ui-monospace, SFMono-Regular, Consolas, monospace;
                        font-size: 11.5px;
                        color: var(--fg);
                        white-space: nowrap;
                        overflow: hidden;
                        text-overflow: ellipsis;
                        max-width: 180px;
                    }
                    .tool-chip.clickable { cursor: pointer; }
                    .tool-chip.clickable:hover { border-color: var(--accent); }
                    .tool-detail {
                        color: var(--fg-dim);
                        font-size: 11px;
                        white-space: nowrap;
                    }
                    .tool-actions {
                        display: inline-flex;
                        align-items: center;
                        gap: 4px;
                        flex-shrink: 0;
                    }
                    .tool-card.reverted { opacity: 0.6; }

                    /* Thinking Row */
                    .thinking-row {
                        display: flex;
                        align-items: center;
                        gap: 8px;
                        padding: 8px 10px;
                        border-radius: 8px;
                        border: 1px dashed var(--border);
                        color: var(--fg-muted);
                        font-size: 12px;
                    }
                    .thinking-spinner {
                        width: 12px;
                        height: 12px;
                        border: 1.5px solid var(--border);
                        border-top-color: var(--white);
                        border-radius: 50%;
                        animation: spin 0.75s linear infinite;
                    }
                    @keyframes spin { to { transform: rotate(360deg); } }

                    /* Code Blocks */
                    .code-block {
                        margin: 8px 0;
                        border: 1px solid var(--border);
                        border-radius: 8px;
                        overflow: hidden;
                        background: var(--surface);
                    }
                    .code-block-header {
                        display: flex;
                        align-items: center;
                        justify-content: space-between;
                        padding: 4px 10px;
                        border-bottom: 1px solid var(--border-subtle);
                        font-size: 11px;
                        color: var(--fg-muted);
                        background: var(--code-head);
                    }
                    .code-copy-btn {
                        background: transparent;
                        border: none;
                        color: var(--fg-muted);
                        font-size: 11px;
                        cursor: pointer;
                        padding: 2px 6px;
                        border-radius: 4px;
                    }
                    .code-copy-btn:hover { background: var(--surface-2); color: var(--fg); }
                    .code-block-actions { display: inline-flex; align-items: center; gap: 2px; }
                    pre {
                        margin: 0;
                        padding: 10px 12px;
                        overflow-x: auto;
                        font-family: ui-monospace, SFMono-Regular, Consolas, monospace;
                        font-size: 12px;
                        line-height: 1.45;
                        color: var(--fg);
                    }
                    code {
                        background: rgba(255, 255, 255, 0.08);
                        border: none;
                        color: #e4e4e7;
                        border-radius: 4px;
                        padding: 1px 5px;
                        font-family: ui-monospace, SFMono-Regular, Consolas, monospace;
                        font-size: 12px;
                    }
                    pre code { background: transparent; border: none; color: #e4e4e7; padding: 0; }
                    .tok-kw { color: #c084fc; }
                    .tok-str { color: #86efac; }
                    .tok-num { color: #fbbf24; }
                    .tok-com { color: #6b7280; font-style: italic; }
                    .md-h { display: block; font-weight: 600; color: #fafafa; margin: 8px 0 3px; font-size: 13px; }
                    /* Bottom Dock */
                    .dock {
                        padding: 6px 8px 8px;
                        background: var(--bg);
                        flex-shrink: 0;
                    }
                    .file-preview {
                        display: none;
                        flex-wrap: wrap;
                        gap: 6px;
                        margin-bottom: 6px;
                    }
                    .file-preview.show { display: flex; }
                    .file-item {
                        display: inline-flex;
                        align-items: center;
                        gap: 6px;
                        padding: 3px 8px;
                        border-radius: 6px;
                        border: 1px solid var(--border);
                        background: var(--surface);
                        font-size: 11px;
                        color: var(--fg-soft);
                    }
                    .file-remove {
                        background: none;
                        border: none;
                        color: var(--fg-muted);
                        cursor: pointer;
                        padding: 0;
                        font-size: 12px;
                    }
                    .composer {
                        background: var(--surface);
                        border: 1px solid var(--border);
                        border-radius: 10px;
                        padding: 10px 10px 8px;
                        display: flex;
                        flex-direction: column;
                        gap: 8px;
                    }
                    .composer:focus-within { border-color: var(--vscode-focusBorder, var(--accent)); }
                    .composer-top {
                        display: flex;
                        align-items: flex-start;
                        gap: 8px;
                    }
                    .composer textarea {
                        flex: 1;
                        min-height: 28px;
                        max-height: 120px;
                        resize: none;
                        border: none;
                        outline: none;
                        background: transparent;
                        color: var(--fg);
                        font-family: inherit;
                        font-size: 13px;
                        line-height: 1.45;
                        padding: 2px 0 0;
                    }
                    .composer textarea::placeholder { color: var(--fg-dim); }
                    .send-btn {
                        width: 28px;
                        height: 28px;
                        border: none;
                        border-radius: 6px;
                        background: var(--white);
                        color: var(--btn-fg);
                        cursor: pointer;
                        display: inline-flex;
                        align-items: center;
                        justify-content: center;
                        flex-shrink: 0;
                        transition: opacity 0.15s ease;
                    }
                    .send-btn:hover { opacity: 0.9; }
                    .composer-bottom {
                        display: flex;
                        align-items: center;
                        justify-content: space-between;
                        gap: 8px;
                    }
                    .composer-tools {
                        display: flex;
                        align-items: center;
                        gap: 4px;
                    }
                    .composer-right {
                        display: flex;
                        align-items: center;
                        gap: 8px;
                    }
                    .version-pill {
                        padding: 3px 9px;
                        border-radius: 6px;
                        border: 1px solid var(--border);
                        background: var(--surface-2);
                        color: var(--fg-soft);
                        font-size: 11px;
                        font-weight: 500;
                        user-select: none;
                    }
                    .file-input { display: none; }

                    /* History Modal */
                    .history-panel {
                        position: fixed;
                        inset: 0;
                        background: rgba(0, 0, 0, 0.65);
                        z-index: 1000;
                        display: none;
                        align-items: center;
                        justify-content: center;
                        padding: 12px;
                    }
                    .history-panel.show { display: flex; }
                    .history-content {
                        width: 100%;
                        max-height: 80vh;
                        background: var(--surface);
                        border: 1px solid var(--border);
                        border-radius: 10px;
                        display: flex;
                        flex-direction: column;
                        overflow: hidden;
                    }
                    .history-header {
                        display: flex;
                        align-items: center;
                        justify-content: space-between;
                        padding: 10px 12px;
                        border-bottom: 1px solid var(--border-subtle);
                    }
                    .history-header h3 { margin: 0; font-size: 13px; font-weight: 600; }
                    .history-list {
                        padding: 10px 12px;
                        overflow-y: auto;
                        display: flex;
                        flex-direction: column;
                        gap: 8px;
                    }
                    .history-item {
                        padding: 8px 10px;
                        border-radius: 6px;
                        border: 1px solid var(--border-subtle);
                        background: var(--surface-2);
                        font-size: 12px;
                    }
                    .history-item-role {
                        font-size: 10.5px;
                        font-weight: 600;
                        color: var(--fg-muted);
                        margin-bottom: 3px;
                    }
                    .text-btn {
                        background: transparent;
                        border: 1px solid var(--border);
                        color: var(--fg-muted);
                        border-radius: 6px;
                        padding: 3px 8px;
                        font-size: 11px;
                        cursor: pointer;
                    }
                    .text-btn:hover { background: var(--surface-2); color: var(--fg); }
                    .mode-pill {
                        background: var(--surface-2);
                        border: 1px solid var(--border);
                        color: var(--fg-soft);
                        font-size: 11px;
                        padding: 2px 8px;
                        border-radius: 999px;
                        cursor: pointer;
                        white-space: nowrap;
                        overflow: hidden;
                        text-overflow: ellipsis;
                        max-width: 130px;
                        line-height: 1.4;
                    }
                    .mode-pill:hover { color: var(--fg); border-color: var(--accent); }
                    .slash-menu {
                        display: none;
                        flex-direction: column;
                        background: var(--surface);
                        border: 1px solid var(--border);
                        border-radius: 8px;
                        margin-bottom: 6px;
                        overflow: hidden;
                    }
                    .slash-menu.show { display: flex; }
                    .slash-menu { max-height: 260px; overflow-y: auto; }
                    .slash-item {
                        display: flex;
                        justify-content: space-between;
                        align-items: center;
                        padding: 6px 10px;
                        font-size: 12px;
                        cursor: pointer;
                        color: var(--fg);
                    }
                    .slash-item:hover,
                    .slash-item.active { background: var(--surface-2); }
                    .slash-item.active { box-shadow: inset 2px 0 0 var(--accent); }
                    .slash-desc { color: var(--fg-muted); font-size: 11px; }
                    .attach-menu {
                        display: none;
                        flex-direction: column;
                        background: var(--surface);
                        border: 1px solid var(--border);
                        border-radius: 8px;
                        margin-bottom: 6px;
                        max-height: 300px;
                        overflow-y: auto;
                    }
                    .attach-menu.show { display: flex; }
                    .attach-search-row { padding: 8px 10px; border-bottom: 1px solid var(--border); }
                    .attach-search {
                        width: 100%;
                        background: transparent;
                        border: none;
                        outline: none;
                        color: var(--fg);
                        font-size: 12px;
                        font-family: inherit;
                    }
                    .attach-search::placeholder { color: var(--fg-muted); }
                    .attach-list { padding: 4px 0; }
                    .attach-item {
                        display: flex;
                        align-items: center;
                        gap: 8px;
                        padding: 6px 10px;
                        font-size: 12px;
                        cursor: pointer;
                        color: var(--fg);
                    }
                    .attach-item:hover { background: var(--surface-2); }
                    .attach-item strong { font-weight: 500; }
                    .attach-ico { display: inline-flex; width: 16px; justify-content: center; flex-shrink: 0; }
                    .attach-desc { color: var(--fg-muted); font-size: 11px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
                    .attach-sep { height: 1px; background: var(--border); margin: 4px 0; }
                    .attach-chev { margin-left: auto; color: var(--fg-muted); font-size: 13px; }
                    .mcp-head { display: flex; align-items: center; gap: 6px; padding: 6px 10px; border-bottom: 1px solid var(--border); }
                    .mcp-back { background: none; border: none; color: var(--fg-muted); cursor: pointer; padding: 2px 4px; font-size: 13px; line-height: 1; }
                    .mcp-back:hover { color: var(--fg); }
                    .mcp-manage { background: none; border: none; color: var(--fg-muted); cursor: pointer; font-size: 11px; white-space: nowrap; padding: 2px 4px; }
                    .mcp-manage:hover { color: var(--fg); }
                    .mcp-row { display: flex; align-items: center; gap: 8px; padding: 7px 10px; font-size: 12px; color: var(--fg); }
                    .mcp-row:hover { background: var(--surface-2); }
                    .mcp-name { font-weight: 500; }
                    .mcp-status { font-size: 11px; color: var(--fg-muted); }
                    .mcp-status.err { color: #ef4444; }
                    .mcp-right { margin-left: auto; display: flex; align-items: center; gap: 6px; }
                    .mcp-retry { background: none; border: none; color: #60a5fa; cursor: pointer; font-size: 12px; padding: 2px 4px; }
                    .mcp-retry:hover { text-decoration: underline; }
                    .mcp-switch { position: relative; width: 30px; height: 17px; background: #3f3f46; border-radius: 999px; border: none; cursor: pointer; padding: 0; transition: background 0.15s; flex-shrink: 0; }
                    .mcp-switch.on { background: #3b82f6; }
                    .mcp-switch::after { content: ''; position: absolute; top: 2px; left: 2px; width: 13px; height: 13px; border-radius: 50%; background: #ffffff; transition: transform 0.15s; }
                    .mcp-switch.on::after { transform: translateX(13px); }
                    .mcp-empty { padding: 14px 10px; text-align: center; color: var(--fg-muted); font-size: 11px; }
                    #mcpServerForm input, #mcpServerForm select {
                        background: var(--surface);
                        color: var(--fg);
                        border: 1px solid var(--border);
                        border-radius: 6px;
                        padding: 6px 8px;
                        font-size: 12px;
                        font-family: inherit;
                        outline: none;
                    }
                    #mcpServerForm input:focus, #mcpServerForm select:focus { border-color: var(--accent); }
                    .model-menu {
                        display: none;
                        flex-direction: column;
                        background: var(--surface);
                        border: 1px solid var(--border);
                        border-radius: 8px;
                        margin-bottom: 6px;
                        max-height: 240px;
                        overflow-y: auto;
                    }
                    .model-menu.show { display: flex; }
                    .model-group-head {
                        display: flex;
                        justify-content: space-between;
                        align-items: center;
                        padding: 5px 10px 3px;
                        font-size: 10px;
                        text-transform: uppercase;
                        letter-spacing: 0.04em;
                        color: var(--fg-muted);
                        border-top: 1px solid var(--border);
                    }
                    .model-group-head:first-child { border-top: none; }
                    .model-action {
                        background: none;
                        border: none;
                        color: var(--accent);
                        font-size: 10px;
                        cursor: pointer;
                        padding: 0;
                    }
                    .model-option {
                        display: flex;
                        justify-content: space-between;
                        align-items: center;
                        padding: 5px 10px;
                        font-size: 12px;
                        cursor: pointer;
                        color: var(--fg);
                    }
                    .model-option:hover { background: var(--surface-2); }
                    .model-option.selected { color: var(--accent); font-weight: 600; }
                    .settings-body {
                        padding: 10px 12px;
                        display: flex;
                        flex-direction: column;
                        gap: 8px;
                        overflow-y: auto;
                    }
                    .setting-row {
                        display: flex;
                        align-items: center;
                        justify-content: space-between;
                        gap: 10px;
                        font-size: 12px;
                        color: var(--fg-soft);
                    }
                    .setting-row input[type="text"],
                    .setting-row input[type="number"],
                    .setting-row select {
                        background: var(--bg);
                        border: 1px solid var(--border);
                        color: var(--fg);
                        border-radius: 6px;
                        padding: 4px 8px;
                        font-size: 12px;
                        width: 160px;
                        font-family: inherit;
                    }
                    .setting-row input[type="checkbox"] { accent-color: var(--accent); }
                    #customProviderForm input {
                        background: var(--bg);
                        border: 1px solid var(--border);
                        color: var(--fg);
                        border-radius: 6px;
                        padding: 6px 9px;
                        font-size: 12px;
                        width: 100%;
                        font-family: inherit;
                        outline: none;
                    }
                    #customProviderForm input::placeholder { color: var(--fg-muted); }
                    #customProviderForm input:focus { border-color: var(--accent); }
                    .settings-section {
                        font-size: 10px;
                        text-transform: uppercase;
                        letter-spacing: 0.04em;
                        color: var(--fg-muted);
                        margin-top: 6px;
                        border-top: 1px solid var(--border-subtle);
                        padding-top: 8px;
                    }
                    .setting-row .setting-status { color: var(--fg-muted); font-size: 11px; }
                    .settings-footer {
                        display: flex;
                        align-items: center;
                        gap: 8px;
                        padding: 10px 12px;
                        border-top: 1px solid var(--border-subtle);
                    }
                    .settings-footer .spacer { flex: 1; }
                    .settings-primary {
                        background: var(--accent);
                        color: var(--btn-fg);
                        border: none;
                        border-radius: 6px;
                        padding: 5px 14px;
                        font-size: 12px;
                        font-weight: 600;
                        cursor: pointer;
                    }
                </style>
            </head>
            <body>
                <header class="tab-bar">
                    <div class="tabs" id="tabsBar"></div>
                    <div class="tab-actions">
                        <button class="icon-btn" id="newTabBtn" title="New Session" aria-label="New Session">
                            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M12 5v14M5 12h14"/></svg>
                        </button>
                        <button class="icon-btn" id="historyBtn" title="Chat History" aria-label="Chat History">
                            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><polyline points="12 7 12 12 15 14"/></svg>
                        </button>
                        <button class="icon-btn" id="settingsBtn" title="Settings" aria-label="Settings">
                            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c.26.6.85 1 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>
                        </button>
                    </div>
                </header>

                <div class="sub-bar">
                    <div class="context-pill" id="reposPill" title="Open GitHub Repositories">
                        <span>Active on <strong>${safeWorkspace}</strong></span>
                    </div>
                </div>

                <main class="chat-container" id="chatContainer"></main>

                <div class="dock">
                    <div class="model-menu" id="modelMenu"></div>
                    <div class="model-menu" id="effortMenu"></div>
                    <div class="slash-menu" id="slashMenu"></div>
                    <div class="attach-menu" id="attachMenu">
                        <div id="attachMainView">
                            <div class="attach-search-row"><input type="text" id="attachSearch" class="attach-search" placeholder="Search actions..." autocomplete="off" /></div>
                            <div class="attach-list">
                                <div class="attach-item" data-attach="plan"><span class="attach-ico"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#f59e0b" stroke-width="1.8" stroke-linecap="round"><line x1="10" y1="6" x2="21" y2="6"/><line x1="10" y1="12" x2="21" y2="12"/><line x1="10" y1="18" x2="21" y2="18"/><circle cx="4" cy="6" r="1.5"/><circle cx="4" cy="12" r="1.5"/><circle cx="4" cy="18" r="1.5"/></svg></span><strong>Plan</strong><span class="attach-desc">Generate an implementation plan</span></div>
                                <div class="attach-item" data-attach="debug"><span class="attach-ico"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#ef4444" stroke-width="1.8" stroke-linecap="round"><circle cx="12" cy="13" r="6"/><path d="M12 7V4M8 8L6 6M16 8l2-2M3 13h3M18 13h3M6 19l2-2M18 19l-2-2"/></svg></span><strong>Debug</strong><span class="attach-desc">Pinpoint the root cause of an issue</span></div>
                                <div class="attach-item" data-attach="ask"><span class="attach-ico"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#22c55e" stroke-width="1.8" stroke-linecap="round"><circle cx="12" cy="12" r="9"/><path d="M9.5 9a2.5 2.5 0 0 1 4.9.7c0 1.6-2.4 2-2.4 3.3"/><line x1="12" y1="17" x2="12" y2="17.01"/></svg></span><strong>Ask</strong><span class="attach-desc">Answer questions without making edits</span></div>
                                <div class="attach-sep"></div>
                                <div class="attach-item" data-attach="file"><span class="attach-ico"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M21.44 11.05l-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48"/></svg></span><strong>Attach</strong><span class="attach-desc">Add a file to this prompt</span></div>
                                <div class="attach-item" data-attach="mcp"><span class="attach-ico"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 14l6-6a3 3 0 0 1 4.24 4.24l-6 6a3 3 0 0 1-4.24-4.24z"/><path d="M10 18l6-6a3 3 0 0 1 4.24 4.24l-4 4"/></svg></span><strong>MCP</strong><span class="attach-chev">›</span></div>
                            </div>
                        </div>
                        <div id="attachMcpView" style="display:none;">
                            <div class="mcp-head">
                                <button type="button" class="mcp-back" id="mcpBackBtn" title="Back">←</button>
                                <input type="text" id="mcpSearch" class="attach-search" placeholder="Search MCPs..." autocomplete="off" />
                                <button type="button" class="mcp-manage" id="mcpManageBtn" title="Manage MCP servers in Settings">Manage ↗</button>
                            </div>
                            <div id="mcpMenuList" class="attach-list"></div>
                        </div>
                    </div>
                    <div class="file-preview" id="filePreview"></div>
                    <div class="composer">
                        <div class="composer-top">
                            <textarea id="messageInput" rows="1" placeholder="@ files & agents, / commands, # context..." autocomplete="off"></textarea>
                            <button id="sendButton" class="send-btn" title="Send (Enter)" aria-label="Send">
                                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round"><line x1="12" y1="19" x2="12" y2="5"/><polyline points="5 12 12 5 19 12"/></svg>
                            </button>
                        </div>
                        <div class="composer-bottom">
                            <div class="composer-tools">
                                <button class="mode-pill" id="modeToggle" title="Switch between Agent (tools &amp; edits) and Ask (Q&amp;A only)">Agent</button>
                                <button class="mode-pill" id="modelBtn" title="Choose AI provider &amp; model">Ollama ▾</button>
                                <button class="mode-pill" id="effortBtn" title="Reasoning effort for this model" style="display:none;">Effort ▾</button>
                                <button class="icon-btn" id="attachBtn" title="Attach file to prompt" aria-label="Attach file">
                                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M12 5v14M5 12h14"/></svg>
                                </button>
                            </div>
                        </div>
                    </div>
                    <input type="file" id="fileInput" class="file-input" multiple />
                </div>

                <div class="history-panel" id="historyPanel">
                    <div class="history-content">
                        <div class="history-header">
                            <h3>Chat History</h3>
                            <div style="display:flex;gap:6px;align-items:center;">
                                <button id="clearHistoryBtn" class="text-btn">Clear</button>
                                <button id="closeHistoryBtn" class="icon-btn" aria-label="Close">×</button>
                            </div>
                        </div>
                        <div class="history-list" id="historyList"></div>
                    </div>
                </div>

                <div class="history-panel" id="settingsPanel">
                    <div class="history-content" style="max-width:380px;">
                        <div class="history-header">
                            <h3>Settings</h3>
                            <button id="closeSettingsBtn" class="icon-btn" aria-label="Close">×</button>
                        </div>
                        <div class="settings-body">
                            <label class="setting-row"><span>Default mode</span>
                                <select id="setDefaultMode"><option value="agent">Agent</option><option value="ask">Ask</option></select>
                            </label>
                            <label class="setting-row"><span>Ollama URL</span>
                                <input id="setBaseUrl" type="text" />
                            </label>
                            <label class="setting-row"><span>Preferred local model</span>
                                <input id="setOllamaModel" type="text" placeholder="Auto" />
                            </label>
                            <label class="setting-row"><span>Send editor context</span>
                                <input id="setIncludeCtx" type="checkbox" />
                            </label>
                            <label class="setting-row"><span>Temperature</span>
                                <input id="setTemperature" type="number" min="0" max="2" step="0.1" />
                            </label>
                            <label class="setting-row"><span>Context window</span>
                                <input id="setContextWindow" type="number" min="2048" max="131072" step="1024" />
                            </label>
                            <label class="setting-row"><span>Max tool steps</span>
                                <input id="setMaxSteps" type="number" min="1" max="12" step="1" />
                            </label>
                            <label class="setting-row"><span>Command timeout (seconds)</span>
                                <input id="setCmdTimeout" type="number" min="5" max="300" step="1" />
                            </label>

                            <div class="settings-section">Cloud providers</div>
                            <div class="setting-row">
                                <span>OpenAI <span class="setting-status" id="setOpenAIStatus">Not set up</span></span>
                                <span style="display:flex;gap:6px;">
                                    <button class="text-btn" id="setOpenAIBtn" data-provider="openai">Set up</button>
                                    <button class="text-btn" id="removeOpenAIBtn" data-provider="openai" style="display:none;">Remove</button>
                                </span>
                            </div>
                            <div class="setting-row">
                                <span>Anthropic <span class="setting-status" id="setAnthropicStatus">Not set up</span></span>
                                <span style="display:flex;gap:6px;">
                                    <button class="text-btn" id="setAnthropicBtn" data-provider="anthropic">Set up</button>
                                    <button class="text-btn" id="removeAnthropicBtn" data-provider="anthropic" style="display:none;">Remove</button>
                                </span>
                            </div>

                            <div class="settings-section" style="display:flex;align-items:center;justify-content:space-between;">
                                <span>Custom / 3rd-party providers</span>
                                <button class="text-btn" id="toggleCustomProviderBtn">+ Add provider</button>
                            </div>
                            <div id="customProvidersList"></div>
                            <div id="customProviderForm" style="display:none;flex-direction:column;gap:8px;padding:10px;border:1px solid var(--border);border-radius:8px;background:var(--surface-2);margin-top:6px;">
                                <input id="cpName" type="text" placeholder="Name (e.g. OpenRouter, Groq, DeepSeek, xAI)" />
                                <input id="cpBaseUrl" type="text" placeholder="Base URL (e.g. https://openrouter.ai/api/v1)" />
                                <input id="cpModels" type="text" placeholder="Model IDs, comma-separated (e.g. deepseek-chat, gpt-4o-mini)" />
                                <div style="position:relative;display:flex;align-items:center;">
                                    <input id="cpApiKey" type="password" placeholder="API Key (optional for local servers like LM Studio)" style="flex:1;padding-right:32px;" />
                                    <button type="button" id="toggleCpKeyBtn" title="Show API key" aria-label="Show API key" style="position:absolute;right:6px;background:none;border:none;color:var(--fg-muted);cursor:pointer;padding:3px;display:flex;align-items:center;">
                                        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>
                                    </button>
                                </div>
                                <div style="display:flex;justify-content:flex-end;gap:6px;">
                                    <button class="text-btn" id="cancelCustomProviderBtn">Cancel</button>
                                    <button class="settings-primary" id="saveCustomProviderBtn">Add</button>
                                </div>
                            </div>

                            <div class="settings-section" id="mcpSettingsAnchor" style="display:flex;align-items:center;justify-content:space-between;margin-top:12px;">
                                <span>MCP Servers</span>
                                <button class="text-btn" id="toggleMcpFormBtn">+ Add MCP server</button>
                            </div>
                            <div id="mcpSettingsList"></div>
                            <div id="mcpServerForm" style="display:none;flex-direction:column;gap:8px;padding:10px;border:1px solid var(--border);border-radius:8px;background:var(--surface-2);margin-top:6px;">
                                <input id="mcpName" type="text" placeholder="Server name (e.g. filesystem, github, fetch)" />
                                <select id="mcpTransport">
                                    <option value="stdio">Local command (stdio)</option>
                                    <option value="http">Remote URL (Streamable HTTP)</option>
                                </select>
                                <input id="mcpCommand" type="text" placeholder="Command (e.g. npx)" />
                                <input id="mcpArgs" type="text" placeholder="Arguments, space-separated (e.g. -y @modelcontextprotocol/server-filesystem .)" />
                                <input id="mcpUrl" type="text" placeholder="Server URL (e.g. https://example.com/mcp)" style="display:none;" />
                                <input id="mcpHeaders" type="text" placeholder='Headers JSON, optional (e.g. {"Authorization":"Bearer ..."})' style="display:none;" />
                                <div style="display:flex;justify-content:flex-end;gap:6px;">
                                    <button class="text-btn" id="cancelMcpBtn">Cancel</button>
                                    <button class="settings-primary" id="saveMcpBtn">Add</button>
                                </div>
                            </div>
                        </div>
                        <div class="settings-footer">
                            <button class="text-btn" id="openVsSettingsBtn">Open in VS Code</button>
                            <span class="spacer"></span>
                            <button class="text-btn" id="cancelSettingsBtn">Cancel</button>
                            <button class="settings-primary" id="saveSettingsBtn">Save</button>
                        </div>
                    </div>
                </div>

                <script>
                    const vscode = acquireVsCodeApi();

                    const LOGO_SVG = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" aria-hidden="true">'
                        + '<path d="M12 2.2L21.2 11.4L16.6 16L12 11.4L7.4 16L2.8 11.4L12 2.2Z" fill="currentColor"/>'
                        + '<path d="M12 14.4L15.4 17.8L12 21.2L8.6 17.8L12 14.4Z" fill="currentColor"/>'
                        + '</svg>';

                    const savedWebviewState = (typeof vscode.getState === 'function' ? vscode.getState() : null) || {};
                    let sessions = Array.isArray(savedWebviewState.sessions) && savedWebviewState.sessions.length
                        ? savedWebviewState.sessions
                        : [{ id: 1, title: 'Chat', messages: [] }];
                    let activeSessionId = typeof savedWebviewState.activeSessionId === 'number'
                        ? savedWebviewState.activeSessionId
                        : sessions[0].id;
                    let nextSessionId = Math.max.apply(null, sessions.map(function(s) { return s.id || 1; })) + 1;
                    function persistWebviewState() {
                        if (typeof vscode.setState === 'function') {
                            vscode.setState({ sessions: sessions, activeSessionId: activeSessionId });
                        }
                    }
                    let attachedFiles = [];
                    let attachedImages = [];
                    let editorCtx = null;
                    let editorCtxDismissed = false;
                    let chatMode = 'agent';
                    let modeInitialized = false;
                    let selectedProvider = 'ollama';
                    let selectedModel = '';
                    let editingCpId = '';
                    let mcpServersState = [];
                    let editingMcpId = '';
                    const MCP_ICO = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 14l6-6a3 3 0 0 1 4.24 4.24l-6 6a3 3 0 0 1-4.24-4.24z"/><path d="M10 18l6-6a3 3 0 0 1 4.24 4.24l-4 4"/></svg>';

                    function renderMcpMenu() {
                        const list = document.getElementById('mcpMenuList');
                        const searchEl = document.getElementById('mcpSearch');
                        if (!list) return;
                        const q = (searchEl && searchEl.value ? searchEl.value : '').trim().toLowerCase();
                        const items = mcpServersState.filter(function(s) {
                            return !q || (s.config.name || '').toLowerCase().indexOf(q) !== -1;
                        });
                        if (!items.length) {
                            list.innerHTML = '<div class="mcp-empty">' + (mcpServersState.length ? 'No matching MCP servers' : 'No MCP servers configured yet. Click Manage ↗ to add one.') + '</div>';
                            return;
                        }
                        list.innerHTML = items.map(function(s) {
                            const cfg = s.config;
                            const isErr = s.status === 'error';
                            const statusText = isErr
                                ? 'Error'
                                : (s.status === 'connecting'
                                    ? 'Connecting...'
                                    : (s.status === 'connected' ? (s.tools.length + ' tools') : ''));
                            const statusCls = isErr ? 'mcp-status err' : 'mcp-status';
                            const rightHtml = isErr
                                ? '<button type="button" class="mcp-retry" data-mcp-retry="' + escapeHtml(cfg.id) + '">Retry</button>'
                                : '<button type="button" class="mcp-switch' + (cfg.enabled ? ' on' : '') + '" data-mcp-toggle="' + escapeHtml(cfg.id) + '" data-enabled="' + (cfg.enabled ? '1' : '0') + '" title="' + (cfg.enabled ? 'Disable' : 'Enable') + '"></button>';
                            const tip = isErr && s.error ? ' title="' + escapeHtml(s.error) + '"' : '';
                            return '<div class="mcp-row"' + tip + '>'
                                + '<span class="attach-ico">' + MCP_ICO + '</span>'
                                + '<span class="mcp-name">' + escapeHtml(cfg.name) + '</span>'
                                + (statusText ? '<span class="' + statusCls + '">' + escapeHtml(statusText) + '</span>' : '')
                                + '<span class="mcp-right">' + rightHtml + '</span>'
                                + '</div>';
                        }).join('');
                    }

                    function renderMcpSettingsList() {
                        const el = document.getElementById('mcpSettingsList');
                        if (!el) return;
                        if (!mcpServersState.length) {
                            el.innerHTML = '<div style="font-size:11px;color:var(--fg-muted);padding:4px 0;">No MCP servers added yet.</div>';
                            return;
                        }
                        el.innerHTML = mcpServersState.map(function(s) {
                            const cfg = s.config;
                            const stLabel = s.status === 'connected'
                                ? ('connected (' + s.tools.length + ' tools)')
                                : (s.status === 'error' ? ('error: ' + (s.error || 'failed')) : s.status);
                            const stColor = s.status === 'connected' ? '#4ade80' : (s.status === 'error' ? '#ef4444' : 'var(--fg-muted)');
                            const sub = cfg.transport === 'http' ? (cfg.url || '') : ((cfg.command || '') + ' ' + (cfg.args || []).join(' ')).trim();
                            return '<div class="settings-row" style="gap:6px;">'
                                + '<div style="flex:1;min-width:0;">'
                                + '<div style="font-weight:500;font-size:12px;">' + escapeHtml(cfg.name) + ' <span style="font-size:11px;font-weight:400;color:' + stColor + ';">' + escapeHtml(stLabel) + '</span></div>'
                                + '<div style="font-size:11px;color:var(--fg-muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">' + escapeHtml(sub) + '</div>'
                                + '</div>'
                                + (s.status === 'error' ? '<button class="text-btn" data-mcp-retry="' + escapeHtml(cfg.id) + '">Retry</button>' : '')
                                + '<button class="text-btn" data-mcp-edit="' + escapeHtml(cfg.id) + '">Edit</button>'
                                + '<button class="text-btn" data-mcp-remove="' + escapeHtml(cfg.id) + '">Remove</button>'
                                + '</div>';
                        }).join('');
                    }
                    // Reasoning effort: only populated for models that actually support it (see effortInfo).
                    let effortLevels = [];
                    let selectedEffort = '';
                    const EFFORT_LABELS = { off: 'Off', on: 'On', minimal: 'Minimal', low: 'Low', medium: 'Medium', high: 'High' };
                    let availableModels = { ollama: [], hasOpenAI: false, hasAnthropic: false, customProviders: [] };
                    let renderQueued = false;

                    const CLOUD_MODELS = {
                        openai: ['gpt-4o', 'gpt-4o-mini', 'o3-mini'],
                        anthropic: ['claude-3-7-sonnet-latest', 'claude-3-5-haiku-latest']
                    };

                    function openSettingsPanel() {
                        document.getElementById('settingsPanel').classList.add('show');
                        vscode.postMessage({ type: 'getSettings' });
                        vscode.postMessage({ type: 'getMcpServers' });
                    }

                    function closeSettingsPanel() {
                        document.getElementById('settingsPanel').classList.remove('show');
                    }

                    function setProviderRow(provider, connected) {
                        const status = document.getElementById(provider === 'openai' ? 'setOpenAIStatus' : 'setAnthropicStatus');
                        const setBtn = document.getElementById(provider === 'openai' ? 'setOpenAIBtn' : 'setAnthropicBtn');
                        const removeBtn = document.getElementById(provider === 'openai' ? 'removeOpenAIBtn' : 'removeAnthropicBtn');
                        if (status) status.textContent = connected ? 'Connected' : 'Not set up';
                        if (setBtn) setBtn.textContent = connected ? 'Update key' : 'Set up';
                        if (removeBtn) removeBtn.style.display = connected ? '' : 'none';
                    }

                    function fillSettings(data) {
                        const s = data.settings || {};
                        document.getElementById('setDefaultMode').value = s.defaultMode === 'ask' ? 'ask' : 'agent';
                        document.getElementById('setBaseUrl').value = s.ollamaBaseUrl || 'http://localhost:11434';
                        document.getElementById('setOllamaModel').value = s.ollamaModel || '';
                        document.getElementById('setIncludeCtx').checked = s.includeEditorContext !== false;
                        document.getElementById('setTemperature').value = s.temperature != null ? s.temperature : 0.2;
                        document.getElementById('setContextWindow').value = s.contextWindow || 8192;
                        document.getElementById('setMaxSteps').value = s.maxToolSteps || 6;
                        document.getElementById('setCmdTimeout').value = s.commandTimeoutSeconds || 20;
                        setProviderRow('openai', Boolean(data.keys && data.keys.openai));
                        setProviderRow('anthropic', Boolean(data.keys && data.keys.anthropic));
                        const cpList = document.getElementById('customProvidersList');
                        if (cpList) {
                            const cps = Array.isArray(data.customProviders) ? data.customProviders : [];
                            availableModels.customProviders = cps;
                            if (!cps.length) {
                                cpList.innerHTML = '<div style="font-size:11px;color:var(--fg-muted);padding:4px 0;">No custom providers yet. Add OpenRouter, Groq, DeepSeek, xAI, LM Studio, or any OpenAI-compatible API.</div>';
                            } else {
                                cpList.innerHTML = cps.map(function(cp) {
                                    return '<div class="setting-row">'
                                        + '<span style="min-width:0;overflow:hidden;text-overflow:ellipsis;"><strong>' + escapeHtml(cp.name) + '</strong> <span class="setting-status">' + escapeHtml((cp.models || []).length + ' model(s) · ' + (cp.hasKey ? 'key saved' : 'no key')) + '</span></span>'
                                        + '<span style="display:flex;gap:6px;">'
                                        + '<button class="text-btn" data-edit-cp="' + escapeHtml(cp.id) + '">Edit</button>'
                                        + '<button class="text-btn" data-remove-cp="' + escapeHtml(cp.id) + '">Remove</button>'
                                        + '</span>'
                                        + '</div>';
                                }).join('');
                            }
                        }
                        if (!modeInitialized) {
                            chatMode = s.defaultMode === 'ask' ? 'ask' : 'agent';
                            modeInitialized = true;
                            updateModeButton();
                        }
                    }

                    function collectSettings() {
                        return {
                            defaultMode: document.getElementById('setDefaultMode').value,
                            ollamaBaseUrl: document.getElementById('setBaseUrl').value.trim(),
                            ollamaModel: document.getElementById('setOllamaModel').value.trim(),
                            includeEditorContext: document.getElementById('setIncludeCtx').checked,
                            temperature: Number(document.getElementById('setTemperature').value),
                            contextWindow: Number(document.getElementById('setContextWindow').value),
                            maxToolSteps: Number(document.getElementById('setMaxSteps').value),
                            commandTimeoutSeconds: Number(document.getElementById('setCmdTimeout').value)
                        };
                    }

                    function updateModeButton() {
                        const modeBtn = document.getElementById('modeToggle');
                        if (modeBtn) modeBtn.textContent = chatMode === 'agent' ? 'Agent' : 'Ask';
                    }

                    function updateModelButton() {
                        const btn = document.getElementById('modelBtn');
                        if (!btn) return;
                        const full = selectedModel || (selectedProvider === 'ollama' ? 'Ollama (Auto)' : selectedProvider);
                        const shortName = full.indexOf('/') !== -1 ? full.split('/').pop() : full;
                        btn.textContent = shortName + ' ▾';
                        btn.title = full;
                    }

                    function effortName(level) {
                        return EFFORT_LABELS[level] || level;
                    }

                    function updateEffortButton() {
                        const btn = document.getElementById('effortBtn');
                        if (!btn) return;
                        if (!effortLevels.length) {
                            btn.style.display = 'none';
                            return;
                        }
                        const label = (selectedEffort === 'on' || selectedEffort === 'off')
                            ? ('Think ' + effortName(selectedEffort))
                            : effortName(selectedEffort);
                        btn.textContent = label + ' ▾';
                        btn.title = 'Reasoning effort: ' + effortName(selectedEffort);
                        btn.style.display = '';
                    }

                    function requestEffort() {
                        vscode.postMessage({ type: 'getEffort', provider: selectedProvider, model: selectedModel });
                    }

                    function renderEffortMenu() {
                        const menu = document.getElementById('effortMenu');
                        if (!menu) return;
                        menu.innerHTML = effortLevels.map(function(level) {
                            const sel = level === selectedEffort ? ' selected' : '';
                            return '<div class="model-option' + sel + '" data-pick-effort="' + escapeHtml(level) + '">'
                                + '<span>' + escapeHtml(effortName(level)) + '</span><span>' + (sel ? '✓' : '') + '</span></div>';
                        }).join('');
                    }

                    function renderModelMenu() {
                        const menu = document.getElementById('modelMenu');
                        if (!menu) return;
                        // A cloud provider only exists once its API key is set up.
                        if (selectedProvider === 'openai' && !availableModels.hasOpenAI) { selectedProvider = 'ollama'; selectedModel = ''; }
                        if (selectedProvider === 'anthropic' && !availableModels.hasAnthropic) { selectedProvider = 'ollama'; selectedModel = ''; }
                        const parts = [];

                        parts.push('<div class="model-group-head"><span>Ollama (Local)</span>'
                            + '<button class="model-action" data-refresh-models="1">Refresh</button></div>');
                        if (availableModels.ollama.length) {
                            availableModels.ollama.forEach(function(m) {
                                const sel = selectedProvider === 'ollama' && selectedModel === m ? ' selected' : '';
                                parts.push('<div class="model-option' + sel + '" data-pick-provider="ollama" data-pick-model="' + escapeHtml(m) + '">'
                                    + '<span>' + escapeHtml(m) + '</span><span>' + (sel ? '✓' : '') + '</span></div>');
                            });
                        } else {
                            parts.push('<div class="model-option" style="color:var(--fg-muted);cursor:default;">No local models detected</div>');
                        }

                        if (availableModels.hasOpenAI) {
                            parts.push('<div class="model-group-head"><span>OpenAI · Connected</span>'
                                + '<button class="model-action" data-set-key="openai">Update Key</button></div>');
                            CLOUD_MODELS.openai.forEach(function(m) {
                                const sel = selectedProvider === 'openai' && selectedModel === m ? ' selected' : '';
                                parts.push('<div class="model-option' + sel + '" data-pick-provider="openai" data-pick-model="' + escapeHtml(m) + '">'
                                    + '<span>' + escapeHtml(m) + '</span><span>' + (sel ? '✓' : '') + '</span></div>');
                            });
                        }

                        if (availableModels.hasAnthropic) {
                            parts.push('<div class="model-group-head"><span>Anthropic · Connected</span>'
                                + '<button class="model-action" data-set-key="anthropic">Update Key</button></div>');
                            CLOUD_MODELS.anthropic.forEach(function(m) {
                                const sel = selectedProvider === 'anthropic' && selectedModel === m ? ' selected' : '';
                                parts.push('<div class="model-option' + sel + '" data-pick-provider="anthropic" data-pick-model="' + escapeHtml(m) + '">'
                                    + '<span>' + escapeHtml(m) + '</span><span>' + (sel ? '✓' : '') + '</span></div>');
                            });
                        }

                        if (Array.isArray(availableModels.customProviders) && availableModels.customProviders.length) {
                            availableModels.customProviders.forEach(function(cp) {
                                parts.push('<div class="model-group-head"><span>' + escapeHtml(cp.name) + ' · Custom</span></div>');
                                (cp.models || []).forEach(function(m) {
                                    const pid = 'custom:' + cp.id;
                                    const sel = selectedProvider === pid && selectedModel === m ? ' selected' : '';
                                    parts.push('<div class="model-option' + sel + '" data-pick-provider="' + escapeHtml(pid) + '" data-pick-model="' + escapeHtml(m) + '">'
                                        + '<span>' + escapeHtml(m) + '</span><span>' + (sel ? '✓' : '') + '</span></div>');
                                });
                            });
                        }

                        if (!availableModels.hasOpenAI || !availableModels.hasAnthropic) {
                            parts.push('<div class="model-option" data-add-provider="1" style="color:var(--accent);border-top:1px solid var(--border);">+ Add cloud provider…</div>');
                        }

                        menu.innerHTML = parts.join('');
                        updateModelButton();
                    }

                    const SLASH_COMMANDS = [
                        { cmd: '/explain', desc: 'Explain selected code or active file', expand: 'Explain the selected code or active file clearly and concisely.' },
                        { cmd: '/fix', desc: 'Find and fix bugs in code', expand: 'Find and fix any bugs or issues in the selected code or active file.' },
                        { cmd: '/tests', desc: 'Generate unit tests', expand: 'Write unit tests for the selected code or active file.' },
                        { cmd: '/doc', desc: 'Add documentation comments', expand: 'Add clear JSDoc/docstring comments to the selected code or active file.' },
                        { cmd: '/refactor', desc: 'Clean up and refactor code', expand: 'Refactor the selected code or active file for clarity and maintainability.' },
                        { cmd: '/clear', desc: 'Clear current chat session', local: true },
                        { cmd: '/new', desc: 'Start a new chat tab', local: true }
                    ];

                    const AT_PARTICIPANTS = [
                        { cmd: '@workspace', desc: 'Ask across the whole workspace' },
                        { cmd: '@terminal', desc: 'Run or debug terminal commands' },
                        { cmd: '@git', desc: 'Inspect git status, diff, or history' },
                        { cmd: '@vscode', desc: 'VS Code settings & workflows' }
                    ];

                    const HASH_REFS = [
                        { cmd: '#problems', desc: 'Attach active workspace errors & warnings' },
                        { cmd: '#selection', desc: 'Attach current editor selection' },
                        { cmd: '#codebase', desc: 'Search & reference the codebase' }
                    ];

                    let workspaceFilesCache = [];
                    let workspaceFilesRequested = false;
                    let slashActiveIndex = 0;

                    function setSlashActive(idx) {
                        const menu = document.getElementById('slashMenu');
                        if (!menu) return;
                        const items = menu.querySelectorAll('.slash-item');
                        if (!items.length) return;
                        slashActiveIndex = ((idx % items.length) + items.length) % items.length;
                        items.forEach(function(el, i) {
                            if (i === slashActiveIndex) {
                                el.classList.add('active');
                                el.scrollIntoView({ block: 'nearest' });
                            } else {
                                el.classList.remove('active');
                            }
                        });
                    }

                    function applySlashSelection(cmd) {
                        const input = document.getElementById('messageInput');
                        if (!input || !cmd) return;
                        const cur = input.value || '';
                        const lastSpace = Math.max(cur.lastIndexOf(' '), cur.lastIndexOf('\\n'));
                        const prefix = lastSpace >= 0 ? cur.slice(0, lastSpace + 1) : '';
                        input.value = (cmd === '/clear' || cmd === '/new') ? cmd : (prefix + cmd + ' ');
                        updateSlashMenu('');
                        autoResize(input);
                        input.focus();
                        if (cmd === '/clear' || cmd === '/new') sendCurrentMessage();
                    }

                    function updateSlashMenu(val) {
                        const menu = document.getElementById('slashMenu');
                        if (!menu) return;
                        const text = String(val || '');
                        if (!text) {
                            menu.classList.remove('show');
                            menu.innerHTML = '';
                            return;
                        }

                        // Find the active token at the end of input
                        const lastSpace = Math.max(text.lastIndexOf(' '), text.lastIndexOf('\\n'));
                        const token = text.slice(lastSpace + 1);
                        if (!token) {
                            menu.classList.remove('show');
                            menu.innerHTML = '';
                            return;
                        }

                        const q = token.toLowerCase();
                        let matches = [];

                        if (token.startsWith('/') && lastSpace === -1) {
                            matches = SLASH_COMMANDS.filter(function(c) { return c.cmd.indexOf(q) === 0; });
                        } else if (token.startsWith('@') || token.startsWith('#')) {
                            ensureFileList(token);
                            const isAt = token.startsWith('@');
                            const agentOrRef = isAt
                                ? AT_PARTICIPANTS.filter(function(c) { return c.cmd.indexOf(q) === 0; })
                                : HASH_REFS.filter(function(c) { return c.cmd.indexOf(q) === 0; });
                            const files = rankFiles(token, 12);
                            matches = agentOrRef.concat(files);
                        }

                        if (!matches.length) {
                            menu.classList.remove('show');
                            menu.innerHTML = '';
                            return;
                        }
                        slashActiveIndex = 0;
                        menu.innerHTML = matches.map(function(c, idx) {
                            const cls = idx === 0 ? 'slash-item active' : 'slash-item';
                            const label = c.label || c.cmd;
                            return '<div class="' + cls + '" data-slash="' + escapeHtml(c.cmd) + '"><strong>' + escapeHtml(label) + '</strong><span class="slash-desc">' + escapeHtml(c.desc) + '</span></div>';
                        }).join('');
                        menu.classList.add('show');
                    }

                    function isSubsequence(q, s) {
                        let i = 0;
                        for (let j = 0; j < s.length && i < q.length; j++) {
                            if (s[j] === q[i]) i++;
                        }
                        return i === q.length;
                    }

                    /** Ranks workspace files for an @ or # query the way Copilot's file picker does. */
                    function rankFiles(token, limit) {
                        const q = String(token || '').toLowerCase().replace(/^[@#](?:file:)?/, '');
                        const scored = [];
                        for (let i = 0; i < workspaceFilesCache.length; i++) {
                            const f = workspaceFilesCache[i];
                            const lower = f.toLowerCase();
                            const base = lower.slice(lower.lastIndexOf('/') + 1);
                            let score = -1;
                            if (!q) score = 1;
                            else if (base === q) score = 100;
                            else if (base.indexOf(q) === 0) score = 80;
                            else if (base.indexOf(q) !== -1) score = 60;
                            else if (lower.indexOf(q) !== -1) score = 40;
                            else if (isSubsequence(q, lower)) score = 20;
                            if (score >= 0) scored.push({ f: f, score: score });
                        }
                        scored.sort(function(a, b) {
                            return b.score - a.score || a.f.length - b.f.length || a.f.localeCompare(b.f);
                        });
                        return scored.slice(0, limit).map(function(x) {
                            const idx = x.f.lastIndexOf('/');
                            return {
                                cmd: '#file:' + x.f,
                                label: x.f.slice(idx + 1),
                                desc: idx >= 0 ? x.f.slice(0, idx) : 'workspace root'
                            };
                        });
                    }

                    let lastFileListAt = 0;
                    function ensureFileList(token) {
                        const now = Date.now();
                        const stale = now - lastFileListAt > 2000;
                        if (!workspaceFilesRequested || stale) {
                            workspaceFilesRequested = true;
                            lastFileListAt = now;
                            vscode.postMessage({ type: 'listWorkspaceFiles' });
                        }
                    }


                    function scheduleRender() {
                        if (renderQueued) return;
                        renderQueued = true;
                        requestAnimationFrame(function() {
                            renderQueued = false;
                            renderMessages();
                        });
                    }
                    let isRunning = false;

                    const SEND_ICON = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round"><line x1="12" y1="19" x2="12" y2="5"/><polyline points="5 12 12 5 19 12"/></svg>';
                    const STOP_ICON = '<svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor"><rect x="4" y="4" width="16" height="16" rx="2"/></svg>';

                    function getActiveSession() {
                        return sessions.find(function(s) { return s.id === activeSessionId; }) || sessions[0];
                    }

                    function escapeHtml(str) {
                        return String(str)
                            .replace(/&/g, '&amp;')
                            .replace(/</g, '&lt;')
                            .replace(/>/g, '&gt;');
                    }

                    function setBusy(busy) {
                        isRunning = !!busy;
                        const pill = document.getElementById('reposPill');
                        if (pill) pill.classList.toggle('busy', isRunning);
                        const btn = document.getElementById('sendButton');
                        if (btn) {
                            btn.innerHTML = isRunning ? STOP_ICON : SEND_ICON;
                            btn.title = isRunning ? 'Stop agent' : 'Send (Enter)';
                        }
                    }

                    function showThinking(label) {
                        removeThinking();
                        setBusy(true);
                        const chat = document.getElementById('chatContainer');
                        if (!chat) return;
                        const row = document.createElement('div');
                        row.id = 'thinkingRow';
                        row.className = 'thinking-row';
                        row.innerHTML = '<span class="thinking-spinner"></span><span>' + escapeHtml(label || 'Thinking...') + '</span>';
                        chat.appendChild(row);
                        chat.scrollTop = chat.scrollHeight;
                    }

                    function removeThinking() {
                        const row = document.getElementById('thinkingRow');
                        if (row) row.remove();
                        setBusy(false);
                    }

                    function highlightCode(raw) {
                        // Single-pass tokenizer so HTML spans never collide with later replacements.
                        const esc = escapeHtml(raw);
                        const tokRe = new RegExp(
                            '(\\/\\/[^\\n]*|#[^\\n]*)'
                            + '|(&quot;(?:\\\\.|[^&quot;\\n])*&quot;|&#39;(?:\\\\.|[^&#39;\\n])*&#39;)'
                            + '|\\b(const|let|var|function|return|if|else|for|while|async|await|import|export|from|class|new|try|catch|throw|def|elif|pass|with|as|in|true|false|null|undefined|None|True|False)\\b'
                            + '|\\b(\\d+(?:\\.\\d+)?)\\b',
                            'g'
                        );
                        return esc.replace(tokRe, function(m, com, str, kw, num) {
                            if (com) return '<span class="tok-com">' + com + '</span>';
                            if (str) return '<span class="tok-str">' + str + '</span>';
                            if (kw) return '<span class="tok-kw">' + kw + '</span>';
                            if (num) return '<span class="tok-num">' + num + '</span>';
                            return m;
                        });
                    }

                    function formatMarkdown(raw) {
                        const text = String(raw || '');
                        const blocks = [];
                        const fenceRe = new RegExp('\\x60\\x60\\x60([a-zA-Z0-9_-]*)\\n([\\s\\S]*?)\\x60\\x60\\x60', 'g');
                        const withPlaceholders = text.replace(fenceRe, function(_, lang, code) {
                            const idx = blocks.length;
                            const label = lang || 'code';
                            const cleanCode = code.replace(/\\n$/, '');
                            blocks.push(
                                '<div class="code-block">'
                                + '<div class="code-block-header"><span>' + escapeHtml(label) + '</span>'
                                + '<span class="code-block-actions">'
                                + '<button class="code-copy-btn" data-insert-code="1" data-lang="' + escapeHtml(lang) + '">Insert</button>'
                                + '<button class="code-copy-btn" data-copy-code="1">Copy</button></span></div>'
                                + '<pre><code>' + highlightCode(cleanCode) + '</code></pre></div>'
                            );
                            return '%%CODE_BLOCK_' + idx + '%%';
                        });

                        const inlineCodeRe = new RegExp('\\x60([^\\x60\\n]+)\\x60', 'g');
                        let html = escapeHtml(withPlaceholders)
                            .replace(/^#{1,3}\\s+(.+)$/gm, '<span class="md-h">$1</span>')
                            .replace(/^\\s*[-*]\\s+/gm, '')
                            .replace(inlineCodeRe, '<code>$1</code>')
                            .replace(/\\*\\*([^*]+)\\*\\*/g, '<strong>$1</strong>')
                            .replace(/\\*([^*\\n]+)\\*/g, '<em>$1</em>');

                        for (let i = 0; i < blocks.length; i++) {
                            html = html.replace('%%CODE_BLOCK_' + i + '%%', blocks[i]);
                        }
                        return html;
                    }

                    function copyText(text, btn) {
                        if (!navigator.clipboard) return;
                        navigator.clipboard.writeText(text).then(function() {
                            if (!btn) return;
                            const prev = btn.textContent;
                            btn.textContent = 'Copied';
                            setTimeout(function() { btn.textContent = prev; }, 1200);
                        });
                    }

                    function renderTabs() {
                        const bar = document.getElementById('tabsBar');
                        if (!bar) return;
                        bar.innerHTML = sessions.map(function(s) {
                            const active = s.id === activeSessionId ? ' active' : '';
                            return '<div class="tab' + active + '" data-tab-id="' + s.id + '">'
                                + LOGO_SVG
                                + '<span class="tab-label">' + escapeHtml(s.title) + '</span>'
                                + '<span class="tab-close" data-close-tab="' + s.id + '" title="Close">×</span>'
                                + '</div>';
                        }).join('');
                    }

                    function renderMessages() {
                        const chat = document.getElementById('chatContainer');
                        if (!chat) return;
                        const session = getActiveSession();
                        if (!session.messages.length) {
                            chat.innerHTML = '<div class="msg-ai">'
                                + '<div class="ai-head"><span class="ai-brand">' + LOGO_SVG + '<span>Astrelium Agent</span></span></div>'
                                + '<div class="ai-body"><ul>'
                                + '<li>Analyze and explain files in your active workspace</li>'
                                + '<li>Write, refactor, and debug code with your local model</li>'
                                + '<li>Attach files directly from your device for context</li>'
                                + '</ul><p style="margin:10px 0 0;"><strong>Ask a question or describe a task to begin.</strong></p></div>'
                                + '</div>';
                            return;
                        }
                        chat.innerHTML = session.messages.map(function(m) {
                            if (m.type === 'user') {
                                const imgHtml = Array.isArray(m.images) && m.images.length
                                    ? '<div class="msg-images">' + m.images.map(function(img) {
                                        return '<img class="msg-img" src="' + escapeHtml(img.dataUrl) + '" alt="' + escapeHtml(img.name || 'image') + '" />';
                                    }).join('') + '</div>'
                                    : '';
                                return '<div class="msg-user">' + imgHtml + escapeHtml(m.text) + '</div>';
                            }
                            if (m.type === 'permission') {
                                const pid = escapeHtml(m.id || '');
                                const defaultOptions = [
                                    { id: 'allow', label: 'Allow once' },
                                    { id: 'always', label: 'Allow for this session' },
                                    { id: 'deny', label: 'Deny' }
                                ];
                                const opts = m.options || defaultOptions;
                                const resolvedLabel = m.choice === 'deny'
                                    ? 'Denied'
                                    : (m.choice === 'always' ? 'Allowed for this session' : 'Allowed');
                                const buttons = m.choice
                                    ? '<span class="tool-detail">' + resolvedLabel + '</span>'
                                    : '<div class="perm-actions">' + opts.map(function(o) {
                                        const cls = o.id === 'deny' ? 'perm-btn perm-deny' : (o.id === 'allow' ? 'perm-btn perm-allow' : 'perm-btn');
                                        return '<button class="' + cls + '" data-perm-id="' + pid + '" data-perm-choice="' + escapeHtml(o.id) + '">' + escapeHtml(o.label) + '</button>';
                                    }).join('') + '</div>';
                                return '<div class="perm-card">'
                                    + '<div class="perm-title">' + escapeHtml(m.title || 'Permission needed') + '</div>'
                                    + '<div class="perm-label">' + escapeHtml(m.label || '') + '</div>'
                                    + (m.detail ? '<pre class="perm-detail">' + escapeHtml(m.detail) + '</pre>' : '')
                                    + buttons
                                    + '</div>';
                            }
                            if (m.type === 'tool') {
                                const openAttr = m.filePath ? ' clickable" data-open-file="' + escapeHtml(m.filePath) : '';
                                const undoBtn = m.editId && !m.reverted
                                    ? '<button class="icon-btn" data-undo-edit="' + escapeHtml(m.editId) + '" title="Undo edit">↺</button>'
                                    : (m.reverted ? '<span class="tool-detail">Reverted</span>' : '');
                                const openBtn = m.filePath
                                    ? '<button class="icon-btn" data-open-file="' + escapeHtml(m.filePath) + '" title="Open file">↗</button>'
                                    : '';
                                return '<div class="tool-card' + (m.reverted ? ' reverted' : '') + '">'
                                    + '<div class="tool-left">'
                                    + '<span class="tool-check">✓</span>'
                                    + '<span>' + escapeHtml(m.label || 'Tool') + '</span>'
                                    + (m.target ? '<span class="tool-chip' + openAttr + '">' + escapeHtml(m.target) + '</span>' : '')
                                    + (m.detail ? '<span class="tool-detail">' + escapeHtml(m.detail) + '</span>' : '')
                                    + '</div>'
                                    + '<div class="tool-actions">' + openBtn + undoBtn + '</div>'
                                    + '</div>';
                            }
                            const metaHtml = m.meta ? '<div class="ai-meta">' + escapeHtml(m.meta) + '</div>' : '';
                            return '<div class="msg-ai">'
                                + metaHtml
                                + '<button class="msg-copy" style="position:absolute;top:0;right:0;" data-copy-msg="1">Copy</button>'
                                + '<div class="ai-body">' + formatMarkdown(m.text) + '</div>'
                                + '</div>';
                        }).join('');
                        chat.scrollTop = chat.scrollHeight;
                    }

                    function deriveChatTitle(text) {
                        let clean = String(text || '').trim().replace(/\s+/g, ' ');
                        if (clean.startsWith('/')) {
                            clean = clean.slice(1);
                        }
                        if (!clean) return 'Chat';
                        clean = clean.charAt(0).toUpperCase() + clean.slice(1);
                        return clean.length > 26 ? clean.slice(0, 26).trimEnd() + '…' : clean;
                    }

                    function addMessage(type, text, extra) {
                        if (type !== 'user') removeThinking();
                        const session = getActiveSession();
                        if (type === 'user' && (session.title === 'Chat' || session.title.indexOf('Session #') === 0 || session.messages.length === 0)) {
                            session.title = deriveChatTitle(text);
                            renderTabs();
                        }
                        const entry = { type: type, text: text };
                        if (extra && extra.images && extra.images.length) {
                            entry.images = extra.images;
                        }
                        if (extra && extra.meta) {
                            entry.meta = extra.meta;
                        }
                        session.messages.push(entry);
                        persistWebviewState();
                        renderMessages();
                    }

                    function addToolCard(ev) {
                        const session = getActiveSession();
                        session.messages.push({
                            type: 'tool',
                            label: ev.label,
                            target: ev.target,
                            detail: ev.detail,
                            filePath: ev.filePath,
                            editId: ev.editId,
                            reverted: false
                        });
                        persistWebviewState();
                        renderMessages();
                    }

                    function renderFileChips() {
                        const preview = document.getElementById('filePreview');
                        if (!preview) return;
                        const parts = [];
                        if (editorCtx && !editorCtxDismissed) {
                            const label = editorCtx.fileName
                                + (editorCtx.selection ? ' · lines ' + editorCtx.selection.startLine + '-' + editorCtx.selection.endLine : '');
                            parts.push('<span class="file-item" title="' + escapeHtml(editorCtx.relPath) + '">'
                                + '<span>' + escapeHtml(label) + '</span>'
                                + '<button class="file-remove" data-rm-editor="1" aria-label="Remove">×</button></span>');
                        }
                        attachedImages.forEach(function(img, idx) {
                            parts.push('<span class="file-item img-chip" title="' + escapeHtml(img.name) + '">'
                                + '<img class="chip-thumb" src="' + escapeHtml(img.dataUrl) + '" alt="" />'
                                + '<span>' + escapeHtml(img.name) + '</span>'
                                + '<button class="file-remove" data-rm-img="' + idx + '" aria-label="Remove">×</button></span>');
                        });
                        attachedFiles.forEach(function(f, idx) {
                            parts.push('<span class="file-item"><span>' + escapeHtml(f.name) + '</span>'
                                + '<button class="file-remove" data-rm-file="' + idx + '" aria-label="Remove">×</button></span>');
                        });
                        if (!parts.length) {
                            preview.classList.remove('show');
                            preview.innerHTML = '';
                            return;
                        }
                        preview.innerHTML = parts.join('');
                        preview.classList.add('show');
                    }

                    function autoResize(el) {
                        el.style.height = 'auto';
                        el.style.height = Math.min(el.scrollHeight, 120) + 'px';
                    }

                    function readFileAsText(file) {
                        return new Promise(function(resolve) {
                            const reader = new FileReader();
                            reader.onload = function() { resolve(String(reader.result || '')); };
                            reader.onerror = function() { resolve(''); };
                            reader.readAsText(file);
                        });
                    }

                    function addImageFile(file) {
                        if (!file || !file.type || file.type.indexOf('image/') !== 0) return;
                        const reader = new FileReader();
                        reader.onload = function() {
                            const dataUrl = String(reader.result || '');
                            const comma = dataUrl.indexOf(',');
                            if (comma < 0) return;
                            attachedImages.push({
                                name: file.name || ('screenshot-' + (attachedImages.length + 1) + '.png'),
                                mimeType: file.type || 'image/png',
                                base64: dataUrl.slice(comma + 1),
                                dataUrl: dataUrl
                            });
                            renderFileChips();
                        };
                        reader.readAsDataURL(file);
                    }

                    async function sendCurrentMessage() {
                        if (isRunning) {
                            vscode.postMessage({ type: 'cancelAgent' });
                            return;
                        }
                        const input = document.getElementById('messageInput');
                        if (!input) return;
                        const rawText = input.value.trim();
                        if (!rawText && !attachedImages.length) return;
                        const text = rawText || 'Analyze this image.';
                        updateSlashMenu('');

                        if (text === '/clear') {
                            const s = getActiveSession();
                            s.messages = [];
                            s.title = 'Chat';
                            vscode.postMessage({ type: 'resetSession', sessionId: String(activeSessionId) });
                            input.value = '';
                            autoResize(input);
                            renderTabs();
                            renderMessages();
                            return;
                        }
                        if (text === '/new') {
                            input.value = '';
                            autoResize(input);
                            document.getElementById('newTabBtn').click();
                            return;
                        }

                        let payload = text;
                        const slashHit = SLASH_COMMANDS.find(function(c) { return !c.local && (text === c.cmd || text.indexOf(c.cmd + ' ') === 0); });
                        if (slashHit) {
                            const rest = text.slice(slashHit.cmd.length).trim();
                            payload = rest ? (slashHit.expand + ' ' + rest) : slashHit.expand;
                        }
                        if (attachedFiles.length) {
                            const parts = [];
                            for (let i = 0; i < attachedFiles.length; i++) {
                                const f = attachedFiles[i];
                                const content = await readFileAsText(f);
                                if (content) {
                                    parts.push('Attached file: ' + f.name + '\\n' + content.slice(0, 6000));
                                }
                            }
                            if (parts.length) {
                                payload = parts.join('\\n\\n') + '\\n\\nUser request: ' + text;
                            }
                        }

                        const imagesToSend = attachedImages.slice();
                        addMessage('user', text, { images: imagesToSend });
                        showThinking('Astrelium Agent is thinking...');
                        vscode.postMessage({
                            type: 'message',
                            text: payload,
                            images: imagesToSend.map(function(img) {
                                return { name: img.name, mimeType: img.mimeType, base64: img.base64 };
                            }),
                            sessionId: String(activeSessionId),
                            mode: chatMode,
                            provider: selectedProvider,
                            model: selectedModel,
                            effort: effortLevels.length ? selectedEffort : '',
                            noEditorContext: editorCtxDismissed
                        });
                        input.value = '';
                        attachedFiles = [];
                        attachedImages = [];
                        renderFileChips();
                        autoResize(input);
                    }

                    function renderHistoryList(items, savedSessions) {
                        const list = document.getElementById('historyList');
                        if (!list) return;
                        // Build a clean list of chat threads (one compact row per chat, like Cursor/Copilot).
                        const threads = [];
                        const seenTitles = new Set();
                        if (Array.isArray(savedSessions)) {
                            savedSessions.forEach(function(s) {
                                if (!s || !Array.isArray(s.messages) || !s.messages.length) return;
                                threads.push({
                                    kind: 'saved',
                                    title: String(s.title || 'Chat'),
                                    timestamp: s.timestamp || 0,
                                    messages: s.messages
                                });
                                seenTitles.add(String(s.title || 'Chat'));
                            });
                        }
                        // Also include open tabs that have messages so current chats appear as threads too.
                        sessions.forEach(function(s) {
                            if (!s.messages || !s.messages.length) return;
                            const firstUser = s.messages.find(function(m) { return m.type === 'user'; });
                            const title = (s.title && s.title !== 'Chat') ? s.title : (firstUser ? String(firstUser.text || '').slice(0, 48) : 'Chat');
                            if (seenTitles.has(title)) return;
                            threads.push({
                                kind: 'open',
                                sessionId: s.id,
                                title: title,
                                timestamp: Date.now(),
                                messages: s.messages
                            });
                        });
                        if (!threads.length) {
                            list.innerHTML = '<p style="margin:12px 0;text-align:center;color:var(--fg-muted);font-size:12px;">No chat history yet.</p>';
                            return;
                        }
                        list.innerHTML = threads.map(function(t, idx) {
                            const ts = t.timestamp ? new Date(t.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '';
                            return '<div class="history-item" data-thread-idx="' + idx + '" style="cursor:pointer;display:flex;align-items:center;justify-content:space-between;gap:8px;padding:7px 10px;">'
                                + '<span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:12px;">' + escapeHtml(t.title) + '</span>'
                                + '<span style="font-size:11px;color:var(--fg-muted);flex-shrink:0;">' + escapeHtml(ts) + '</span>'
                                + '</div>';
                        }).join('');
                        list.onclick = function(e) {
                            const row = e.target.closest('[data-thread-idx]');
                            if (!row) return;
                            const t = threads[Number(row.getAttribute('data-thread-idx'))];
                            if (!t) return;
                            if (t.kind === 'open' && t.sessionId) {
                                activeSessionId = t.sessionId;
                            } else {
                                const cur = getActiveSession();
                                if (cur && cur.messages.length === 0) {
                                    cur.title = t.title;
                                    cur.messages = t.messages.slice();
                                } else {
                                    const newId = nextSessionId++;
                                    sessions.push({ id: newId, title: t.title, messages: t.messages.slice() });
                                    activeSessionId = newId;
                                }
                            }
                            persistWebviewState();
                            renderTabs();
                            renderMessages();
                            document.getElementById('historyPanel').classList.remove('show');
                        };
                    }

                    function initUi() {
                        renderTabs();
                        renderMessages();

                        const input = document.getElementById('messageInput');
                        const sendBtn = document.getElementById('sendButton');
                        const fileInput = document.getElementById('fileInput');
                        const historyPanel = document.getElementById('historyPanel');

                        if (input) {
                            input.addEventListener('input', function() {
                                autoResize(input);
                                updateSlashMenu(input.value);
                            });
                            input.addEventListener('keydown', function(e) {
                                const menu = document.getElementById('slashMenu');
                                const menuOpen = menu && menu.classList.contains('show');
                                if (menuOpen) {
                                    if (e.key === 'ArrowDown') {
                                        e.preventDefault();
                                        setSlashActive(slashActiveIndex + 1);
                                        return;
                                    }
                                    if (e.key === 'ArrowUp') {
                                        e.preventDefault();
                                        setSlashActive(slashActiveIndex - 1);
                                        return;
                                    }
                                    if (e.key === 'Enter' || e.key === 'Tab') {
                                        const activeEl = menu.querySelector('.slash-item.active') || menu.querySelector('.slash-item');
                                        if (activeEl) {
                                            e.preventDefault();
                                            applySlashSelection(activeEl.getAttribute('data-slash'));
                                            return;
                                        }
                                    }
                                    if (e.key === 'Escape') {
                                        e.preventDefault();
                                        updateSlashMenu('');
                                        return;
                                    }
                                }
                                if (e.key === 'Enter' && !e.shiftKey) {
                                    e.preventDefault();
                                    sendCurrentMessage();
                                }
                            });
                        }
                        const slashMenu = document.getElementById('slashMenu');
                        if (slashMenu) {
                            slashMenu.addEventListener('click', function(e) {
                                const item = e.target.closest('[data-slash]');
                                if (!item) return;
                                applySlashSelection(item.getAttribute('data-slash'));
                            });
                        }
                        const modeBtn = document.getElementById('modeToggle');
                        if (modeBtn) {
                            modeBtn.addEventListener('click', function() {
                                chatMode = chatMode === 'agent' ? 'ask' : 'agent';
                                updateModeButton();
                            });
                        }

                        document.getElementById('settingsBtn').addEventListener('click', openSettingsPanel);
                        document.getElementById('closeSettingsBtn').addEventListener('click', closeSettingsPanel);
                        document.getElementById('cancelSettingsBtn').addEventListener('click', closeSettingsPanel);
                        document.getElementById('settingsPanel').addEventListener('click', function(e) {
                            if (e.target.id === 'settingsPanel') closeSettingsPanel();
                        });
                        document.getElementById('saveSettingsBtn').addEventListener('click', function() {
                            const s = collectSettings();
                            chatMode = s.defaultMode === 'ask' ? 'ask' : 'agent';
                            updateModeButton();
                            vscode.postMessage({ type: 'saveSettings', settings: s });
                            closeSettingsPanel();
                        });
                        document.getElementById('openVsSettingsBtn').addEventListener('click', function() {
                            vscode.postMessage({ type: 'openVsCodeSettings' });
                        });
                        ['setOpenAIBtn', 'setAnthropicBtn'].forEach(function(id) {
                            document.getElementById(id).addEventListener('click', function() {
                                vscode.postMessage({ type: 'setApiKey', provider: document.getElementById(id).getAttribute('data-provider') });
                            });
                        });
                        ['removeOpenAIBtn', 'removeAnthropicBtn'].forEach(function(id) {
                            document.getElementById(id).addEventListener('click', function() {
                                vscode.postMessage({ type: 'removeApiKey', provider: document.getElementById(id).getAttribute('data-provider') });
                            });
                        });
                        const cpForm = document.getElementById('customProviderForm');
                        const toggleCpBtn = document.getElementById('toggleCustomProviderBtn');
                        const EYE_SVG = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>';
                        const EYE_OFF_SVG = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19m-6.72-1.07a3 3 0 1 1-4.24-4.24"/><line x1="1" y1="1" x2="23" y2="23"/></svg>';
                        const resetCpForm = function() {
                            editingCpId = '';
                            document.getElementById('cpName').value = '';
                            document.getElementById('cpBaseUrl').value = '';
                            document.getElementById('cpModels').value = '';
                            document.getElementById('cpApiKey').value = '';
                            document.getElementById('cpApiKey').type = 'password';
                            document.getElementById('toggleCpKeyBtn').innerHTML = EYE_SVG;
                            document.getElementById('toggleCpKeyBtn').title = 'Show API key';
                            document.getElementById('cpApiKey').placeholder = 'API Key (optional for local servers like LM Studio)';
                            document.getElementById('saveCustomProviderBtn').textContent = 'Add';
                            cpForm.style.display = 'none';
                        };
                        if (toggleCpBtn && cpForm) {
                            toggleCpBtn.addEventListener('click', function() {
                                if (cpForm.style.display === 'flex' && !editingCpId) {
                                    resetCpForm();
                                } else {
                                    resetCpForm();
                                    cpForm.style.display = 'flex';
                                }
                            });
                            document.getElementById('cancelCustomProviderBtn').addEventListener('click', function() {
                                resetCpForm();
                            });
                            document.getElementById('toggleCpKeyBtn').addEventListener('click', function() {
                                const inp = document.getElementById('cpApiKey');
                                const isHidden = inp.type === 'password';
                                inp.type = isHidden ? 'text' : 'password';
                                this.innerHTML = isHidden ? EYE_OFF_SVG : EYE_SVG;
                                this.title = isHidden ? 'Hide API key' : 'Show API key';
                            });
                            document.getElementById('saveCustomProviderBtn').addEventListener('click', function() {
                                const name = document.getElementById('cpName').value.trim();
                                const baseUrl = document.getElementById('cpBaseUrl').value.trim();
                                const models = document.getElementById('cpModels').value.trim();
                                const apiKey = document.getElementById('cpApiKey').value.trim();
                                if (!name || !baseUrl || !models) return;
                                vscode.postMessage({ type: 'saveCustomProvider', id: editingCpId || undefined, name: name, baseUrl: baseUrl, models: models, apiKey: apiKey });
                                resetCpForm();
                            });
                        }
                        const cpListEl = document.getElementById('customProvidersList');
                        if (cpListEl) {
                            cpListEl.addEventListener('click', function(e) {
                                const ed = e.target.closest('[data-edit-cp]');
                                if (ed && cpForm) {
                                    const id = ed.getAttribute('data-edit-cp');
                                    const cp = (availableModels.customProviders || []).find(function(x) { return x.id === id; });
                                    if (!cp) return;
                                    editingCpId = cp.id;
                                    document.getElementById('cpName').value = cp.name || '';
                                    document.getElementById('cpBaseUrl').value = cp.baseUrl || '';
                                    document.getElementById('cpModels').value = (cp.models || []).join(', ');
                                    document.getElementById('cpApiKey').value = '';
                                    document.getElementById('cpApiKey').type = 'password';
                                    document.getElementById('toggleCpKeyBtn').innerHTML = EYE_SVG;
                                    document.getElementById('toggleCpKeyBtn').title = 'Show API key';
                                    document.getElementById('cpApiKey').placeholder = cp.hasKey
                                        ? 'Loading saved key...'
                                        : 'API Key (optional for local servers like LM Studio)';
                                    document.getElementById('saveCustomProviderBtn').textContent = 'Save';
                                    cpForm.style.display = 'flex';
                                    if (cp.hasKey) {
                                        vscode.postMessage({ type: 'getCustomProviderKey', id: cp.id });
                                    }
                                    return;
                                }
                                const rm = e.target.closest('[data-remove-cp]');
                                if (!rm) return;
                                vscode.postMessage({ type: 'removeCustomProvider', id: rm.getAttribute('data-remove-cp') });
                            });
                        }
                        vscode.postMessage({ type: 'getSettings' });

                        const effortBtn = document.getElementById('effortBtn');
                        const effortMenu = document.getElementById('effortMenu');
                        if (effortBtn && effortMenu) {
                            effortBtn.addEventListener('click', function() {
                                document.getElementById('modelMenu').classList.remove('show');
                                effortMenu.classList.toggle('show');
                                if (effortMenu.classList.contains('show')) renderEffortMenu();
                            });
                            effortMenu.addEventListener('click', function(e) {
                                const opt = e.target.closest('[data-pick-effort]');
                                if (!opt) return;
                                selectedEffort = opt.getAttribute('data-pick-effort') || '';
                                updateEffortButton();
                                effortMenu.classList.remove('show');
                            });
                        }

                        const modelBtn = document.getElementById('modelBtn');
                        const modelMenu = document.getElementById('modelMenu');
                        if (modelBtn && modelMenu) {
                            modelBtn.addEventListener('click', function() {
                                document.getElementById('effortMenu').classList.remove('show');
                                modelMenu.classList.toggle('show');
                                if (modelMenu.classList.contains('show')) {
                                    renderModelMenu();
                                    vscode.postMessage({ type: 'getModels' });
                                }
                            });
                            modelMenu.addEventListener('click', function(e) {
                                const refBtn = e.target.closest('[data-refresh-models]');
                                if (refBtn) {
                                    vscode.postMessage({ type: 'getModels' });
                                    return;
                                }
                                const keyBtn = e.target.closest('[data-set-key]');
                                if (keyBtn) {
                                    vscode.postMessage({ type: 'setApiKey', provider: keyBtn.getAttribute('data-set-key') });
                                    return;
                                }
                                if (e.target.closest('[data-add-provider]')) {
                                    vscode.postMessage({ type: 'addProvider' });
                                    return;
                                }
                                const opt = e.target.closest('[data-pick-model]');
                                if (opt) {
                                    selectedProvider = opt.getAttribute('data-pick-provider') || 'ollama';
                                    selectedModel = opt.getAttribute('data-pick-model') || '';
                                    updateModelButton();
                                    effortLevels = [];
                                    selectedEffort = '';
                                    updateEffortButton();
                                    requestEffort();
                                    modelMenu.classList.remove('show');
                                }
                            });
                        }
                        if (sendBtn) sendBtn.addEventListener('click', sendCurrentMessage);

                        document.getElementById('newTabBtn').addEventListener('click', function() {
                            const id = nextSessionId++;
                            sessions.push({ id: id, title: 'Chat', messages: [] });
                            activeSessionId = id;
                            renderTabs();
                            renderMessages();
                        });

                        document.getElementById('tabsBar').addEventListener('click', function(e) {
                            const closeEl = e.target.closest('[data-close-tab]');
                            if (closeEl) {
                                const id = Number(closeEl.getAttribute('data-close-tab'));
                                const closing = sessions.find(function(s) { return s.id === id; });
                                if (closing && closing.messages && closing.messages.length) {
                                    vscode.postMessage({
                                        type: 'archiveSession',
                                        title: closing.title || 'Chat',
                                        messages: closing.messages
                                    });
                                }
                                vscode.postMessage({ type: 'resetSession', sessionId: String(id) });
                                if (sessions.length === 1) {
                                    sessions[0].messages = [];
                                    sessions[0].title = 'Chat';
                                } else {
                                    sessions = sessions.filter(function(s) { return s.id !== id; });
                                    if (activeSessionId === id) activeSessionId = sessions[0].id;
                                }
                                persistWebviewState();
                                renderTabs();
                                renderMessages();
                                return;
                            }
                            const tabEl = e.target.closest('[data-tab-id]');
                            if (tabEl) {
                                activeSessionId = Number(tabEl.getAttribute('data-tab-id'));
                                renderTabs();
                                renderMessages();
                            }
                        });

                        document.getElementById('historyBtn').addEventListener('click', function() {
                            historyPanel.classList.toggle('show');
                            if (historyPanel.classList.contains('show')) {
                                renderHistoryList(getActiveSession().messages);
                                vscode.postMessage({ type: 'loadHistory' });
                            }
                        });
                        document.getElementById('closeHistoryBtn').addEventListener('click', function() {
                            historyPanel.classList.remove('show');
                        });
                        document.getElementById('clearHistoryBtn').addEventListener('click', function() {
                            vscode.postMessage({ type: 'clearHistory' });
                            renderHistoryList([]);
                        });
                        historyPanel.addEventListener('click', function(e) {
                            if (e.target === historyPanel) historyPanel.classList.remove('show');
                        });

                        document.getElementById('reposPill').addEventListener('click', function() {
                            vscode.postMessage({ type: 'githubRepos' });
                        });
                        const attachBtn = document.getElementById('attachBtn');
                        const attachMenu = document.getElementById('attachMenu');
                        const attachMainView = document.getElementById('attachMainView');
                        const attachMcpView = document.getElementById('attachMcpView');
                        const attachSearch = document.getElementById('attachSearch');
                        const mcpSearch = document.getElementById('mcpSearch');
                        function showAttachMain() {
                            attachMainView.style.display = '';
                            attachMcpView.style.display = 'none';
                        }
                        function showAttachMcp() {
                            attachMainView.style.display = 'none';
                            attachMcpView.style.display = '';
                            mcpSearch.value = '';
                            vscode.postMessage({ type: 'getMcpServers' });
                            renderMcpMenu();
                            mcpSearch.focus();
                        }
                        function closeAttachMenu() {
                            attachMenu.classList.remove('show');
                            showAttachMain();
                        }
                        function filterAttachMenu() {
                            const q = (attachSearch.value || '').trim().toLowerCase();
                            attachMainView.querySelectorAll('.attach-item').forEach(function(el) {
                                const text = el.textContent.toLowerCase();
                                el.style.display = (!q || text.indexOf(q) !== -1) ? '' : 'none';
                            });
                        }
                        attachBtn.addEventListener('click', function(e) {
                            e.stopPropagation();
                            document.getElementById('modelMenu').classList.remove('show');
                            document.getElementById('effortMenu').classList.remove('show');
                            const opening = !attachMenu.classList.contains('show');
                            attachMenu.classList.toggle('show', opening);
                            if (opening) {
                                showAttachMain();
                                attachSearch.value = '';
                                filterAttachMenu();
                                attachSearch.focus();
                            }
                        });
                        attachSearch.addEventListener('input', filterAttachMenu);
                        attachSearch.addEventListener('keydown', function(e) {
                            if (e.key === 'Escape') closeAttachMenu();
                        });
                        mcpSearch.addEventListener('input', renderMcpMenu);
                        mcpSearch.addEventListener('keydown', function(e) {
                            if (e.key === 'Escape') showAttachMain();
                        });
                        document.getElementById('mcpBackBtn').addEventListener('click', function(e) {
                            e.stopPropagation();
                            showAttachMain();
                            attachSearch.focus();
                        });
                        document.getElementById('mcpManageBtn').addEventListener('click', function(e) {
                            e.stopPropagation();
                            closeAttachMenu();
                            openSettingsPanel();
                            const anchor = document.getElementById('mcpSettingsAnchor');
                            if (anchor) anchor.scrollIntoView({ behavior: 'smooth', block: 'start' });
                        });
                        document.getElementById('mcpMenuList').addEventListener('click', function(e) {
                            e.stopPropagation();
                            const tog = e.target.closest('[data-mcp-toggle]');
                            if (tog) {
                                const id = tog.getAttribute('data-mcp-toggle');
                                const next = tog.getAttribute('data-enabled') !== '1';
                                vscode.postMessage({ type: 'toggleMcpServer', id: id, enabled: next });
                                return;
                            }
                            const ret = e.target.closest('[data-mcp-retry]');
                            if (ret) {
                                vscode.postMessage({ type: 'retryMcpServer', id: ret.getAttribute('data-mcp-retry') });
                            }
                        });
                        attachMainView.addEventListener('click', function(e) {
                            const item = e.target.closest('[data-attach]');
                            if (!item) return;
                            const action = item.getAttribute('data-attach');
                            if (action === 'mcp') {
                                e.stopPropagation();
                                showAttachMcp();
                                return;
                            }
                            closeAttachMenu();
                            if (action === 'file') {
                                fileInput.click();
                                return;
                            }
                            if (action === 'ask') {
                                if (chatMode !== 'ask') document.getElementById('modeToggle').click();
                                return;
                            }
                            const prefix = action === 'plan' ? 'Generate an implementation plan for: ' : 'Debug this issue: ';
                            const input = document.getElementById('messageInput');
                            input.value = prefix + (input.value || '');
                            autoResize(input);
                            input.focus();
                        });
                        document.addEventListener('click', function(e) {
                            if (!attachMenu.contains(e.target) && !attachBtn.contains(e.target)) closeAttachMenu();
                        });

                        // Settings: MCP Servers add/edit/remove
                        const mcpForm = document.getElementById('mcpServerForm');
                        const mcpTransportEl = document.getElementById('mcpTransport');
                        const syncMcpTransportFields = function() {
                            const isHttp = mcpTransportEl.value === 'http';
                            document.getElementById('mcpCommand').style.display = isHttp ? 'none' : '';
                            document.getElementById('mcpArgs').style.display = isHttp ? 'none' : '';
                            document.getElementById('mcpUrl').style.display = isHttp ? '' : 'none';
                            document.getElementById('mcpHeaders').style.display = isHttp ? '' : 'none';
                        };
                        const resetMcpForm = function() {
                            editingMcpId = '';
                            document.getElementById('mcpName').value = '';
                            mcpTransportEl.value = 'stdio';
                            document.getElementById('mcpCommand').value = '';
                            document.getElementById('mcpArgs').value = '';
                            document.getElementById('mcpUrl').value = '';
                            document.getElementById('mcpHeaders').value = '';
                            document.getElementById('saveMcpBtn').textContent = 'Add';
                            syncMcpTransportFields();
                        };
                        mcpTransportEl.addEventListener('change', syncMcpTransportFields);
                        document.getElementById('toggleMcpFormBtn').addEventListener('click', function() {
                            const opening = mcpForm.style.display === 'none';
                            if (opening) resetMcpForm();
                            mcpForm.style.display = opening ? 'flex' : 'none';
                        });
                        document.getElementById('cancelMcpBtn').addEventListener('click', function() {
                            resetMcpForm();
                            mcpForm.style.display = 'none';
                        });
                        document.getElementById('saveMcpBtn').addEventListener('click', function() {
                            const name = (document.getElementById('mcpName').value || '').trim();
                            const transport = mcpTransportEl.value === 'http' ? 'http' : 'stdio';
                            const command = (document.getElementById('mcpCommand').value || '').trim();
                            const argsStr = (document.getElementById('mcpArgs').value || '').trim();
                            const args = argsStr ? argsStr.split(/\\s+/).filter(Boolean) : [];
                            const url = (document.getElementById('mcpUrl').value || '').trim();
                            const headersStr = (document.getElementById('mcpHeaders').value || '').trim();
                            let headers = undefined;
                            if (headersStr) {
                                try { headers = JSON.parse(headersStr); } catch { /* ignore invalid json */ }
                            }
                            if (!name) return;
                            if (transport === 'stdio' && !command) return;
                            if (transport === 'http' && !url) return;
                            vscode.postMessage({
                                type: 'saveMcpServer',
                                id: editingMcpId || undefined,
                                name: name,
                                transport: transport,
                                command: command,
                                args: args,
                                url: url,
                                headers: headers,
                                enabled: true
                            });
                            resetMcpForm();
                            mcpForm.style.display = 'none';
                        });
                        document.getElementById('mcpSettingsList').addEventListener('click', function(e) {
                            const rem = e.target.closest('[data-mcp-remove]');
                            if (rem) {
                                vscode.postMessage({ type: 'removeMcpServer', id: rem.getAttribute('data-mcp-remove') });
                                return;
                            }
                            const ret = e.target.closest('[data-mcp-retry]');
                            if (ret) {
                                vscode.postMessage({ type: 'retryMcpServer', id: ret.getAttribute('data-mcp-retry') });
                                return;
                            }
                            const ed = e.target.closest('[data-mcp-edit]');
                            if (ed) {
                                const id = ed.getAttribute('data-mcp-edit');
                                const found = mcpServersState.find(function(x) { return x.config.id === id; });
                                if (!found) return;
                                const c = found.config;
                                editingMcpId = c.id;
                                document.getElementById('mcpName').value = c.name || '';
                                mcpTransportEl.value = c.transport === 'http' ? 'http' : 'stdio';
                                document.getElementById('mcpCommand').value = c.command || '';
                                document.getElementById('mcpArgs').value = (c.args || []).join(' ');
                                document.getElementById('mcpUrl').value = c.url || '';
                                document.getElementById('mcpHeaders').value = c.headers ? JSON.stringify(c.headers) : '';
                                document.getElementById('saveMcpBtn').textContent = 'Save';
                                syncMcpTransportFields();
                                mcpForm.style.display = 'flex';
                            }
                        });
                        fileInput.addEventListener('change', function() {
                            const picked = Array.from(fileInput.files || []);
                            picked.forEach(function(f) {
                                if (f.type && f.type.indexOf('image/') === 0) {
                                    addImageFile(f);
                                } else {
                                    attachedFiles.push(f);
                                }
                            });
                            fileInput.value = '';
                            renderFileChips();
                        });
                        if (input) {
                            input.addEventListener('paste', function(e) {
                                const items = (e.clipboardData && e.clipboardData.items) ? Array.from(e.clipboardData.items) : [];
                                let handledImg = false;
                                items.forEach(function(item) {
                                    if (item.kind === 'file' && item.type && item.type.indexOf('image/') === 0) {
                                        const file = item.getAsFile();
                                        if (file) {
                                            addImageFile(file);
                                            handledImg = true;
                                        }
                                    }
                                });
                                if (handledImg) e.preventDefault();
                            });
                        }
                        // Drag & drop files, screenshots, or VS Code Explorer items anywhere onto the chat
                        const composerEl = document.querySelector('.composer');
                        let dragDepth = 0;
                        document.addEventListener('dragenter', function(e) {
                            e.preventDefault();
                            dragDepth += 1;
                            if (composerEl) composerEl.classList.add('drag-over');
                        });
                        document.addEventListener('dragover', function(e) {
                            e.preventDefault();
                            if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
                        });
                        document.addEventListener('dragleave', function(e) {
                            e.preventDefault();
                            dragDepth = Math.max(0, dragDepth - 1);
                            if (dragDepth === 0 && composerEl) composerEl.classList.remove('drag-over');
                        });
                        document.addEventListener('drop', function(e) {
                            e.preventDefault();
                            dragDepth = 0;
                            if (composerEl) composerEl.classList.remove('drag-over');
                            const dt = e.dataTransfer;
                            if (!dt) return;
                            const droppedFiles = dt.files ? Array.from(dt.files) : [];
                            if (droppedFiles.length) {
                                droppedFiles.forEach(function(f) {
                                    if (f.type && f.type.indexOf('image/') === 0) {
                                        addImageFile(f);
                                    } else {
                                        attachedFiles.push(f);
                                    }
                                });
                                renderFileChips();
                                if (input) input.focus();
                                return;
                            }
                            // VS Code Explorer drag provides text/uri-list
                            const uriList = dt.getData('text/uri-list') || dt.getData('text/plain') || '';
                            const uris = uriList.split(/\\r?\\n/).map(function(s) { return s.trim(); }).filter(function(s) { return s && s.indexOf('#') !== 0; });
                            if (uris.length && input) {
                                const refs = uris.map(function(u) {
                                    const decoded = decodeURIComponent(u.replace(/^file:\\/\\/\\/?/i, ''));
                                    const base = decoded.split(/[\\/]/).pop() || decoded;
                                    return '#' + 'file:' + base;
                                });
                                const cur = input.value || '';
                                const sep = cur && !cur.endsWith(' ') && !cur.endsWith('\\n') ? ' ' : '';
                                input.value = cur + sep + refs.join(' ') + ' ';
                                autoResize(input);
                                input.focus();
                            }
                        });
                        document.getElementById('filePreview').addEventListener('click', function(e) {
                            if (e.target.closest('[data-rm-editor]')) {
                                editorCtxDismissed = true;
                                renderFileChips();
                                return;
                            }
                            const rmImg = e.target.closest('[data-rm-img]');
                            if (rmImg) {
                                attachedImages.splice(Number(rmImg.getAttribute('data-rm-img')), 1);
                                renderFileChips();
                                return;
                            }
                            const rm = e.target.closest('[data-rm-file]');
                            if (!rm) return;
                            attachedFiles.splice(Number(rm.getAttribute('data-rm-file')), 1);
                            renderFileChips();
                        });

                        document.getElementById('chatContainer').addEventListener('click', function(e) {
                            const openEl = e.target.closest('[data-open-file]');
                            if (openEl) {
                                vscode.postMessage({ type: 'openFile', path: openEl.getAttribute('data-open-file') });
                                return;
                            }
                            const undoEl = e.target.closest('[data-undo-edit]');
                            if (undoEl) {
                                vscode.postMessage({ type: 'undoEdit', editId: undoEl.getAttribute('data-undo-edit') });
                                return;
                            }
                            const permBtn = e.target.closest('[data-perm-choice]');
                            if (permBtn) {
                                const permId = permBtn.getAttribute('data-perm-id');
                                const permChoice = permBtn.getAttribute('data-perm-choice');
                                const permSession = getActiveSession();
                                const card = permSession.messages.find(function(m) { return m.type === 'permission' && m.id === permId; });
                                if (card && !card.choice) {
                                    card.choice = permChoice;
                                    persistWebviewState();
                                    renderMessages();
                                    vscode.postMessage({ type: 'permissionResponse', id: permId, choice: permChoice });
                                }
                                return;
                            }
                            const insertBtn = e.target.closest('[data-insert-code]');
                            if (insertBtn) {
                                const insBlock = insertBtn.closest('.code-block');
                                const insCode = insBlock ? insBlock.querySelector('code') : null;
                                if (insCode) {
                                    vscode.postMessage({
                                        type: 'insertCode',
                                        code: insCode.textContent || '',
                                        lang: insertBtn.getAttribute('data-lang') || ''
                                    });
                                }
                                return;
                            }
                            const codeBtn = e.target.closest('[data-copy-code]');
                            if (codeBtn) {
                                const codeEl = codeBtn.closest('.code-block').querySelector('code');
                                if (codeEl) copyText(codeEl.textContent || '', codeBtn);
                                return;
                            }
                            const msgBtn = e.target.closest('[data-copy-msg]');
                            if (msgBtn) {
                                const bodyEl = msgBtn.closest('.msg-ai').querySelector('.ai-body');
                                if (bodyEl) copyText(bodyEl.textContent || '', msgBtn);
                            }
                        });
                    }

                        let pendingTurnMeta = '';
                        window.addEventListener('message', function(event) {
                        const message = event.data;
                        if (message.type === 'thinking') {
                            showThinking(message.text || 'Thinking...');
                        } else if (message.type === 'tool_card') {
                            addToolCard(message);
                        } else if (message.type === 'permission_request') {
                            const permSession = getActiveSession();
                            permSession.messages.push({
                                type: 'permission',
                                id: message.id,
                                title: message.title,
                                label: message.label,
                                detail: message.detail,
                                options: Array.isArray(message.options) ? message.options : null,
                                choice: null
                            });
                            removeThinking();
                            persistWebviewState();
                            renderMessages();
                        } else if (message.type === 'undo_result') {
                            const session = getActiveSession();
                            for (let i = 0; i < session.messages.length; i++) {
                                if (session.messages[i].editId === message.editId && message.ok) {
                                    session.messages[i].reverted = true;
                                }
                            }
                            renderMessages();
                        } else if (message.type === 'workspaceFiles' && Array.isArray(message.files)) {
                            workspaceFilesCache = message.files;
                            const inp = document.getElementById('messageInput');
                            if (inp && inp.value && (inp.value.indexOf('#') !== -1 || inp.value.indexOf('@') !== -1)) {
                                updateSlashMenu(inp.value);
                            }
                        } else if (message.type === 'settingsData') {
                            fillSettings(message);
                        } else if (message.type === 'mcpServers') {
                            mcpServersState = Array.isArray(message.servers) ? message.servers : [];
                            renderMcpMenu();
                            renderMcpSettingsList();
                        } else if (message.type === 'customProviderKey') {
                            if (editingCpId && message.id === editingCpId) {
                                const inp = document.getElementById('cpApiKey');
                                if (inp) {
                                    inp.value = String(message.apiKey || '');
                                    inp.placeholder = 'API Key (optional for local servers like LM Studio)';
                                }
                            }
                        } else if (message.type === 'modelsList') {
                            availableModels = {
                                ollama: Array.isArray(message.ollama) ? message.ollama : [],
                                hasOpenAI: Boolean(message.hasOpenAI),
                                hasAnthropic: Boolean(message.hasAnthropic),
                                customProviders: Array.isArray(message.customProviders) ? message.customProviders : []
                            };
                            if (selectedProvider === 'ollama' && !selectedModel && availableModels.ollama.length) {
                                selectedModel = message.preferredModel && availableModels.ollama.includes(message.preferredModel)
                                    ? message.preferredModel
                                    : availableModels.ollama[0];
                            }
                            renderModelMenu();
                            requestEffort();
                        } else if (message.type === 'effortInfo') {
                            if (message.provider === selectedProvider && message.model === selectedModel) {
                                effortLevels = Array.isArray(message.levels) ? message.levels : [];
                                if (effortLevels.indexOf(selectedEffort) === -1) {
                                    selectedEffort = message.defaultLevel || effortLevels[0] || '';
                                }
                                updateEffortButton();
                            }
                        } else if (message.type === 'runPrompt' && message.text) {
                            const inputEl = document.getElementById('messageInput');
                            if (inputEl && !isRunning) {
                                inputEl.value = String(message.text);
                                sendCurrentMessage();
                            }
                        } else if (message.type === 'editorContext') {
                            const next = message.context || null;
                            const changed = JSON.stringify(next) !== JSON.stringify(editorCtx);
                            editorCtx = next;
                            if (changed) {
                                editorCtxDismissed = false;
                                renderFileChips();
                            }
                        } else if (message.type === 'token') {
                            // Live text from the model: stream it into the current AI bubble.
                            const thinkingRow = document.getElementById('thinkingRow');
                            if (thinkingRow) thinkingRow.remove();
                            const session = getActiveSession();
                            let last = session.messages[session.messages.length - 1];
                            if (!last || last.type !== 'ai' || !last.streaming) {
                                session.messages.push({ type: 'ai', text: '', streaming: true });
                                last = session.messages[session.messages.length - 1];
                            }
                            last.text += String(message.text || '');
                            scheduleRender();
                        } else if (message.type === 'commit_stream') {
                            const session = getActiveSession();
                            const last = session.messages[session.messages.length - 1];
                            if (last && last.type === 'ai' && last.streaming) {
                                last.streaming = false;
                                last.narration = true;
                                persistWebviewState();
                                renderMessages();
                            }
                        } else if (message.type === 'clear_stream') {
                            const session = getActiveSession();
                            const last = session.messages[session.messages.length - 1];
                            if (last && last.type === 'ai' && last.streaming) {
                                session.messages.pop();
                                renderMessages();
                            }
                        } else if (message.type === 'agent_cancelled') {
                            const session = getActiveSession();
                            session.messages.forEach(function(m) { m.streaming = false; });
                            removeThinking();
                        } else if (message.type === 'turn_meta') {
                            const s = Number(message.steps) || 1;
                            const d = Number(message.durationSec) || 1;
                            pendingTurnMeta = 'Completed ' + s + ' ' + (s === 1 ? 'step' : 'steps') + ' in ' + d + 's';
                        } else if (message.type === 'complete_response') {
                            const session = getActiveSession();
                            const last = session.messages[session.messages.length - 1];
                            if (last && last.type === 'ai' && last.streaming) {
                                // Replace the streamed text with the final, authoritative reply.
                                session.messages.forEach(function(m) { m.streaming = false; });
                                last.text = message.text;
                                if (pendingTurnMeta) {
                                    last.meta = pendingTurnMeta;
                                    pendingTurnMeta = '';
                                }
                                persistWebviewState();
                                removeThinking();
                                renderMessages();
                            } else {
                                const meta = pendingTurnMeta;
                                pendingTurnMeta = '';
                                addMessage('ai', message.text, meta ? { meta: meta } : undefined);
                            }
                        } else if (message.type === 'response') {
                            addMessage('ai', message.text);
                        } else if (message.type === 'historyData') {
                            const hasSaved = (Array.isArray(message.sessions) && message.sessions.length > 0)
                                || (Array.isArray(message.history) && message.history.length > 0);
                            if (hasSaved) {
                                renderHistoryList(message.history, message.sessions);
                            } else {
                                renderHistoryList(getActiveSession().messages, []);
                            }
                        } else if (message.type === 'historyCleared') {
                            renderHistoryList([], []);
                        }
                    });

                    initUi();
                </script>
            </body>
            </html>`;
    }
}

function getNonce() {
    let text = '';
    const possible = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
    for (let i = 0; i < 32; i++) {
        text += possible.charAt(Math.floor(Math.random() * possible.length));
    }
    return text;
}
