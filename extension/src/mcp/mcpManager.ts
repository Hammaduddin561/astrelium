import * as cp from 'child_process';
import * as vscode from 'vscode';

export type McpTransport = 'stdio' | 'http';
export type McpServerStatus = 'disconnected' | 'connecting' | 'connected' | 'error';

export interface McpServerConfig {
    id: string;
    name: string;
    transport: McpTransport;
    command?: string;
    args?: string[];
    env?: Record<string, string>;
    url?: string;
    headers?: Record<string, string>;
    enabled: boolean;
}

export interface McpToolDef {
    name: string;
    description: string;
    inputSchema: Record<string, any>;
}

export interface McpServerState {
    config: McpServerConfig;
    status: McpServerStatus;
    error?: string;
    tools: McpToolDef[];
}

interface PendingReq {
    resolve: (v: any) => void;
    reject: (e: Error) => void;
    timer: NodeJS.Timeout;
}

interface ActiveConn {
    transport: McpTransport;
    proc?: cp.ChildProcess;
    buf?: string;
    nextId: number;
    pending: Map<number, PendingReq>;
    sessionId?: string;
    stderrTail?: string;
}

const STORAGE_KEY = 'astrelium.mcpServers';
const REQUEST_TIMEOUT_MS = 15000;

export class McpManager {
    private _context: vscode.ExtensionContext;
    private _configs: McpServerConfig[] = [];
    private _states = new Map<string, { status: McpServerStatus; error?: string; tools: McpToolDef[] }>();
    private _conns = new Map<string, ActiveConn>();
    private _listeners = new Set<() => void>();

    constructor(context: vscode.ExtensionContext) {
        this._context = context;
        this._configs = this._loadConfigs();
        for (const cfg of this._configs) {
            this._states.set(cfg.id, { status: 'disconnected', tools: [] });
        }
    }

    public onDidChange(cb: () => void): () => void {
        this._listeners.add(cb);
        return () => this._listeners.delete(cb);
    }

    private _notify(): void {
        for (const cb of this._listeners) {
            try { cb(); } catch { /* ignore */ }
        }
    }

    private _loadConfigs(): McpServerConfig[] {
        const raw = this._context.globalState.get<McpServerConfig[]>(STORAGE_KEY, []);
        return Array.isArray(raw) ? raw.filter(c => c && c.id && c.name) : [];
    }

    private async _saveConfigs(): Promise<void> {
        await this._context.globalState.update(STORAGE_KEY, this._configs);
    }

    public getServers(): McpServerState[] {
        return this._configs.map(config => {
            const st = this._states.get(config.id) || { status: 'disconnected' as McpServerStatus, tools: [] };
            return {
                config,
                status: st.status,
                error: st.error,
                tools: st.tools
            };
        });
    }

    public connectEnabled(): void {
        for (const cfg of this._configs) {
            if (cfg.enabled) {
                void this.connectServer(cfg.id);
            }
        }
    }

    public async saveServer(input: Omit<McpServerConfig, 'id'> & { id?: string }): Promise<McpServerConfig> {
        const id = (input.id && input.id.trim()) ||
            (input.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'mcp') + '-' + Date.now().toString(36).slice(-4);
        const cfg: McpServerConfig = {
            id,
            name: input.name.trim(),
            transport: input.transport === 'http' ? 'http' : 'stdio',
            command: input.command?.trim() || undefined,
            args: Array.isArray(input.args) ? input.args.filter(Boolean) : undefined,
            env: input.env && Object.keys(input.env).length ? input.env : undefined,
            url: input.url?.trim() || undefined,
            headers: input.headers && Object.keys(input.headers).length ? input.headers : undefined,
            enabled: input.enabled !== false
        };
        const idx = this._configs.findIndex(c => c.id === id);
        if (idx >= 0) {
            this.disconnectServer(id);
            this._configs[idx] = cfg;
        } else {
            this._configs.push(cfg);
        }
        this._states.set(id, { status: 'disconnected', tools: [] });
        await this._saveConfigs();
        this._notify();
        if (cfg.enabled) {
            void this.connectServer(id);
        }
        return cfg;
    }

    public async removeServer(id: string): Promise<void> {
        this.disconnectServer(id);
        this._configs = this._configs.filter(c => c.id !== id);
        this._states.delete(id);
        await this._saveConfigs();
        this._notify();
    }

    public async toggleServer(id: string, enabled: boolean): Promise<void> {
        const cfg = this._configs.find(c => c.id === id);
        if (!cfg) return;
        cfg.enabled = enabled;
        await this._saveConfigs();
        if (enabled) {
            void this.connectServer(id);
        } else {
            this.disconnectServer(id);
            this._states.set(id, { status: 'disconnected', tools: [] });
            this._notify();
        }
    }

    public async retryServer(id: string): Promise<void> {
        const cfg = this._configs.find(c => c.id === id);
        if (!cfg) return;
        cfg.enabled = true;
        await this._saveConfigs();
        await this.connectServer(id);
    }

