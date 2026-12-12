import * as fs from 'fs';
import * as http from 'http';
import * as path from 'path';
import { exec } from 'child_process';
import * as vscode from 'vscode';
import { ConversationMemory } from './memory/conversationMemory';
import { McpManager } from './mcp/mcpManager';

export interface AgentRuntimeOptions {
    /** Global cross-chat memory. Optional so the runtime still works standalone. */
    memory?: ConversationMemory;
    /** Returns workspace source evidence (memory index) for a query. */
    workspaceEvidence?: (query: string) => string;
    /** Optional MCP server manager for external tools. */
    mcp?: McpManager;
}

export interface AttachedImage {
    name: string;
    mimeType: string;
    base64: string;
}

export interface AgentMessage {
    role: 'system' | 'user' | 'assistant' | 'tool';
    content: string;
    images?: string[];
    imageAttachments?: AttachedImage[];
    tool_calls?: Array<{ function: { name: string; arguments: Record<string, any> } }>;
}

export interface ToolCardEvent {
    type: 'tool_card';
    kind: 'edit' | 'read' | 'search' | 'list' | 'command';
    label: string;
    target?: string;
    detail?: string;
    filePath?: string;
    editId?: string;
}

interface EditSnapshot {
    absPath: string;
    relPath: string;
    existed: boolean;
    previousContent: string;
}

const IGNORED_DIRS = new Set([
    'node_modules',
    '.git',
    'out',
    'dist',
    'build',
    '.next',
    '.vscode-test',
    '__pycache__'
]);

type ToolClass = 'read' | 'edit' | 'command';
export type PermissionChoice = 'allow' | 'always' | 'deny';

/** Requests that must be fulfilled with a tool call, not just described in text. */
const ACTION_INTENT = /\b(preview|browser|open\s+\S+\.html|run\s+(the\s+)?(app|project|server|calculator|it)|test\s+(the\s+)?(app|calculator|project|it)|start\s+(the\s+)?(app|server)|edit_file|change|create|write|rename|fix(es|ed|ing)?|update|add|remove|delete|implement|refactor|make|build|debug|improve|resolve|correct|modify|replace|generate|solve|apply|patch|wire|hook|connect|set\s?up|install)\b|kholo|chalao|dikhao|khol\s?do|test\s?karo|run\s?karo|banao|badlo|karo|thik|theek|sudhar|likh|hatao|bana|badal|dikkat|error\s+(fix|theek)/i;

const TOOL_CLASS: Record<string, ToolClass> = {
    list_files: 'read',
    read_file: 'read',
    search_files: 'read',
    search_memory: 'read',
    write_file: 'edit',
    edit_file: 'edit',
    run_command: 'command',
    open_preview: 'read'
};

const TOOLS_SCHEMA = [
    {
        type: 'function',
        function: {
            name: 'search_memory',
            description: 'Search memory of earlier chats (all chats, all sessions) and indexed workspace source. Use when the user refers to something discussed before or code you may have seen.',
            parameters: {
                type: 'object',
                required: ['query'],
                properties: {
                    query: { type: 'string', description: 'Keywords to search for' }
                }
            }
        }
    },
    {
        type: 'function',
        function: {
            name: 'list_files',
            description: 'List files and folders inside a workspace directory.',
            parameters: {
                type: 'object',
                properties: {
                    path: { type: 'string', description: 'Relative directory path inside workspace, default "."' }
                }
            }
        }
    },
    {
        type: 'function',
        function: {
            name: 'read_file',
            description: 'Read a text file from the workspace.',
            parameters: {
                type: 'object',
                required: ['path'],
                properties: {
                    path: { type: 'string', description: 'Relative file path inside workspace' },
                    start_line: { type: 'number', description: 'Optional 1-based start line' },
                    end_line: { type: 'number', description: 'Optional 1-based end line' }
                }
            }
        }
    },
    {
        type: 'function',
        function: {
            name: 'search_files',
            description: 'Search for a text string across workspace files.',
            parameters: {
                type: 'object',
                required: ['query'],
                properties: {
                    query: { type: 'string', description: 'Case-insensitive text to search for' },
                    path: { type: 'string', description: 'Optional relative subfolder to scope search' }
                }
            }
        }
    },
    {
        type: 'function',
        function: {
            name: 'write_file',
            description: 'Create a new file or overwrite an existing file in the workspace.',
            parameters: {
                type: 'object',
                required: ['path', 'content'],
                properties: {
                    path: { type: 'string', description: 'Relative file path inside workspace' },
                    content: { type: 'string', description: 'Complete file content' }
                }
            }
        }
    },
    {
        type: 'function',
        function: {
            name: 'edit_file',
            description: 'Replace an exact snippet of text inside an existing workspace file.',
            parameters: {
                type: 'object',
                required: ['path', 'old_text', 'new_text'],
                properties: {
                    path: { type: 'string', description: 'Relative file path inside workspace' },
                    old_text: { type: 'string', description: 'Exact existing text to replace' },
                    new_text: { type: 'string', description: 'Replacement text' }
                }
            }
        }
    },
    {
        type: 'function',
        function: {
            name: 'run_command',
            description: 'Run a shell command in the workspace root (e.g. build, test, node, npm, git). Set background=true to run a long-lived server in VS Code integrated terminal.',
            parameters: {
                type: 'object',
                required: ['command'],
                properties: {
                    command: { type: 'string', description: 'Shell command to execute' },
                    background: { type: 'boolean', description: 'Set true for dev servers or interactive commands to run in the VS Code terminal' }
                }
            }
        }
    },
    {
        type: 'function',
        function: {
            name: 'open_preview',
            description: 'Serve the workspace on a real local HTTP server and open an HTML file (e.g. index.html) in the user\'s web browser. Always use this to preview/test web apps instead of running start chrome.',
            parameters: {
                type: 'object',
                properties: {
                    path: { type: 'string', description: 'Relative HTML file path inside workspace, default "index.html"' }
                }
            }
        }
    }
];

export interface AstreliumSettings {
    defaultMode: 'agent' | 'ask';
    ollamaBaseUrl: string;
    ollamaModel: string;
    includeEditorContext: boolean;
    temperature: number;
    contextWindow: number;
    maxToolSteps: number;
    commandTimeoutSeconds: number;
    /** When true the agent works through multiple steps on its own. Edits and commands always ask first. */
    autonomous: boolean;
}

/** Reads the astrelium.* settings from VS Code, falling back to safe defaults. */
export function readSettings(): AstreliumSettings {
    const cfg = (vscode.workspace as any).getConfiguration?.('astrelium');
    const get = <T>(key: string, def: T): T => {
        const v = cfg?.get?.(key, def);
        return v === undefined || v === null ? def : (v as T);
    };
    return {
        defaultMode: get<'agent' | 'ask'>('defaultMode', 'agent'),
        ollamaBaseUrl: String(get('ollama.baseUrl', 'http://localhost:11434')).replace(/\/+$/, ''),
        ollamaModel: String(get('ollama.model', '')),
        includeEditorContext: get('includeEditorContext', true),
        temperature: Number(get('temperature', 0.2)),
        contextWindow: Number(get('contextWindow', 8192)),
        maxToolSteps: Number(get('maxToolSteps', 6)),
        commandTimeoutSeconds: Number(get('commandTimeoutSeconds', 20)),
        autonomous: Boolean(get('autonomous', false))
    };
}

export class AgentRuntime {
    private _undoStore = new Map<string, EditSnapshot>();
    private _sessions = new Map<string, AgentMessage[]>();
    /** Per-chat permission grants chosen via "Always allow in this chat". */
    private _grants = new Map<string, Set<ToolClass>>();
    private _activeController: AbortController | undefined;
    private _cachedModel: { name: string; checkedAt: number } | undefined;
    private _pendingPermissions = new Map<string, (choice: PermissionChoice) => void>();
    private _permissionCounter = 0;
    private _previewServer: http.Server | undefined;
    private _previewPort: number | undefined;
    private _previewRoot: string | undefined;
    private readonly _memory: ConversationMemory | undefined;
    private readonly _workspaceEvidence: ((query: string) => string) | undefined;
    private readonly _mcp: McpManager | undefined;

