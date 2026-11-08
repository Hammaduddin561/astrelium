/**
 * OpenAI Provider — GPT-4o, GPT-4o-mini, o1, etc.
 * Uses /v1/chat/completions endpoint
 */

import fetch from 'node-fetch';
import { LLMProvider, ProviderConfig, GenerateOptions, ConnectionTestResult, ModelInfo } from './types';

export class OpenAIProvider implements LLMProvider {
    readonly id = 'openai';
    readonly name = 'OpenAI';
    readonly requiresApiKey = true;
    readonly isLocal = false;
    readonly defaultEndpoint = 'https://api.openai.com';
    readonly defaultModel = 'gpt-4o-mini';

    private endpoint: string;
    private model: string;
    private apiKey: string = '';

    constructor() {
        this.endpoint = this.defaultEndpoint;
        this.model = this.defaultModel;
    }

    configure(config: ProviderConfig): void {
        if (config.endpoint) { this.endpoint = config.endpoint.replace(/\/+$/, ''); }
        if (config.model) { this.model = config.model; }
        if (config.apiKey) { this.apiKey = config.apiKey; }
    }

    async generateResponse(prompt: string, options?: GenerateOptions): Promise<string> {
        if (!this.apiKey) {
            throw new Error('OpenAI API key is required. Set it via Astrelium Settings or VS Code Settings.');
        }

        const response = await fetch(`${this.endpoint}/v1/chat/completions`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${this.apiKey}`,
            },
            body: JSON.stringify({
                model: this.model,
                messages: [{ role: 'user', content: prompt }],
                temperature: options?.temperature ?? 0.7,
                top_p: options?.topP ?? 0.8,
                max_tokens: options?.maxTokens ?? 2000,
                stream: false,
                ...(options?.stop ? { stop: options.stop } : {}),
            }),
        });

        if (!response.ok) {
            const errBody = await response.text();
            throw new Error(`OpenAI error ${response.status}: ${errBody}`);
        }

        const data = (await response.json()) as any;
        return data.choices?.[0]?.message?.content || 'No response received';
    }

    async testConnection(): Promise<ConnectionTestResult> {
        if (!this.apiKey) {
            return { ok: false, error: 'API key not configured' };
        }
        const start = Date.now();
        try {
            const res = await fetch(`${this.endpoint}/v1/models`, {
                method: 'GET',
                headers: { 'Authorization': `Bearer ${this.apiKey}` },
            });
            if (res.ok) {
                return {
                    ok: true,
                    latencyMs: Date.now() - start,
                    providerName: this.name,
                    modelInfo: `Connected, using ${this.model}`,
                };
            }
            return { ok: false, error: `HTTP ${res.status}: ${res.statusText}` };
        } catch (error: any) {
            return { ok: false, error: error.message || 'Connection failed' };
        }
    }

    async listModels(): Promise<ModelInfo[]> {
        if (!this.apiKey) { return []; }
        try {
            const res = await fetch(`${this.endpoint}/v1/models`, {
                method: 'GET',
                headers: { 'Authorization': `Bearer ${this.apiKey}` },
            });
            if (res.ok) {
                const data = (await res.json()) as any;
                return (data.data || [])
                    .filter((m: any) => m.id.startsWith('gpt-') || m.id.startsWith('o1') || m.id.startsWith('o3'))
                    .map((m: any) => ({
                        id: m.id,
                        name: m.id,
                        description: `Owned by: ${m.owned_by || 'openai'}`,
                    }));
            }
        } catch { /* ignore */ }
        return [];
    }

    getModel(): string { return this.model; }
    getEndpoint(): string { return this.endpoint; }
}