    public disconnectServer(id: string): void {
        const conn = this._conns.get(id);
        if (!conn) return;
        this._conns.delete(id);
        for (const req of conn.pending.values()) {
            clearTimeout(req.timer);
            req.reject(new Error('MCP server disconnected'));
        }
        conn.pending.clear();
        if (conn.proc) {
            try { conn.proc.kill(); } catch { /* ignore */ }
        }
    }

    public async connectServer(id: string): Promise<void> {
        const cfg = this._configs.find(c => c.id === id);
        if (!cfg) return;
        this.disconnectServer(id);
        this._states.set(id, { status: 'connecting', tools: [] });
        this._notify();

        try {
            const conn: ActiveConn = {
                transport: cfg.transport,
                nextId: 1,
                pending: new Map(),
                buf: '',
                stderrTail: ''
            };

            if (cfg.transport === 'stdio') {
                if (!cfg.command) throw new Error('Command is required for stdio MCP server');
                const proc = cp.spawn(cfg.command, cfg.args || [], {
                    stdio: ['pipe', 'pipe', 'pipe'],
                    shell: process.platform === 'win32',
                    env: { ...process.env, ...(cfg.env || {}) }
                });
                conn.proc = proc;
                this._conns.set(id, conn);

                proc.stdout?.on('data', (chunk: Buffer) => {
                    conn.buf = (conn.buf || '') + chunk.toString('utf8');
                    let nl: number;
                    while ((nl = conn.buf.indexOf('\n')) !== -1) {
                        const line = conn.buf.slice(0, nl).trim();
                        conn.buf = conn.buf.slice(nl + 1);
                        if (!line) continue;
                        try {
                            const msg = JSON.parse(line);
                            if (msg && typeof msg.id === 'number' && conn.pending.has(msg.id)) {
                                const p = conn.pending.get(msg.id)!;
                                conn.pending.delete(msg.id);
                                clearTimeout(p.timer);
                                if (msg.error) {
                                    p.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
                                } else {
                                    p.resolve(msg.result);
                                }
                            }
                        } catch {
                            // Ignore non-JSON log lines on stdout
                        }
                    }
                });

                proc.stderr?.on('data', (chunk: Buffer) => {
                    conn.stderrTail = ((conn.stderrTail || '') + chunk.toString('utf8')).slice(-500);
                });

                proc.on('error', (err) => {
                    if (this._conns.get(id) !== conn) return;
                    this.disconnectServer(id);
                    this._states.set(id, { status: 'error', error: err.message, tools: [] });
                    this._notify();
                });

                proc.on('exit', (code) => {
                    if (this._conns.get(id) !== conn) return;
                    this.disconnectServer(id);
                    const detail = conn.stderrTail?.trim() || `Exited with code ${code}`;
                    this._states.set(id, { status: 'error', error: detail, tools: [] });
                    this._notify();
                });
            } else {
                if (!cfg.url) throw new Error('URL is required for HTTP MCP server');
                this._conns.set(id, conn);
            }

            // MCP initialize handshake
            await this._sendRequest(id, 'initialize', {
                protocolVersion: '2024-11-05',
                capabilities: {},
                clientInfo: { name: 'Astrelium', version: '0.1.0' }
            });
            await this._sendNotification(id, 'notifications/initialized', {});

            const listRes = await this._sendRequest(id, 'tools/list', {});
            const rawTools = Array.isArray(listRes?.tools) ? listRes.tools : [];
            const tools: McpToolDef[] = rawTools.map((t: any) => ({
                name: String(t.name || ''),
                description: String(t.description || ''),
                inputSchema: (t.inputSchema && typeof t.inputSchema === 'object')
                    ? t.inputSchema
                    : { type: 'object', properties: {} }
            })).filter((t: McpToolDef) => t.name);

            this._states.set(id, { status: 'connected', tools });
            this._notify();
        } catch (err: any) {
            this.disconnectServer(id);
            this._states.set(id, {
                status: 'error',
                error: err?.message || String(err),
                tools: []
            });
            this._notify();
        }
    }