    constructor(options: AgentRuntimeOptions = {}) {
        this._memory = options.memory;
        this._workspaceEvidence = options.workspaceEvidence;
        this._mcp = options.mcp;
    }

    public cancelActive(): void {
        if (this._activeController) {
            this._activeController.abort();
            this._activeController = undefined;
        }
        // Unanswered permission cards count as denied when the turn is stopped.
        for (const resolve of this._pendingPermissions.values()) resolve('deny');
        this._pendingPermissions.clear();
    }

    public resetSession(sessionId: string): void {
        this._sessions.delete(sessionId);
        this._grants.delete(sessionId);
    }

    /**
     * Asks the user before a tool runs. Edits and commands always ask (unless the
     * user chose "Always allow in this chat"). Reads only ask when autonomy is off.
     */
    /** Called from the webview when the user clicks Allow / Always allow / Deny on a permission card. */
    public resolvePermission(id: string, choice: PermissionChoice): void {
        const resolve = this._pendingPermissions.get(id);
        if (resolve) {
            this._pendingPermissions.delete(id);
            resolve(choice);
        }
    }

    /** Shows the drafted plan and waits for "Approve & run" or "Cancel". */
    private async _requestPlanApproval(plan: string, onEvent: (event: any) => void): Promise<PermissionChoice> {
        const id = `perm_${Date.now()}_${++this._permissionCounter}`;
        return new Promise<PermissionChoice>((resolve) => {
            this._pendingPermissions.set(id, resolve);
            onEvent({
                type: 'permission_request',
                id,
                kind: 'plan',
                title: 'Approve this plan?',
                label: 'Astrelium will run these steps in this turn without asking again.',
                detail: plan,
                options: [
                    { id: 'allow', label: 'Approve & run' },
                    { id: 'deny', label: 'Cancel' }
                ]
            });
        });
    }

    private async _requestPermission(
        sessionId: string,
        name: string,
        args: Record<string, any>,
        autonomous: boolean,
        onEvent: (event: any) => void
    ): Promise<boolean> {
        if (autonomous) return true;
        const cls = TOOL_CLASS[name] || 'read';
        if (this._grants.get(sessionId)?.has(cls)) return true;

        const id = `perm_${Date.now()}_${++this._permissionCounter}`;
        const choice = await new Promise<PermissionChoice>((resolve) => {
            this._pendingPermissions.set(id, resolve);
            onEvent({
                type: 'permission_request',
                id,
                kind: cls,
                title:
                    cls === 'command'
                        ? 'Run a command'
                        : cls === 'edit'
                          ? 'Change files'
                          : 'Read workspace files',
                label: this._describeRunningTool(name, args),
                detail: this._describePermission(name, args)
            });
        });

        if (choice === 'always') {
            const set = this._grants.get(sessionId) ?? new Set<ToolClass>();
            set.add(cls);
            this._grants.set(sessionId, set);
            return true;
        }
        return choice === 'allow';
    }

    private _describePermission(name: string, args: Record<string, any>): string {
        const clip = (s: string, n = 400) => (s.length > n ? `${s.slice(0, n)}…` : s);
        switch (name) {
            case 'run_command':
                return `Command: ${clip(String(args.command || ''))}`;
            case 'write_file':
                return `Write file: ${String(args.path || '')}\n\n${clip(String(args.content || ''), 300)}`;
            case 'edit_file':
                return `Edit file: ${String(args.path || '')}\n\nReplace:\n${clip(String(args.old_text || ''), 200)}\n\nWith:\n${clip(String(args.new_text || ''), 200)}`;
            default:
                return this._describeRunningTool(name, args);
        }
    }

    public async undoEdit(editId: string): Promise<{ ok: boolean; relPath?: string; message: string }> {
        const snap = this._undoStore.get(editId);
        if (!snap) {
            return { ok: false, message: 'Undo snapshot not found or already reverted.' };
        }
        try {
            if (snap.existed) {
                fs.writeFileSync(snap.absPath, snap.previousContent, 'utf8');
            } else if (fs.existsSync(snap.absPath)) {
                fs.unlinkSync(snap.absPath);
            }
            this._undoStore.delete(editId);
            return { ok: true, relPath: snap.relPath, message: `Reverted ${snap.relPath}` };
        } catch (err) {
            return { ok: false, message: err instanceof Error ? err.message : String(err) };
        }
    }

    public async openWorkspaceFile(relPath: string): Promise<void> {
        const root = this._getWorkspaceRoot();
        if (!root) return;
        const abs = this._resolveSafe(root, relPath);
        if (!abs || !fs.existsSync(abs)) return;
        const doc = await vscode.workspace.openTextDocument(abs);
        await vscode.window.showTextDocument(doc, { preview: false });
    }

    public async listLocalModels(): Promise<string[]> {
        try {
            const res = await fetch(`${readSettings().ollamaBaseUrl}/api/tags`);
            if (!res.ok) return [];
            const data = (await res.json()) as { models?: Array<{ name?: string }> };
            const names = (data.models || [])
                .map((m) => m.name || '')
                .filter(Boolean)
                .filter((n) => !/embed|bge|minilm|e5/i.test(n));
            return names.sort((a, b) => {
                const aCoder = /coder|codellama|deepseek-coder|starcoder|codestral/i.test(a) ? 0 : 1;
                const bCoder = /coder|codellama|deepseek-coder|starcoder|codestral/i.test(b) ? 0 : 1;
                return aCoder - bCoder;
            });
        } catch {
            return [];
        }
    }

    public async detectLocalModel(): Promise<string> {
        const now = Date.now();
        if (this._cachedModel && now - this._cachedModel.checkedAt < 30_000) {
            return this._cachedModel.name;
        }
        const names = await this.listLocalModels();
        if (!names.length) {
            throw new Error('No local chat model found in Ollama. Start Ollama or choose another provider.');
        }
        const configured = readSettings().ollamaModel;
        const preferred = configured && names.includes(configured) ? configured : names[0];
        this._cachedModel = { name: preferred, checkedAt: now };
        return preferred;
    }

    private _ollamaCapsCache = new Map<string, { caps: string[]; at: number }>();

