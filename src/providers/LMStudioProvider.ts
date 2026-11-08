/**
 * LM Studio Provider — Local LLM via LM Studio
 * Uses OpenAI-compatible /v1/chat/completions endpoint
 */

import fetch from 'node-fetch';
import { LLMProvider, ProviderConfig, GenerateOptions, ConnectionTestResult, ModelInfo } from './types';

export class LMStudioProvider implements LLMProvider {
    readonly id = 'lmstudio';
    readonly name = 'LM Studio';
    readonly requiresApiKey = false;
    readonly isLocal = true;
    readonly defaultEndpoint = 'http://localhost:1234';
    readonly defaultModel = '';

    private endpoint: string;
    private model: string;

    constructor() {
        this.endpoint = this.defaultEndpoint;
        this.model = this.defaultModel;
    }

    configure(config: ProviderConfig): void {
        if (config.endpoint) { this.endpoint = config.endpoint.replace(/\/+$/, ''); }
        if (config.model) { this.model = config.model; }
    }

    async generateResponse(prompt: string, options?: GenerateOptions): Promise<string> {
        const modelToUse = this.model || (await this.getFirstAvailableModel());

        const response = await fetch(`${this.endpoint}/v1/chat/completions`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                model: modelToUse,
                messages: [{ role: 'user', content: prompt }],
                temperature: options?.temperature ?? 0.7,
                top_p: options?.topP ?? 0.8,
                max_tokens: options?.maxTokens ?? 2000,
                stream: false,
                ...(options?.stop ? { stop: options.stop } : {}),
            }),
        });

        if (!response.ok) {
            throw new Error(`LM Studio error ${response.status}: ${response.statusText}`);
        }

        const data = (await response.json()) as any;
        return data.choices?.[0]?.message?.content || 'No response received';
    }

    async testConnection(): Promise<ConnectionTestResult> {
        const start = Date.now();
        try {
            const res = await fetch(`${this.endpoint}/v1/models`, { method: 'GET' });
            if (res.ok) {
                const data = (await res.json()) as any;
                const models = (data.data || []).map((m: any) => m.id).join(', ');
                return {
                    ok: true,
                    latencyMs: Date.now() - start,
                    providerName: this.name,
                    modelInfo: models || 'No models loaded',
                };
            }
            return { ok: false, error: `HTTP ${res.status}: ${res.statusText}` };
        } catch (error: any) {
            return { ok: false, error: error.message || 'Connection failed' };
        }
    }

    async listModels(): Promise<ModelInfo[]> {
        try {
            const res = await fetch(`${this.endpoint}/v1/models`, { method: 'GET' });
            if (res.ok) {
                const data = (await res.json()) as any;
                return (data.data || []).map((m: any) => ({
                    id: m.id,
                    name: m.id,
                    description: 'LM Studio local model',
                    isLocal: true,
                }));
            }
        } catch { /* ignore */ }
        return [];
    }

    private async getFirstAvailableModel(): Promise<string> {
        const models = await this.listModels();
        return models.length > 0 ? models[0].id : 'default';
    }

    getModel(): string { return this.model; }
    getEndpoint(): string { return this.endpoint; }
}
