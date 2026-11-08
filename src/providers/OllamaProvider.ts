/**
 * Ollama Provider — Local LLM via Ollama
 * Uses Ollama's native /api/generate endpoint
 */

import fetch from 'node-fetch';
import { LLMProvider, ProviderConfig, GenerateOptions, ConnectionTestResult, ModelInfo } from './types';

export class OllamaProvider implements LLMProvider {
    readonly id = 'ollama';
    readonly name = 'Ollama';
    readonly requiresApiKey = false;
    readonly isLocal = true;
    readonly defaultEndpoint = 'http://localhost:11434';
    readonly defaultModel = 'llama3.1:8b';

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
        const response = await fetch(`${this.endpoint}/api/generate`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                model: this.model,
                prompt: prompt,
                stream: false,
                options: {
                    temperature: options?.temperature ?? 0.7,
                    top_p: options?.topP ?? 0.8,
                    num_predict: options?.maxTokens ?? 2000,
                    num_ctx: options?.contextWindow ?? 2048,
                    ...(options?.stop ? { stop: options.stop } : {}),
                },
            }),
        });

        if (!response.ok) {
            throw new Error(`Ollama error ${response.status}: ${response.statusText}`);
        }

        const data = (await response.json()) as any;
        return data.response || 'No response received';
    }

    async testConnection(): Promise<ConnectionTestResult> {
        const start = Date.now();
        try {
            const res = await fetch(`${this.endpoint}/api/tags`, { method: 'GET' });
            if (res.ok) {
                const data = (await res.json()) as any;
                const models = (data.models || []).map((m: any) => m.name).join(', ');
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
            const res = await fetch(`${this.endpoint}/api/tags`, { method: 'GET' });
            if (res.ok) {
                const data = (await res.json()) as any;
                return (data.models || []).map((m: any) => ({
                    id: m.name,
                    name: m.name,
                    description: `Size: ${m.size ? Math.round(m.size / 1e9) + 'GB' : 'unknown'}`,
                    isLocal: true,
                }));
            }
        } catch { /* ignore */ }
        return [];
    }

    getModel(): string { return this.model; }
    getEndpoint(): string { return this.endpoint; }
}
