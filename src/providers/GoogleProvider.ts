/**
 * Google AI Provider — Gemini 2.0 Flash, Pro, etc.
 * Uses the Google Generative AI REST API
 */

import fetch from 'node-fetch';
import { LLMProvider, ProviderConfig, GenerateOptions, ConnectionTestResult, ModelInfo } from './types';

export class GoogleProvider implements LLMProvider {
    readonly id = 'google';
    readonly name = 'Google AI';
    readonly requiresApiKey = true;
    readonly isLocal = false;
    readonly defaultEndpoint = 'https://generativelanguage.googleapis.com';
    readonly defaultModel = 'gemini-2.0-flash';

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
            throw new Error('Google AI API key is required. Set it via Astrelium Settings or VS Code Settings.');
        }

        const url = `${this.endpoint}/v1beta/models/${this.model}:generateContent?key=${this.apiKey}`;

        const response = await fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                contents: [{ parts: [{ text: prompt }] }],
                generationConfig: {
                    temperature: options?.temperature ?? 0.7,
                    topP: options?.topP ?? 0.8,
                    maxOutputTokens: options?.maxTokens ?? 2000,
                    ...(options?.stop ? { stopSequences: options.stop } : {}),
                },
            }),
        });

        if (!response.ok) {
            const errBody = await response.text();
            throw new Error(`Google AI error ${response.status}: ${errBody}`);
        }

        const data = (await response.json()) as any;
        const candidates = data.candidates || [];
        if (candidates.length > 0 && candidates[0].content?.parts) {
            return candidates[0].content.parts.map((p: any) => p.text).join('') || 'No response received';
        }
        return 'No response received';
    }

    async testConnection(): Promise<ConnectionTestResult> {
        if (!this.apiKey) {
            return { ok: false, error: 'API key not configured' };
        }
        const start = Date.now();
        try {
            const url = `${this.endpoint}/v1beta/models?key=${this.apiKey}`;
            const res = await fetch(url, { method: 'GET' });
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
            // Return known models without API call
            return [
                { id: 'gemini-2.0-flash', name: 'Gemini 2.0 Flash', description: 'Fast and efficient' },
                { id: 'gemini-2.0-flash-lite', name: 'Gemini 2.0 Flash Lite', description: 'Lightest model' },
                { id: 'gemini-1.5-pro', name: 'Gemini 1.5 Pro', description: 'Most capable' },
                { id: 'gemini-1.5-flash', name: 'Gemini 1.5 Flash', description: 'Balanced performance' },
            ];
        }
        try {
            const url = `${this.endpoint}/v1beta/models?key=${this.apiKey}`;
            const res = await fetch(url, { method: 'GET' });
            if (res.ok) {
                const data = (await res.json()) as any;
                return (data.models || [])
                    .filter((m: any) => m.name?.includes('gemini'))
                    .map((m: any) => ({
                        id: m.name?.replace('models/', '') || m.name,
                        name: m.displayName || m.name,
                        description: m.description || '',
                    }));
            }
        } catch { /* ignore */ }
        return [];
    }

    getModel(): string { return this.model; }
    getEndpoint(): string { return this.endpoint; }
}