    private async _ollamaCapabilities(model: string): Promise<string[]> {
        const cached = this._ollamaCapsCache.get(model);
        if (cached && Date.now() - cached.at < 300_000) return cached.caps;
        let caps: string[] = [];
        try {
            const res = await fetch(`${readSettings().ollamaBaseUrl}/api/show`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ model })
            });
            if (res.ok) {
                const data = (await res.json()) as { capabilities?: string[] };
                caps = Array.isArray(data.capabilities) ? data.capabilities : [];
            }
        } catch {
            // Ollama offline: fall back to name heuristics below
        }
        this._ollamaCapsCache.set(model, { caps, at: Date.now() });
        return caps;
    }

    /**
     * Reasoning-effort levels that this exact model supports.
     * An empty list means the model has no effort control and the picker stays hidden.
     */
    public async getEffortInfo(
        provider: 'ollama' | 'openai' | 'anthropic',
        model: string
    ): Promise<{ levels: string[]; defaultLevel: string }> {
        const none = { levels: [] as string[], defaultLevel: '' };
        if (!model) return none;
        if (provider === 'openai') {
            if (/^gpt-5/i.test(model)) return { levels: ['minimal', 'low', 'medium', 'high'], defaultLevel: 'medium' };
            if (/^o[134](-|$)|kimi-k[23]|deepseek-r1|deepseek-reasoner|qwq|qwen3|reasoning|gpt-oss|thinking|glm-5|minimax-m3|step-5/i.test(model)) {
                return { levels: ['low', 'medium', 'high'], defaultLevel: 'medium' };
            }
            return none;
        }
        if (provider === 'anthropic') {
            if (/claude-3-7|claude-(sonnet|opus|haiku)-[4-9]|claude-[4-9]/i.test(model)) {
                return { levels: ['off', 'low', 'medium', 'high'], defaultLevel: 'off' };
            }
            return none;
        }
        // Ollama: trust the server's reported capabilities; use name heuristics only if it reports none.
        const caps = await this._ollamaCapabilities(model);
        const thinks = caps.includes('thinking') || (!caps.length && /gpt-oss|deepseek-r1|qwq|qwen3|magistral/i.test(model));
        if (!thinks) return none;
        if (/gpt-oss/i.test(model)) return { levels: ['low', 'medium', 'high'], defaultLevel: 'medium' };
        return { levels: ['off', 'on'], defaultLevel: 'on' };
    }

    /** Returns the requested effort only if this model actually supports it; otherwise the model default applies. */
    private async _resolveEffort(
        provider: 'ollama' | 'openai' | 'anthropic',
        model: string,
        requested?: string
    ): Promise<string | undefined> {
        if (!requested) return undefined;
        const info = await this.getEffortInfo(provider, model);
        return info.levels.includes(requested) ? requested : undefined;
    }

    public async runTurn(opts: {
        sessionId: string;
        userText: string;
        extraContext?: string;
        images?: AttachedImage[];
        mode?: 'agent' | 'ask';
        provider?: 'ollama' | 'openai' | 'anthropic';
        model?: string;
        effort?: string;
        apiKey?: string;
        baseUrl?: string;
        onEvent: (event: any) => void;
    }): Promise<string> {
        this.cancelActive();
        const controller = new AbortController();
        this._activeController = controller;

        const root = this._getWorkspaceRoot();
        const provider = opts.provider || 'ollama';
        const model =
            provider === 'ollama'
                ? opts.model || (await this.detectLocalModel())
                : opts.model || (provider === 'openai' ? 'gpt-4o-mini' : 'claude-3-7-sonnet-latest');
        const effort = await this._resolveEffort(provider, model, opts.effort);

        // Tell the model which provider/model it is running on, refreshed every turn (the model can change mid-chat).
        let modelLabel = `${model} (local Ollama)`;
        if (provider === 'openai' || provider === 'anthropic') {
            const vendor = provider === 'anthropic' ? 'Anthropic' : 'OpenAI';
            modelLabel = opts.baseUrl
                ? `${model} (served by ${(() => { try { return new URL(opts.baseUrl).host; } catch { return 'a custom OpenAI-compatible endpoint'; } })()})`
                : `${model} (${vendor} API)`;
        }

        let history = this._sessions.get(opts.sessionId);
        if (!history) {
            history = [{ role: 'system', content: this._buildSystemPrompt(root, modelLabel) }];
            this._sessions.set(opts.sessionId, history);
        } else if (history[0]?.role === 'system') {
            history[0].content = this._buildSystemPrompt(root, modelLabel);
        }

        const activeContext = this._getActiveEditorSnippet(root);
        // Recall relevant turns from OTHER chats automatically (current chat is already in history).
        const pastHits = this._memory?.search(opts.userText, { limit: 4, excludeSessionId: opts.sessionId }) ?? [];
        const pastBlock = pastHits.length && this._memory
            ? `[Memory from earlier chats]\n${this._memory.formatHits(pastHits)}`
            : '';
        const combinedUser = [
            activeContext ? `[Active Editor]\n${activeContext}` : '',
            opts.extraContext ? `[Context]\n${opts.extraContext}` : '',
            pastBlock,
            opts.userText
        ]
            .filter(Boolean)
            .join('\n\n');

        const userMsg: AgentMessage = { role: 'user', content: combinedUser };
        if (opts.images && opts.images.length) {
            userMsg.images = opts.images.map((img) => img.base64);
            userMsg.imageAttachments = opts.images;
        }
        history.push(userMsg);
        this._memory?.add(opts.sessionId, root || '', 'user', opts.userText);
        // Keep history bounded so local context window stays sharp
        if (history.length > 22) {
            history = [history[0], ...history.slice(-20)];
            this._sessions.set(opts.sessionId, history);
        }

        const isAskMode = opts.mode === 'ask';
        const settings = readSettings();
        const MAX_STEPS = isAskMode ? 1 : Math.max(1, Math.min(12, settings.maxToolSteps));
        const seenCalls = new Set<string>();
        const turnStart = Date.now();
        let stepsRun = 0;
        let finalReply = '';
        let forceFinalAnswer = false;
        let nudged = false;
        // True once a real action (edit, command, preview) has run this turn.
        let actionDone = false;

        // Plan-first: when asking-mode is on and the user requested an action, draft a plan,
        // wait for one approval, then run all steps without per-action prompts.
        let planApproved = false;
        let stepLimit = MAX_STEPS;
        try {
            if (!isAskMode && !settings.autonomous && ACTION_INTENT.test(opts.userText)) {
                opts.onEvent({ type: 'thinking', text: 'Planning...' });
                const planStream = await this._chatStream({
                    provider,
                    apiKey: opts.apiKey,
                    baseUrl: opts.baseUrl,
                    model,
                    effort,
                    messages: [
                        ...history,
                        {
                            role: 'user',
                            content: 'Before acting, write a short numbered plan (max 8 lines) of the exact steps, files and commands you will use for the last request. Do not call any tools and do not write code yet.'
                        }
                    ],
                    numPredict: 512,
                    signal: controller.signal,
                    onToken: () => undefined
                });
                const planText = planStream.content.trim();
                if (planText) {
                    const approval = await this._requestPlanApproval(planText, opts.onEvent);
                    if (approval !== 'allow') {
                        finalReply = "Okay, I won't make any changes. Tell me what you want instead.";
                        history.push({ role: 'assistant', content: finalReply });
                        stepLimit = 0;
                    } else {
                        planApproved = true;
                    }
                }
            }

            for (let step = 0; step < stepLimit; step++) {
                stepsRun += 1;
                opts.onEvent({
                    type: 'thinking',
                    text: step === 0 ? 'Thinking...' : `Working on step ${step + 1}...`
                });

                const activeTools = isAskMode
                    ? undefined
                    : [...TOOLS_SCHEMA, ...(this._mcp ? this._mcp.getOpenAITools() : [])];
                const streamed = await this._chatStream({
                    provider,
                    apiKey: opts.apiKey,
                    baseUrl: opts.baseUrl,
                    model,
                    effort,
                    messages: history,
                    tools: activeTools,
                    numPredict: 4096,
                    signal: controller.signal,
                    onToken: (text) => opts.onEvent({ type: 'token', text })
                });
                const rawContent = streamed.content.trim();
                const parsedCalls = isAskMode ? [] : this._extractToolCalls(streamed.toolCalls, rawContent);

                if (!parsedCalls.length) {
                    // Guard: user asked for an action (preview/run/test in browser) but the model only
                    // described it. Nudge once so it actually calls the tool instead of telling the user to do it.
                    if (!isAskMode && !nudged && !actionDone && step < MAX_STEPS - 1 && ACTION_INTENT.test(opts.userText)) {
                        nudged = true;
                        opts.onEvent({ type: 'clear_stream' });
                        history.push({ role: 'assistant', content: rawContent || '' });
                        history.push({
                            role: 'user',
                            content: '[System note, not from the user] You did not call any tool, so nothing was changed. Act now: if you need to inspect a file first, call read_file; then apply the fix with edit_file (or write_file for new files). Use run_command or open_preview for running and previewing. Do not reply with just "Done", and do not ask the user to do it. If you truly cannot find the target, call search_files with a keyword from the request.'
                        });
                        continue;
                    }
                    finalReply = rawContent || 'Done.';
                    history.push({ role: 'assistant', content: finalReply });
                    break;
                }

                // Keep clean prose narration in chat between tool calls (like Cursor),
                // and only clear if the streamed text was raw JSON tool-call output.
                const isRawToolJson = !rawContent || /^\s*(\{|`)/.test(rawContent) || /\{\s*"name"\s*:/.test(rawContent);
                opts.onEvent({ type: isRawToolJson ? 'clear_stream' : 'commit_stream' });

                const freshCalls = parsedCalls.filter((c) => {
                    const key = `${c.name}:${JSON.stringify(c.args)}`;
                    if (seenCalls.has(key)) return false;
                    seenCalls.add(key);
                    return true;
                });

                if (!freshCalls.length) {
                    forceFinalAnswer = true;
                    break;
                }

                history.push({
                    role: 'assistant',
                    content: rawContent,
                    tool_calls: freshCalls.map((c) => ({ function: { name: c.name, arguments: c.args } }))
                });

                for (const call of freshCalls) {
                    opts.onEvent({
                        type: 'thinking',
                        text: this._describeRunningTool(call.name, call.args)
                    });
                    const allowed = await this._requestPermission(
                        opts.sessionId,
                        call.name,
                        call.args,
                        settings.autonomous || planApproved,
                        opts.onEvent
                    );
                    if (!allowed) {
                        history.push({
                            role: 'tool',
                            content: `The user denied permission for ${call.name}. Do not retry it. Briefly explain what you intended and ask how to proceed.`
                        });
                        continue;
                    }
                    // A failing tool must never kill the whole chat turn; report it to the model instead.
                    let output: string;
                    let card: ToolCardEvent | undefined;
                    try {
                        ({ output, card } = await this._executeTool(call.name, call.args, root));
                    } catch (toolErr) {
                        output = `Error: ${call.name} failed: ${toolErr instanceof Error ? toolErr.message : String(toolErr)}`;
                    }
                    if (TOOL_CLASS[call.name] === 'edit' || TOOL_CLASS[call.name] === 'command' || call.name === 'open_preview') {
                        actionDone = true;
                    }
                    if (card) opts.onEvent(card);
                    history.push({
                        role: 'tool',
                        content: output.slice(0, 6000)
                    });
                }

                if (step === MAX_STEPS - 1) {
                    forceFinalAnswer = true;
                }
            }

            if (forceFinalAnswer && !finalReply) {
                opts.onEvent({ type: 'thinking', text: 'Summarizing...' });
                const finalStream = await this._chatStream({
                    provider,
                    apiKey: opts.apiKey,
                    baseUrl: opts.baseUrl,
                    model,
                    effort,
                    messages: [
                        ...history,
                        {
                            role: 'user',
                            content: 'Give a concise, direct final answer based on the information and tool results above. Do not call any more tools.'
                        }
                    ],
                    numPredict: 1024,
                    signal: controller.signal,
                    onToken: (text) => opts.onEvent({ type: 'token', text })
                });
                finalReply = finalStream.content.trim();
                if (!finalReply) {
                    finalReply = 'Done.';
                }
                history.push({ role: 'assistant', content: finalReply });
            }
        } finally {
            if (this._activeController === controller) {
                this._activeController = undefined;
            }
        }

        if (finalReply) {
            this._memory?.add(opts.sessionId, root || '', 'assistant', finalReply);
        }
        const durationSec = Math.max(1, Math.round((Date.now() - turnStart) / 1000));
        opts.onEvent({ type: 'turn_meta', steps: Math.max(1, stepsRun), durationSec });
        return finalReply;
    }

    /**
     * Streams a chat completion from Ollama token by token.
     * Text deltas go to onToken as they arrive (like Copilot's live replies),
     * but we hold back output that looks like a tool-call JSON so the user
     * never sees raw `{"name": ...}` blobs in the chat.
     */
    /**
     * Aborts a stream if the model stays silent for `idleMs`, so a stalled endpoint
     * (e.g. a NIM model that never answers) fails with a message instead of spinning forever.
     */
    private _guardStream(parent: AbortSignal, idleMs: number) {
        const ctrl = new AbortController();
        let timedOut = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const arm = () => {
            if (timer) clearTimeout(timer);
            timer = setTimeout(() => {
                timedOut = true;
                ctrl.abort();
            }, idleMs);
        };
        const onParentAbort = () => ctrl.abort();
        if (parent.aborted) ctrl.abort();
        else parent.addEventListener('abort', onParentAbort, { once: true });
        arm();
        return {
            signal: ctrl.signal,
            touch: arm,
            get timedOut() {
                return timedOut;
            },
            dispose: () => {
                if (timer) clearTimeout(timer);
                parent.removeEventListener('abort', onParentAbort);
            }
        };
    }

    private async _chatStream(opts: {
        provider?: 'ollama' | 'openai' | 'anthropic';
        apiKey?: string;
        baseUrl?: string;
        model: string;
        effort?: string;
        messages: any[];
        tools?: any[];
        numPredict: number;
        signal: AbortSignal;
        onToken: (text: string) => void;
        onActivity?: () => void;
    }): Promise<{ content: string; toolCalls: Array<{ function: { name: string; arguments: any } }> }> {
        const guard = this._guardStream(opts.signal, 180_000);
        const guarded = {
            ...opts,
            signal: guard.signal,
            onActivity: () => guard.touch(),
            onToken: (text: string) => {
                guard.touch();
                opts.onToken(text);
            }
        };
        try {
            const provider = opts.provider || 'ollama';
            if (provider === 'openai') return await this._chatStreamOpenAI(guarded);
            if (provider === 'anthropic') return await this._chatStreamAnthropic(guarded);
            return await this._chatStreamOllama(guarded);
        } catch (err) {
            if (guard.timedOut) {
                throw new Error("The model didn't respond for 3 minutes. Try again, or pick another model.");
            }
            throw err;
        } finally {
            guard.dispose();
        }
    }

    private async _chatStreamOllama(opts: {
        provider?: 'ollama' | 'openai' | 'anthropic';
        apiKey?: string;
        baseUrl?: string;
        model: string;
        effort?: string;
        messages: any[];
        tools?: any[];
        numPredict: number;
        signal: AbortSignal;
        onToken: (text: string) => void;
        onActivity?: () => void;
    }): Promise<{ content: string; toolCalls: Array<{ function: { name: string; arguments: any } }> }> {
        // Only send images on the latest user message so old images don't break later text turns
        const lastUserIdx = opts.messages.map((m) => m.role).lastIndexOf('user');
        const buildOllamaMessages = (includeImages: boolean) =>
            opts.messages.map((m, idx) => ({
                role: m.role,
                content: m.content,
                ...(includeImages && idx === lastUserIdx && m.images ? { images: m.images } : {}),
                ...(m.tool_calls ? { tool_calls: m.tool_calls } : {})
            }));
        // Effort -> Ollama `think`: gpt-oss takes a level string, other thinking models take a boolean.
        const ollamaThink: boolean | string | undefined =
            opts.effort === 'off' ? false : opts.effort === 'on' ? true : opts.effort || undefined;
        const sendOllama = (modelName: string, includeTools: boolean, includeImages: boolean, includeThink = true) =>
            fetch(`${readSettings().ollamaBaseUrl}/api/chat`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                signal: opts.signal,
                body: JSON.stringify({
                    model: modelName,
                    messages: buildOllamaMessages(includeImages),
                    ...(includeTools && opts.tools ? { tools: opts.tools } : {}),
                    ...(includeThink && ollamaThink !== undefined ? { think: ollamaThink } : {}),
                    stream: true,
                    options: {
                        temperature: readSettings().temperature,
                        num_ctx: readSettings().contextWindow,
                        num_predict: opts.numPredict
                    }
                })
            });
        let res = await sendOllama(opts.model, true, true);
        if (res.status === 400) {
            const firstErr = await res.text().catch(() => '');
            if (ollamaThink !== undefined && /think/i.test(firstErr)) {
                // Model doesn't support the thinking option; retry with the model's default behavior.
                res = await sendOllama(opts.model, Boolean(opts.tools), true, false);
            } else if (/multimodal|image|vision/i.test(firstErr)) {
                // Selected Ollama model is text-only; auto-route image turns to an installed vision model if available.
                const locals = await this.listLocalModels();
                const visionModel = locals.find((n) => /gemma4|gemma3|llava|vision|vl|pixtral|minicpm-v|moondream|bakllava/i.test(n));
                if (visionModel && visionModel !== opts.model) {
                    res = await sendOllama(visionModel, false, true);
                } else {
                    res = await sendOllama(opts.model, Boolean(opts.tools), false);
                }
            } else if (/does not support tools|tool/i.test(firstErr) && opts.tools) {
                res = await sendOllama(opts.model, false, true);
            } else {
                throw new Error(`Ollama returned 400: ${firstErr.slice(0, 200) || res.statusText}`);
            }
        }
        if (!res.ok || !res.body) {
            const errBody = await res.text().catch(() => '');
            throw new Error(`Ollama returned ${res.status} (${errBody.slice(0, 200) || res.statusText})`);
        }

        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        let content = '';
        let emitted = 0;
        const toolCalls: Array<{ function: { name: string; arguments: any } }> = [];

        const handleLine = (line: string) => {
            if (!line.trim()) return;
            let chunk: any;
            try {
                chunk = JSON.parse(line);
            } catch {
                return;
            }
            const msg = chunk.message || {};
            if (Array.isArray(msg.tool_calls)) toolCalls.push(...msg.tool_calls);
            if (typeof msg.content === 'string' && msg.content) {
                content += msg.content;
                const looksLikeToolJson = /^\s*(\{|`)/.test(content) || /\{\s*"name"\s*:/.test(content);
                if (!looksLikeToolJson && content.length > emitted) {
                    opts.onToken(content.slice(emitted));
                    emitted = content.length;
                }
            }
        };

        while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            opts.onActivity?.();
            buffer += decoder.decode(value, { stream: true });
            let nl: number;
            while ((nl = buffer.indexOf('\n')) >= 0) {
                handleLine(buffer.slice(0, nl));
                buffer = buffer.slice(nl + 1);
            }
        }
        buffer += decoder.decode();
        if (buffer) handleLine(buffer);

        return { content, toolCalls };
    }

    private async _chatStreamOpenAI(opts: {
        apiKey?: string;
        baseUrl?: string;
        model: string;
        effort?: string;
        messages: any[];
        tools?: any[];
        numPredict: number;
        signal: AbortSignal;
        onToken: (text: string) => void;
        onActivity?: () => void;
    }): Promise<{ content: string; toolCalls: Array<{ function: { name: string; arguments: any } }> }> {
        const isCustom = Boolean(opts.baseUrl && opts.baseUrl.trim());
        if (!opts.apiKey && !isCustom) {
            throw new Error('OpenAI API key is not set. Click the model picker → Set OpenAI API Key.');
        }
        const openaiMessages = opts.messages.map((m) => {
            if (m.role === 'tool') return { role: 'user', content: `[Tool Result]\n${m.content}` };
            if (m.role === 'user' && Array.isArray(m.imageAttachments) && m.imageAttachments.length) {
                return {
                    role: 'user',
                    content: [
                        { type: 'text', text: m.content || '' },
                        ...m.imageAttachments.map((img: AttachedImage) => ({
                            type: 'image_url',
                            image_url: { url: `data:${img.mimeType || 'image/png'};base64,${img.base64}` }
                        }))
                    ]
                };
            }
            return { role: m.role, content: m.content || '' };
        });
        const endpoint = isCustom
            ? `${opts.baseUrl!.trim().replace(/\/+$/, '')}/chat/completions`
            : 'https://api.openai.com/v1/chat/completions';
        const headers: Record<string, string> = { 'Content-Type': 'application/json' };
        if (opts.apiKey) headers['Authorization'] = `Bearer ${opts.apiKey}`;
        const res = await fetch(endpoint, {
            method: 'POST',
            headers,
            signal: opts.signal,
            body: JSON.stringify({
                model: opts.model,
                messages: openaiMessages,
                ...(opts.tools ? { tools: opts.tools } : {}),
                stream: true,
                // Custom OpenAI-compatible providers (NVIDIA NIM, Groq, DeepSeek, LM Studio) expect max_tokens;
                // OpenAI reasoning models (o-series, gpt-5) require max_completion_tokens.
                ...(isCustom
                    ? { max_tokens: opts.numPredict, ...(opts.effort ? { reasoning_effort: opts.effort } : {}) }
                    : opts.effort
                        ? { reasoning_effort: opts.effort, max_completion_tokens: opts.numPredict + 8192 }
                        : { max_completion_tokens: opts.numPredict })
            })
        });
        if (!res.ok || !res.body) {
            const errText = await res.text().catch(() => res.statusText);
            throw new Error(`OpenAI API error (${res.status}): ${errText.slice(0, 200)}`);
        }
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        let content = '';
        const partialCalls = new Map<number, { name: string; arguments: string }>();

        const handleLine = (line: string) => {
            const trimmed = line.trim();
            if (!trimmed.startsWith('data:')) return;
            const payload = trimmed.slice(5).trim();
            if (!payload || payload === '[DONE]') return;
            let chunk: any;
            try { chunk = JSON.parse(payload); } catch { return; }
            const delta = chunk.choices?.[0]?.delta;
            if (!delta) return;
            if (typeof delta.content === 'string' && delta.content) {
                content += delta.content;
                opts.onToken(delta.content);
            }
            if (Array.isArray(delta.tool_calls)) {
                for (const tc of delta.tool_calls) {
                    const idx = typeof tc.index === 'number' ? tc.index : 0;
                    const entry = partialCalls.get(idx) || { name: '', arguments: '' };
                    if (tc.function?.name) entry.name += tc.function.name;
                    if (tc.function?.arguments) entry.arguments += tc.function.arguments;
                    partialCalls.set(idx, entry);
                }
            }
        };

        while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            opts.onActivity?.();
            buffer += decoder.decode(value, { stream: true });
            let nl: number;
            while ((nl = buffer.indexOf('\n')) >= 0) {
                handleLine(buffer.slice(0, nl));
                buffer = buffer.slice(nl + 1);
            }
        }
        const toolCalls = Array.from(partialCalls.values())
            .filter((c) => c.name)
            .map((c) => ({ function: { name: c.name, arguments: c.arguments } }));
        return { content, toolCalls };
    }

    private async _chatStreamAnthropic(opts: {
        apiKey?: string;
        model: string;
        effort?: string;
        messages: any[];
        numPredict: number;
        signal: AbortSignal;
        onToken: (text: string) => void;
        onActivity?: () => void;
    }): Promise<{ content: string; toolCalls: Array<{ function: { name: string; arguments: any } }> }> {
        if (!opts.apiKey) {
            throw new Error('Anthropic API key is not set. Click the model picker → Set Anthropic API Key.');
        }
        const systemMsg = opts.messages.find((m) => m.role === 'system')?.content || '';
        // Extended thinking budget per effort level (must be >= 1024 and below max_tokens).
        const thinkBudget: Record<string, number> = { low: 2048, medium: 8192, high: 16000 };
        const budget = opts.effort ? thinkBudget[opts.effort] : undefined;
        const chatMsgs = opts.messages
            .filter((m) => m.role !== 'system')
            .map((m) => {
                if (m.role === 'user' && Array.isArray(m.imageAttachments) && m.imageAttachments.length) {
                    return {
                        role: 'user',
                        content: [
                            ...m.imageAttachments.map((img: AttachedImage) => ({
                                type: 'image',
                                source: { type: 'base64', media_type: img.mimeType || 'image/png', data: img.base64 }
                            })),
                            { type: 'text', text: String(m.content || '') }
                        ]
                    };
                }
                return {
                    role: m.role === 'assistant' ? 'assistant' : 'user',
                    content: m.role === 'tool' ? `[Tool Result]\n${m.content}` : String(m.content || '')
                };
            });
        const res = await fetch('https://api.anthropic.com/v1/messages', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'x-api-key': opts.apiKey,
                'anthropic-version': '2023-06-01'
            },
            signal: opts.signal,
            body: JSON.stringify({
                model: opts.model,
                system: systemMsg,
                messages: chatMsgs,
                ...(budget ? { thinking: { type: 'enabled', budget_tokens: budget } } : {}),
                max_tokens: opts.numPredict + (budget || 0),
                stream: true
            })
        });
        if (!res.ok || !res.body) {
            const errText = await res.text().catch(() => res.statusText);
            throw new Error(`Anthropic API error (${res.status}): ${errText.slice(0, 200)}`);
        }
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        let content = '';

        const handleLine = (line: string) => {
            const trimmed = line.trim();
            if (!trimmed.startsWith('data:')) return;
            let chunk: any;
            try { chunk = JSON.parse(trimmed.slice(5).trim()); } catch { return; }
            if (chunk.type === 'content_block_delta' && chunk.delta?.type === 'text_delta' && chunk.delta.text) {
                content += chunk.delta.text;
                opts.onToken(chunk.delta.text);
            }
        };

        while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            opts.onActivity?.();
            buffer += decoder.decode(value, { stream: true });
            let nl: number;
            while ((nl = buffer.indexOf('\n')) >= 0) {
                handleLine(buffer.slice(0, nl));
                buffer = buffer.slice(nl + 1);
            }
        }
        return { content, toolCalls: [] };
    }

    private _buildSystemPrompt(root: string | undefined, modelLabel?: string): string {
        const osLabel = process.platform === 'win32' ? 'Windows (PowerShell)' : process.platform;
        return [
            'You are Astrelium Agent, a helpful, concise AI coding assistant running inside VS Code (similar to GitHub Copilot / Cursor).',
            modelLabel
                ? `Current active model for THIS turn: ${modelLabel}. If the user asks which model, LLM, or provider you are, ALWAYS answer with "${modelLabel}". Ignore any different model name mentioned in earlier chat turns or memory — the user may have switched models.`
                : '',
            `OS / Shell: ${osLabel}`,
            root ? `Workspace root: ${root}` : 'No workspace folder is currently open.',
            'Available tools: list_files, read_file, search_files, search_memory, write_file, edit_file, run_command, open_preview.',
            'You have memory of earlier chats and the indexed workspace. When the user refers to something discussed before, or to code you may have seen, call search_memory first.',
            'Rules:',
            '- Write naturally and concisely. Avoid em-dashes (—), en-dashes (–), and unnecessary dash symbols in prose; use plain periods, commas, or colons instead.',
            '- Before calling a tool, write one brief, natural sentence explaining what you are about to inspect, edit, or run (just like a teammate narrating progress in chat).',
            '- For greetings or simple questions (like "hi", or asking what workspace path is open), reply naturally and directly without calling any tools. You already know the Workspace root above.',
            '- For questions about files or code in the workspace, use list_files, search_files, or read_file to inspect before answering.',
            '- For code changes or creating apps/files: DO NOT just paste code blocks or step-by-step tutorials in chat. Immediately call write_file (for new files) or edit_file (after read_file for existing files) to create/update the real files in the workspace.',
            '- Quality: When building web apps or UIs, write complete, polished, modern code — use proper CSS Grid/Flexbox layouts, clean typography, dark/light styling, hover states, and all expected features/controls (never barebones unstyled HTML or single-column button stacks).',
            '- To preview or test an HTML/web app in the browser, ALWAYS call open_preview (never run "start chrome"). Only mention a localhost URL if a tool output returned that exact URL.',
            '- You HAVE full terminal/shell access via run_command. Commands run in the visible Astrelium terminal. Use it to run tests, check versions, install packages, or build. Never claim you lack terminal access.',
            '- Never invent files or scripts. Before running npm/node scripts, confirm package.json or the script file exists with list_files. Plain HTML/CSS/JS projects need no npm: preview them with open_preview.',
            '- Never repeat the same tool call with the same arguments. Once you have the answer, reply directly to the user.',
            '- After editing or running commands, give a short, clear summary of what changed.'
        ].join('\n');
    }

    private _extractToolCalls(
        nativeCalls: Array<{ function: { name: string; arguments: any } }> | undefined,
        content: string
    ): Array<{ name: string; args: Record<string, any> }> {
        const allowed = new Set(['list_files', 'read_file', 'search_files', 'search_memory', 'write_file', 'edit_file', 'run_command', 'open_preview']);
        if (Array.isArray(nativeCalls) && nativeCalls.length) {
            return nativeCalls
                .map((c) => {
                    const name = c?.function?.name || '';
                    let args = c?.function?.arguments || {};
                    if (typeof args === 'string') {
                        try { args = JSON.parse(args); } catch { args = {}; }
                    }
                    return { name, args };
                })
                .filter((c) => allowed.has(c.name));
        }

        // Fallback for models (like qwen2.5-coder) that emit JSON tool calls inside content
        // The model may wrap the JSON in a code fence, or put prose after it,
        // so scan the content for every balanced top-level {...} object.
        const found: Array<{ name: string; args: Record<string, any> }> = [];
        for (const candidate of this._findJsonObjects(content)) {
            try {
                const parsed = JSON.parse(candidate);
                if (parsed && typeof parsed.name === 'string' && allowed.has(parsed.name)) {
                    const args =
                        parsed.arguments && typeof parsed.arguments === 'object'
                            ? parsed.arguments
                            : parsed.parameters && typeof parsed.parameters === 'object'
                              ? parsed.parameters
                              : {};
                    found.push({ name: parsed.name, args });
                }
            } catch {
                // Not a tool JSON object; ignore this candidate
            }
        }
        return found;
    }

    private _findJsonObjects(text: string): string[] {
        const out: string[] = [];
        let depth = 0;
        let start = -1;
        let inString = false;
        let escaped = false;
        for (let i = 0; i < text.length; i++) {
            const ch = text[i];
            if (inString) {
                if (escaped) escaped = false;
                else if (ch === '\\') escaped = true;
                else if (ch === '"') inString = false;
                continue;
            }
            if (ch === '"') {
                inString = true;
            } else if (ch === '{') {
                if (depth === 0) start = i;
                depth++;
            } else if (ch === '}' && depth > 0) {
                depth--;
                if (depth === 0 && start >= 0) {
                    out.push(text.slice(start, i + 1));
                    start = -1;
                }
            }
        }
        return out;
    }

    private _describeRunningTool(name: string, args: Record<string, any>): string {
        switch (name) {
            case 'list_files':
                return `Listing ${args.path || '.'}...`;
            case 'read_file':
                return `Reading ${args.path || 'file'}...`;
            case 'search_files':
                return `Searching for "${args.query || ''}"...`;
            case 'search_memory':
                return `Searching memory for "${args.query || ''}"...`;
            case 'write_file':
            case 'edit_file':
                return `Editing ${args.path || 'file'}...`;
            case 'run_command':
                return `Running ${args.command || 'command'}...`;
            case 'open_preview':
                return `Opening preview for ${args.path || 'index.html'}...`;
            default:
                return `Running ${name}...`;
        }
    }

    private async _executeTool(
        name: string,
        args: Record<string, any>,
        root: string | undefined
    ): Promise<{ output: string; card?: ToolCardEvent }> {
        if (name.startsWith('mcp__')) {
            if (!this._mcp) return { output: 'Error: MCP manager is not available.' };
            try {
                const res = await this._mcp.callTool(name, args);
                return {
                    output: res.output,
                    card: {
                        type: 'tool_card',
                        kind: 'command',
                        label: `MCP (${res.serverName})`,
                        target: res.toolName,
                        detail: `${res.output.length} chars`
                    }
                };
            } catch (err: any) {
                return { output: `MCP Error: ${err?.message || String(err)}` };
            }
        }

        if (name === 'search_memory') {
            const query = String(args.query || '').trim();
            if (!query) return { output: 'Error: Empty memory query.' };
            const chatHits = this._memory?.search(query, { limit: 6 }) ?? [];
            const chatText = chatHits.length
                ? this._memory!.formatHits(chatHits, 600)
                : '(no matching earlier chats)';
            const workspaceText = this._workspaceEvidence?.(query) || '(no matching workspace source)';
            return {
                output: `Earlier chats:\n${chatText}\n\nWorkspace source:\n${workspaceText}`,
                card: {
                    type: 'tool_card',
                    kind: 'search',
                    label: 'Searched memory for',
                    target: query,
                    detail: `${chatHits.length} chat match${chatHits.length === 1 ? '' : 'es'}`
                }
            };
        }

        if (!root) {
            return { output: 'Error: No workspace folder is open in VS Code.' };
        }

        if (name === 'list_files') {
            const rel = String(args.path || '.');
            const abs = this._resolveSafe(root, rel);
            if (!abs || !fs.existsSync(abs)) {
                return { output: `Error: Directory not found: ${rel}` };
            }
            const entries = fs
                .readdirSync(abs, { withFileTypes: true })
                .filter((e) => !IGNORED_DIRS.has(e.name))
                .slice(0, 80)
                .map((e) => (e.isDirectory() ? `${e.name}/` : e.name));
            return {
                output: entries.join('\n') || '(empty directory)',
                card: {
                    type: 'tool_card',
                    kind: 'list',
                    label: 'Listed files in',
                    target: rel,
                    detail: `${entries.length} entries`
                }
            };
        }

        if (name === 'read_file') {
            const rel = String(args.path || '');
            const abs = this._resolveSafe(root, rel);
            if (!abs || !fs.existsSync(abs) || fs.statSync(abs).isDirectory()) {
                return { output: `Error: File not found: ${rel}` };
            }
            const lines = fs.readFileSync(abs, 'utf8').split(/\r?\n/);
            const start = Math.max(1, Number(args.start_line) || 1);
            const end = Math.min(lines.length, Number(args.end_line) || start + 180);
            const slice = lines
                .slice(start - 1, end)
                .map((line, i) => `${start + i}| ${line}`)
                .join('\n');
            return {
                output: `File: ${rel} (lines ${start}-${end} of ${lines.length})\n${slice}`,
                card: {
                    type: 'tool_card',
                    kind: 'read',
                    label: 'Read',
                    target: rel,
                    filePath: rel,
                    detail: `lines ${start}-${end}`
                }
            };
        }

        if (name === 'search_files') {
            const query = String(args.query || '').trim();
            if (!query) return { output: 'Error: Empty search query.' };
            const scopeRel = String(args.path || '.');
            const scopeAbs = this._resolveSafe(root, scopeRel);
            if (!scopeAbs || !fs.existsSync(scopeAbs)) {
                return { output: `Error: Path not found: ${scopeRel}` };
            }
            const hits: string[] = [];
            const needle = query.toLowerCase();
            const walk = (dir: string) => {
                if (hits.length >= 35) return;
                for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
                    if (hits.length >= 35) return;
                    if (IGNORED_DIRS.has(entry.name)) continue;
                    const full = path.join(dir, entry.name);
                    if (entry.isDirectory()) {
                        walk(full);
                    } else {
                        try {
                            const stat = fs.statSync(full);
                            if (stat.size > 250_000) continue;
                            const text = fs.readFileSync(full, 'utf8');
                            if (text.includes('\0')) continue;
                            const lines = text.split(/\r?\n/);
                            for (let i = 0; i < lines.length && hits.length < 35; i++) {
                                if (lines[i].toLowerCase().includes(needle)) {
                                    const r = path.relative(root, full).replace(/\\/g, '/');
                                    hits.push(`${r}:${i + 1}: ${lines[i].trim().slice(0, 120)}`);
                                }
                            }
                        } catch {
                            // skip unreadable files
                        }
                    }
                }
            };
            walk(scopeAbs);
            return {
                output: hits.length ? hits.join('\n') : `No matches found for "${query}".`,
                card: {
                    type: 'tool_card',
                    kind: 'search',
                    label: 'Searched',
                    target: query,
                    detail: `${hits.length} match${hits.length === 1 ? '' : 'es'}`
                }
            };
        }

        if (name === 'write_file') {
            const rel = String(args.path || '');
            const content = String(args.content ?? '');
            const abs = this._resolveSafe(root, rel);
            if (!abs) return { output: `Error: Invalid path outside workspace: ${rel}` };
            if (fs.existsSync(abs) && fs.statSync(abs).isDirectory()) {
                return { output: `Error: ${rel} is a directory, not a file. Use a file path inside it.` };
            }
            const existed = fs.existsSync(abs);
            const prev = existed ? fs.readFileSync(abs, 'utf8') : '';
            fs.mkdirSync(path.dirname(abs), { recursive: true });
            fs.writeFileSync(abs, content, 'utf8');
            const editId = `edit_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
            this._undoStore.set(editId, { absPath: abs, relPath: rel, existed, previousContent: prev });
            return {
                output: `Successfully wrote ${rel} (${content.length} bytes).`,
                card: {
                    type: 'tool_card',
                    kind: 'edit',
                    label: existed ? 'Accepted edits to' : 'Created',
                    target: rel,
                    filePath: rel,
                    editId
                }
            };
        }

        if (name === 'edit_file') {
            const rel = String(args.path || '');
            const oldText = String(args.old_text ?? '');
            const newText = String(args.new_text ?? '');
            const abs = this._resolveSafe(root, rel);
            if (!abs || !fs.existsSync(abs)) {
                return { output: `Error: File not found: ${rel}` };
            }
            if (fs.statSync(abs).isDirectory()) {
                return { output: `Error: ${rel} is a directory, not a file. Use a file path inside it.` };
            }
            const prev = fs.readFileSync(abs, 'utf8');
            if (!oldText || !prev.includes(oldText)) {
                return { output: `Error: old_text not found in ${rel}. Read the file first to get exact text.` };
            }
            const next = prev.replace(oldText, newText);
            fs.writeFileSync(abs, next, 'utf8');
            const editId = `edit_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
            this._undoStore.set(editId, { absPath: abs, relPath: rel, existed: true, previousContent: prev });
            return {
                output: `Successfully updated ${rel}.`,
                card: {
                    type: 'tool_card',
                    kind: 'edit',
                    label: 'Accepted edits to',
                    target: rel,
                    filePath: rel,
                    editId
                }
            };
        }

        if (name === 'run_command') {
            const command = String(args.command || '').trim();
            if (!command) return { output: 'Error: Empty command.' };
            // Local models often emit `start chrome index.html` or `start index.html` to preview web apps.
            // Intercept and serve via the real local HTTP preview server so the browser gets a working URL.
            const browserMatch = command.match(/^(?:start|open|xdg-open|cmd\s+\/c\s+start)\s+(?:chrome|msedge|firefox|brave)?\s*["']?([^\s"']+)["']?/i);
            if (browserMatch && !/^https?:\/\//i.test(browserMatch[1])) {
                let candidate = browserMatch[1].replace(/^\.[\\/]/, '');
                if (!candidate.endsWith('.html') && fs.existsSync(path.join(root, `${candidate}.html`))) {
                    candidate = `${candidate}.html`;
                }
                const abs = this._resolveSafe(root, candidate);
                if (abs && fs.existsSync(abs) && !fs.statSync(abs).isDirectory()) {
                    return this._executeTool('open_preview', { path: candidate }, root);
                }
            }
            if (args.background && typeof vscode.window.createTerminal === 'function') {
                const existing = (vscode.window.terminals || []).find((t) => t.name === 'Astrelium');
                const term = existing || vscode.window.createTerminal({ name: 'Astrelium', cwd: root });
                term.show(true);
                term.sendText(command, true);
                return {
                    output: `Started "${command}" in VS Code integrated terminal (Astrelium).`,
                    card: {
                        type: 'tool_card',
                        kind: 'command',
                        label: 'Started in terminal',
                        target: command,
                        detail: 'Astrelium terminal'
                    }
                };
            }
            // Prefer the visible Astrelium terminal (shell integration) so the user sees the run and the agent gets output.
            const viaTerminal = await this._runInTerminal(command, root, Math.max(5, readSettings().commandTimeoutSeconds) * 1000);
            const result = viaTerminal ?? await new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
                exec(
                    command,
                    {
                        cwd: root,
                        shell: process.platform === 'win32' ? 'powershell.exe' : undefined,
                        timeout: Math.max(5, readSettings().commandTimeoutSeconds) * 1000,
                        maxBuffer: 1024 * 512
                    },
                    (err, stdout, stderr) => {
                        resolve({
                            code: err ? (typeof (err as any).code === 'number' ? (err as any).code : 1) : 0,
                            stdout: String(stdout || '').trim(),
                            stderr: String(stderr || '').trim()
                        });
                    }
                );
            });
            const combined = [
                `Exit code: ${result.code}`,
                result.stdout ? `STDOUT:\n${result.stdout.slice(0, 3000)}` : '',
                result.stderr ? `STDERR:\n${result.stderr.slice(0, 1500)}` : ''
            ]
                .filter(Boolean)
                .join('\n');
            return {
                output: combined,
                card: {
                    type: 'tool_card',
                    kind: 'command',
                    label: result.code === 0 ? 'Ran' : 'Command failed',
                    target: command,
                    detail: `exit ${result.code}`
                }
            };
        }

        if (name === 'open_preview') {
            const rel = String(args.path || 'index.html').replace(/^\/+/, '');
            const abs = this._resolveSafe(root, rel);
            if (!abs || !fs.existsSync(abs) || fs.statSync(abs).isDirectory()) {
                return { output: `Error: File not found: ${rel}` };
            }
            const port = await this._ensurePreviewServer(root);
            const url = `http://127.0.0.1:${port}/${rel.replace(/\\/g, '/')}`;
            if (vscode.env && typeof vscode.env.openExternal === 'function') {
                await vscode.env.openExternal(vscode.Uri.parse(url));
            }
            return {
                output: `Preview server is running and opened in browser: ${url}`,
                card: {
                    type: 'tool_card',
                    kind: 'command',
                    label: 'Opened preview',
                    target: url,
                    detail: rel
                }
            };
        }

        return { output: `Unknown tool: ${name}` };
    }

    private async _ensurePreviewServer(root: string): Promise<number> {
        if (this._previewServer && this._previewPort && this._previewRoot === root) {
            return this._previewPort;
        }
        if (this._previewServer) {
            try { this._previewServer.close(); } catch { /* ignore */ }
            this._previewServer = undefined;
            this._previewPort = undefined;
        }
        const mime: Record<string, string> = {
            '.html': 'text/html; charset=utf-8',
            '.css': 'text/css; charset=utf-8',
            '.js': 'application/javascript; charset=utf-8',
            '.mjs': 'application/javascript; charset=utf-8',
            '.json': 'application/json; charset=utf-8',
            '.svg': 'image/svg+xml',
            '.png': 'image/png',
            '.jpg': 'image/jpeg',
            '.jpeg': 'image/jpeg',
            '.ico': 'image/x-icon'
        };
        const server = http.createServer((req, res) => {
            const urlPath = decodeURIComponent((req.url || '/').split('?')[0]);
            const rel = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '');
            const target = this._resolveSafe(root, rel);
            if (!target || !fs.existsSync(target) || fs.statSync(target).isDirectory()) {
                res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
                res.end('Not found');
                return;
            }
            const ext = path.extname(target).toLowerCase();
            res.writeHead(200, { 'Content-Type': mime[ext] || 'application/octet-stream' });
            fs.createReadStream(target).pipe(res);
        });
        await new Promise<void>((resolve, reject) => {
            server.once('error', reject);
            server.listen(0, '127.0.0.1', () => resolve());
        });
        const addr = server.address();
        const port = typeof addr === 'object' && addr ? addr.port : 8080;
        this._previewServer = server;
        this._previewPort = port;
        this._previewRoot = root;
        return port;
    }

    /**
     * Runs a command in the visible "Astrelium" terminal and captures its output via
     * VS Code shell integration. Returns undefined when shell integration is unavailable,
     * so the caller can fall back to a hidden exec.
     */
    private async _runInTerminal(
        command: string,
        root: string,
        timeoutMs: number
    ): Promise<{ code: number; stdout: string; stderr: string } | undefined> {
        if (typeof vscode.window.createTerminal !== 'function') return undefined;
        const existing = (vscode.window.terminals || []).find((t) => t.name === 'Astrelium');
        const term: any = existing || vscode.window.createTerminal({ name: 'Astrelium', cwd: root });
        term.show(true);
        // Shell integration activates a moment after a terminal starts.
        for (let i = 0; i < 40 && !term.shellIntegration; i++) {
            await new Promise((r) => setTimeout(r, 250));
        }
        const si: any = term.shellIntegration;
        if (!si || typeof si.executeCommand !== 'function' || typeof (vscode.window as any).onDidEndTerminalShellExecution !== 'function') {
            return undefined;
        }

        const execution: any = si.executeCommand(command);
        let output = '';
        const reading = (async () => {
            for await (const chunk of execution.read()) output += String(chunk);
        })().catch(() => undefined);

        let sub: vscode.Disposable | undefined;
        const ended = new Promise<number | undefined>((resolve) => {
            sub = (vscode.window as any).onDidEndTerminalShellExecution((e: any) => {
                if (e.execution === execution) resolve(e.exitCode);
            });
        });
        const timedOut = new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), timeoutMs));
        let exit: number | undefined | 'timeout';
        try {
            exit = await Promise.race([ended, timedOut]);
        } finally {
            sub?.dispose();
        }
        // Give trailing output a moment to flush.
        await Promise.race([reading, new Promise((r) => setTimeout(r, 500))]);

        const clean = output.replace(/\x1b\[[0-9;?]*[ -\/]*[@-~]/g, '').trim();
        if (exit === 'timeout') {
            return { code: -1, stdout: clean, stderr: 'Still running after the timeout. Check the Astrelium terminal.' };
        }
        return { code: typeof exit === 'number' ? exit : 0, stdout: clean, stderr: '' };
    }

    private _getWorkspaceRoot(): string | undefined {
        return vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    }

    private _resolveSafe(root: string, rel: string): string | undefined {
        const abs = path.resolve(root, rel);
        const normalizedRoot = path.resolve(root);
        if (abs !== normalizedRoot && !abs.startsWith(normalizedRoot + path.sep)) {
            return undefined;
        }
        return abs;
    }

    private _getActiveEditorSnippet(root: string | undefined): string {
        const editor = vscode.window.activeTextEditor;
        if (!editor) return '';
        const doc = editor.document;
        const filePath = root ? path.relative(root, doc.uri.fsPath).replace(/\\/g, '/') : doc.fileName;
        const sel = !editor.selection.isEmpty ? doc.getText(editor.selection).slice(0, 2000) : '';
        return sel ? `File: ${filePath}\nSelected:\n${sel}` : `File: ${filePath}`;
    }
}
