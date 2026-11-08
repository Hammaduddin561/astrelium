/**
 * Anthropic Provider — Claude Sonnet, Opus, Haiku
 * Uses /v1/messages endpoint (Anthropic Messages API)
 */

import fetch from 'node-fetch';
import { LLMProvider, ProviderConfig, GenerateOptions, ConnectionTestResult, ModelInfo } from './types';

export class AnthropicProvider implements LLMProvider {
    readonly id = 'anthropic';
    readonly name = 'Anthropic';
    readonly requiresApiKey = true;
    readonly isLocal = false;
    readonly defaultEndpoint = 'https://api.anthropic.com';
    readonly defaultModel = 'claude-sonnet-4-20250514';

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
            throw new Error('Anthropic API key is required. Set it via Astrelium Settings or VS Code Settings.');
        }

        const response = await fetch(`${this.endpoint}/v1/messages`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'x-api-key': this.apiKey,
                'anthropic-version': '2023-06-01',
            },
            body: JSON.stringify({
                model: this.model,
                max_tokens: options?.maxTokens ?? 2000,
                messages: [{ role: 'user', content: prompt }],
                temperature: options?.temperature ?? 0.7,
                top_p: options?.topP ?? 0.8,
                ...(options?.stop ? { stop_sequences: options.stop } : {}),
            }),
        });

        if (!response.ok) {
            const errBody = await response.text();
            throw new Error(`Anthropic error ${response.status}: ${errBody}`);
        }

        const data = (await response.json()) as any;
        // Anthropic returns content as an array of blocks
        const textBlocks = (data.content || []).filter((b: any) => b.type === 'text');
        return textBlocks.map((b: any) => b.text).join('\n') || 'No response received';
    }

    async testConnection(): Promise<ConnectionTestResult> {
        if (!this.apiKey) {
            return { ok: false, error: 'API key not configured' };
        }
        const start = Date.now();
        try {
            // Anthropic doesn't have a /models endpoint, so we send a minimal request
            const res = await fetch(`${this.endpoint}/v1/messages`, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'x-api-key': this.apiKey,
                    'anthropic-version': '2023-06-01',
                },
                body: JSON.stringify({
                    model: this.model,
                    max_tokens: 10,
                    messages: [{ role: 'user', content: 'Hi' }],
                }),
            });
            if (res.ok) {
                return {
                    ok: true,
                    latencyMs: Date.now() - start,
                    providerName: this.name,
                    modelInfo: `Connected, using ${this.model}`,
                };
            }
            const errBody = await res.text();
            return { ok: false, error: `HTTP ${res.status}: ${errBody}` };
        } catch (error: any) {
            return { ok: false, error: error.message || 'Connection failed' };
        }
    }

    async listModels(): Promise<ModelInfo[]> {
        // Anthropic doesn't expose a models list API; return known models
        return [
            { id: 'claude-sonnet-4-20250514', name: 'Claude Sonnet 4', description: 'Best balance of speed and intelligence' },
            { id: 'claude-opus-4-20250514', name: 'Claude Opus 4', description: 'Most capable model' },
            { id: 'claude-haiku-4-20250514', name: 'Claude Haiku 4', description: 'Fastest and most affordable' },
            { id: 'claude-3-5-sonnet-20241022', name: 'Claude 3.5 Sonnet', description: 'Previous generation, very capable' },
            { id: 'claude-3-5-haiku-20241022', name: 'Claude 3.5 Haiku', description: 'Previous generation, fast' },
        ];
    }

    getModel(): string { return this.model; }
    getEndpoint(): string { return this.endpoint; }
}
