/**
 * Custom Provider — Any OpenAI-compatible API endpoint
 * For self-hosted models, vLLM, text-generation-inference, LocalAI, etc.
 */

import fetch from 'node-fetch';
import { LLMProvider, ProviderConfig, GenerateOptions, ConnectionTestResult, ModelInfo } from './types';

export class CustomProvider implements LLMProvider {
    readonly id = 'custom';
    readonly name = 'Custom (OpenAI-Compatible)';
    readonly requiresApiKey = false;
    readonly isLocal = false;
    readonly defaultEndpoint = 'http://localhost:8000';
    readonly defaultModel = '';

    private endpoint: string;
    private model: string;
    private apiKey: string = '';
    private customHeaders: Record<string, string> = {};

    constructor() {
        this.endpoint = this.defaultEndpoint;
        this.model = this.defaultModel;
    }

    configure(config: ProviderConfig): void {
        if (config.endpoint) { this.endpoint = config.endpoint.replace(/\/+$/, ''); }
        if (config.model) { this.model = config.model; }
        if (config.apiKey) { this.apiKey = config.apiKey; }
        if (config.customHeaders) { this.customHeaders = config.customHeaders; }
    }

    async generateResponse(prompt: string, options?: GenerateOptions): Promise<string> {
        const headers: Record<string, string> = {
            'Content-Type': 'application/json',
            ...this.customHeaders,
        };
        if (this.apiKey) {
            headers['Authorization'] = `Bearer ${this.apiKey}`;
        }

        const modelToUse = this.model || (await this.getFirstAvailableModel());

        const response = await fetch(`${this.endpoint}/v1/chat/completions`, {
            method: 'POST',
            headers,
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
            const errBody = await response.text();
            throw new Error(`Custom provider error ${response.status}: ${errBody}`);
        }

        const data = (await response.json()) as any;
        return data.choices?.[0]?.message?.content || 'No response received';
    }

    async testConnection(): Promise<ConnectionTestResult> {
        const start = Date.now();
        try {
            const headers: Record<string, string> = { ...this.customHeaders };
            if (this.apiKey) {
                headers['Authorization'] = `Bearer ${this.apiKey}`;
            }

            const res = await fetch(`${this.endpoint}/v1/models`, {
                method: 'GET',
                headers,
            });
            if (res.ok) {
                const data = (await res.json()) as any;
                const models = (data.data || []).map((m: any) => m.id).join(', ');
                return {
                    ok: true,
                    latencyMs: Date.now() - start,
                    providerName: this.name,
                    modelInfo: models || `Connected to ${this.endpoint}`,
                };
            }
            return { ok: false, error: `HTTP ${res.status}: ${res.statusText}` };
        } catch (error: any) {
            return { ok: false, error: error.message || 'Connection failed' };
        }
    }

    async listModels(): Promise<ModelInfo[]> {
        try {
            const headers: Record<string, string> = { ...this.customHeaders };
            if (this.apiKey) {
                headers['Authorization'] = `Bearer ${this.apiKey}`;
            }

            const res = await fetch(`${this.endpoint}/v1/models`, {
                method: 'GET',
                headers,
            });
            if (res.ok) {
                const data = (await res.json()) as any;
                return (data.data || []).map((m: any) => ({
                    id: m.id,
                    name: m.id,
                    description: m.owned_by || 'Custom endpoint',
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
