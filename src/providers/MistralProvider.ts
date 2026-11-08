/**
 * Mistral AI Provider — Mistral Large, Medium, Small
 * Uses OpenAI-compatible /v1/chat/completions endpoint
 */

import fetch from 'node-fetch';
import { LLMProvider, ProviderConfig, GenerateOptions, ConnectionTestResult, ModelInfo } from './types';

export class MistralProvider implements LLMProvider {
    readonly id = 'mistral';
    readonly name = 'Mistral AI';
    readonly requiresApiKey = true;
    readonly isLocal = false;
    readonly defaultEndpoint = 'https://api.mistral.ai';
    readonly defaultModel = 'mistral-small-latest';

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
            throw new Error('Mistral API key is required. Set it via Astrelium Settings or VS Code Settings.');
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
            throw new Error(`Mistral error ${response.status}: ${errBody}`);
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
        if (!this.apiKey) {
            return [
                { id: 'mistral-large-latest', name: 'Mistral Large', description: 'Most capable' },
                { id: 'mistral-medium-latest', name: 'Mistral Medium', description: 'Balanced' },
                { id: 'mistral-small-latest', name: 'Mistral Small', description: 'Fast and efficient' },
                { id: 'codestral-latest', name: 'Codestral', description: 'Optimized for code' },
                { id: 'open-mistral-nemo', name: 'Mistral Nemo', description: 'Open-weight model' },
            ];
        }
        try {
            const res = await fetch(`${this.endpoint}/v1/models`, {
                method: 'GET',
                headers: { 'Authorization': `Bearer ${this.apiKey}` },
            });
            if (res.ok) {
                const data = (await res.json()) as any;
                return (data.data || []).map((m: any) => ({
                    id: m.id,
                    name: m.id,
                    description: `Owned by: ${m.owned_by || 'mistralai'}`,
                }));
            }
        } catch { /* ignore */ }
        return [];
    }

    getModel(): string { return this.model; }
    getEndpoint(): string { return this.endpoint; }
}