    private async _sendRequest(serverId: string, method: string, params: any): Promise<any> {
        const cfg = this._configs.find(c => c.id === serverId);
        const conn = this._conns.get(serverId);
        if (!cfg || !conn) throw new Error('MCP server not connected');

        const id = conn.nextId++;
        const payload = { jsonrpc: '2.0', id, method, params };

        if (conn.transport === 'stdio') {
            if (!conn.proc?.stdin?.writable) throw new Error('MCP server stdin not writable');
            return await new Promise((resolve, reject) => {
                const timer = setTimeout(() => {
                    conn.pending.delete(id);
                    reject(new Error(`MCP request "${method}" timed out`));
                }, REQUEST_TIMEOUT_MS);
                conn.pending.set(id, { resolve, reject, timer });
                conn.proc!.stdin!.write(JSON.stringify(payload) + '\n');
            });
        }

        // HTTP / Streamable HTTP transport
        const headers: Record<string, string> = {
            'Content-Type': 'application/json',
            'Accept': 'application/json, text/event-stream',
            ...(cfg.headers || {})
        };
        if (conn.sessionId) headers['Mcp-Session-Id'] = conn.sessionId;

        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
        try {
            const res = await fetch(cfg.url!, {
                method: 'POST',
                headers,
                body: JSON.stringify(payload),
                signal: controller.signal
            });
            const sid = res.headers.get('mcp-session-id');
            if (sid) conn.sessionId = sid;
            if (!res.ok) {
                const txt = await res.text().catch(() => '');
                throw new Error(`HTTP ${res.status}: ${txt.slice(0, 200)}`);
            }
            const ct = res.headers.get('content-type') || '';
            const text = await res.text();
            let msg: any = null;
            if (ct.includes('text/event-stream')) {
                for (const line of text.split(/\r?\n/)) {
                    if (line.startsWith('data:')) {
                        const data = line.slice(5).trim();
                        if (!data || data === '[DONE]') continue;
                        try {
                            const parsed = JSON.parse(data);
                            if (parsed.id === id || parsed.result !== undefined || parsed.error !== undefined) {
                                msg = parsed;
                            }
                        } catch { /* ignore */ }
                    }
                }
            } else if (text.trim()) {
                msg = JSON.parse(text);
            }
            if (!msg) throw new Error('Empty JSON-RPC response from MCP server');
            if (msg.error) throw new Error(msg.error.message || JSON.stringify(msg.error));
            return msg.result;
        } finally {
            clearTimeout(timer);
        }
    }

    private async _sendNotification(serverId: string, method: string, params: any): Promise<void> {
        const cfg = this._configs.find(c => c.id === serverId);
        const conn = this._conns.get(serverId);
        if (!cfg || !conn) return;
        const payload = { jsonrpc: '2.0', method, params };
        if (conn.transport === 'stdio') {
            if (conn.proc?.stdin?.writable) {
                conn.proc.stdin.write(JSON.stringify(payload) + '\n');
            }
            return;
        }
        try {
            const headers: Record<string, string> = {
                'Content-Type': 'application/json',
                ...(cfg.headers || {})
            };
            if (conn.sessionId) headers['Mcp-Session-Id'] = conn.sessionId;
            await fetch(cfg.url!, {
                method: 'POST',
                headers,
                body: JSON.stringify(payload)
            });
        } catch {
            // Notifications are best-effort
        }
    }

    /** Returns OpenAI-style function tool schemas for all connected & enabled MCP servers. */
    public getOpenAITools(): any[] {
        const out: any[] = [];
        for (const cfg of this._configs) {
            if (!cfg.enabled) continue;
            const st = this._states.get(cfg.id);
            if (!st || st.status !== 'connected') continue;
            const safeServer = cfg.id.replace(/[^a-zA-Z0-9_-]/g, '_');
            for (const tool of st.tools) {
                const safeTool = tool.name.replace(/[^a-zA-Z0-9_-]/g, '_');
                out.push({
                    type: 'function',
                    function: {
                        name: `mcp__${safeServer}__${safeTool}`,
                        description: `[MCP: ${cfg.name}] ${tool.description || tool.name}`,
                        parameters: tool.inputSchema || { type: 'object', properties: {} }
                    }
                });
            }
        }
        return out;
    }

    /** Executes a namespaced MCP tool call (`mcp__<serverId>__<toolName>`). */
    public async callTool(namespacedName: string, args: Record<string, any>): Promise<{ output: string; serverName: string; toolName: string }> {
        const parts = namespacedName.split('__');
        if (parts.length < 3 || parts[0] !== 'mcp') {
            throw new Error(`Invalid MCP tool name: ${namespacedName}`);
        }
        const safeServer = parts[1];
        const safeTool = parts.slice(2).join('__');
        const cfg = this._configs.find(c => c.id.replace(/[^a-zA-Z0-9_-]/g, '_') === safeServer);
        if (!cfg) throw new Error(`MCP server not found for tool ${namespacedName}`);
        const st = this._states.get(cfg.id);
        if (!st || st.status !== 'connected') throw new Error(`MCP server "${cfg.name}" is not connected`);
        const tool = st.tools.find(t => t.name.replace(/[^a-zA-Z0-9_-]/g, '_') === safeTool) || { name: safeTool };

        const res = await this._sendRequest(cfg.id, 'tools/call', {
            name: tool.name,
            arguments: args || {}
        });

        let text = '';
        if (Array.isArray(res?.content)) {
            text = res.content.map((c: any) => {
                if (typeof c === 'string') return c;
                if (c?.type === 'text' && typeof c.text === 'string') return c.text;
                return JSON.stringify(c);
            }).join('\n');
        } else if (typeof res === 'string') {
            text = res;
        } else {
            text = JSON.stringify(res, null, 2);
        }
        if (res?.isError) {
            text = `MCP Tool Error: ${text}`;
        }
        return {
            output: text.slice(0, 12000) || '(empty MCP tool result)',
            serverName: cfg.name,
            toolName: tool.name
        };
    }

    public dispose(): void {
        for (const id of Array.from(this._conns.keys())) {
            this.disconnectServer(id);
        }
    }
}
