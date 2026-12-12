import * as fs from 'fs';
import * as path from 'path';

/**
 * Global, cross-chat conversation memory.
 * Every user/assistant turn from every chat is stored once (in the extension's
 * global storage), so the agent can recall earlier chats from any workspace.
 */
export interface ConversationMemoryEntry {
    id: string;
    sessionId: string;
    workspace: string;
    role: 'user' | 'assistant';
    text: string;
    timestamp: number;
}

export interface ConversationMemoryHit {
    entry: ConversationMemoryEntry;
    score: number;
}

const FILE_NAME = 'conversation-memory.json';
const MAX_ENTRIES = 5000;
const MAX_TEXT_CHARS = 4000;
const STOP_WORDS = new Set([
    'the', 'and', 'for', 'with', 'that', 'this', 'what', 'when', 'where', 'which', 'who', 'how',
    'are', 'was', 'were', 'you', 'your', 'can', 'could', 'would', 'should', 'please', 'from',
    'have', 'has', 'had', 'into', 'about', 'there', 'their', 'then', 'than', 'also', 'just',
    'make', 'like', 'want', 'need', 'tell', 'show', 'give', 'does', 'did', 'not', 'but', 'all'
]);

function tokenize(text: string): string[] {
    const tokens = String(text || '').toLowerCase().match(/[a-z0-9_]{3,}/g) || [];
    return tokens.filter((t) => !STOP_WORDS.has(t));
}

export class ConversationMemory {
    private _entries: ConversationMemoryEntry[] | undefined;
    private readonly _file: string;

    constructor(storageDir: string) {
        this._file = path.join(storageDir, FILE_NAME);
    }

    private _load(): ConversationMemoryEntry[] {
        if (this._entries) return this._entries;
        try {
            const data = JSON.parse(fs.readFileSync(this._file, 'utf8'));
            this._entries = Array.isArray(data) ? data : [];
        } catch {
            this._entries = [];
        }
        return this._entries;
    }

    private _save(): void {
        try {
            fs.mkdirSync(path.dirname(this._file), { recursive: true });
            const tmp = `${this._file}.${process.pid}.tmp`;
            fs.writeFileSync(tmp, JSON.stringify(this._load()), 'utf8');
            fs.renameSync(tmp, this._file);
        } catch {
            // Memory is best-effort; never break a chat turn because of storage errors.
        }
    }

    public add(sessionId: string, workspace: string, role: 'user' | 'assistant', text: string): void {
        const clean = String(text || '').trim();
        if (!clean) return;
        const entries = this._load();
        entries.push({
            id: `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
            sessionId,
            workspace,
            role,
            text: clean.slice(0, MAX_TEXT_CHARS),
            timestamp: Date.now()
        });
        if (entries.length > MAX_ENTRIES) {
            entries.splice(0, entries.length - MAX_ENTRIES);
        }
        this._save();
    }

    /**
     * Ranks stored turns by term overlap with the query, with a small recency bonus.
     * Pass excludeSessionId to skip the chat that is currently open (its history is already in context).
     */
    public search(
        query: string,
        opts: { limit?: number; excludeSessionId?: string } = {}
    ): ConversationMemoryHit[] {
        const queryTerms = Array.from(new Set(tokenize(query)));
        if (!queryTerms.length) return [];
        const limit = opts.limit ?? 5;
        const now = Date.now();
        const hits: ConversationMemoryHit[] = [];

        for (const entry of this._load()) {
            if (opts.excludeSessionId && entry.sessionId === opts.excludeSessionId) continue;
            const entryTerms = new Set(tokenize(entry.text));
            let matched = 0;
            for (const term of queryTerms) {
                if (entryTerms.has(term)) matched += 1;
            }
            if (!matched) continue;
            const ageDays = (now - entry.timestamp) / 86_400_000;
            const recency = Math.max(0, 1 - ageDays / 60) * 0.5;
            const score = matched / Math.sqrt(queryTerms.length) + recency;
            hits.push({ entry, score });
        }

        return hits.sort((a, b) => b.score - a.score || b.entry.timestamp - a.entry.timestamp).slice(0, limit);
    }

    public formatHits(hits: ConversationMemoryHit[], maxCharsPerEntry = 400): string {
        return hits
            .map(({ entry }) => {
                const when = new Date(entry.timestamp).toISOString().slice(0, 16).replace('T', ' ');
                const who = entry.role === 'user' ? 'User' : 'Astrelium';
                const text = entry.text.length > maxCharsPerEntry
                    ? `${entry.text.slice(0, maxCharsPerEntry)}…`
                    : entry.text;
                return `- [${when}] ${who}: ${text.replace(/\s+/g, ' ')}`;
            })
            .join('\n');
    }
}
