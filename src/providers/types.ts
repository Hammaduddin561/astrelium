/**
 * Astrelium Multi-Provider LLM Types
 * Shared interfaces for all LLM providers
 */

export interface GenerateOptions {
    temperature?: number;
    topP?: number;
    maxTokens?: number;
    contextWindow?: number;
    stop?: string[];
    stream?: boolean;
}

export interface ProviderConfig {
    endpoint?: string;
    apiKey?: string;
    model?: string;
    organizationId?: string;
    customHeaders?: Record<string, string>;
}

export interface ConnectionTestResult {
    ok: boolean;
    error?: string;
    latencyMs?: number;
    providerName?: string;
    modelInfo?: string;
}

export interface ModelInfo {
    id: string;
    name: string;
    description?: string;
    contextLength?: number;
    isLocal?: boolean;
}

export interface LLMProvider {
    /** Unique provider identifier */
    readonly id: string;
    /** Human-readable provider name */
    readonly name: string;
    /** Whether this provider requires an API key */
    readonly requiresApiKey: boolean;
    /** Whether this provider runs locally */
    readonly isLocal: boolean;
    /** Default endpoint URL */
    readonly defaultEndpoint: string;
    /** Default model name */
    readonly defaultModel: string;

    /** Configure the provider with endpoint, API key, model, etc. */
    configure(config: ProviderConfig): void;

    /** Generate a response from the LLM */
    generateResponse(prompt: string, options?: GenerateOptions): Promise<string>;

    /** Test the connection to the provider */
    testConnection(): Promise<ConnectionTestResult>;

    /** List available models from this provider */
    listModels(): Promise<ModelInfo[]>;

    /** Get the currently configured model */
    getModel(): string;

    /** Get the currently configured endpoint */
    getEndpoint(): string;
}

/** Supported provider IDs */
export type ProviderId =
    | 'ollama'
    | 'lmstudio'
    | 'openai'
    | 'anthropic'
    | 'google'
    | 'mistral'
    | 'groq'
    | 'custom';

/** Provider display info for UI */
export const PROVIDER_INFO: Record<ProviderId, { name: string; description: string; requiresApiKey: boolean; isLocal: boolean }> = {
    ollama: { name: 'Ollama', description: 'Local LLM server', requiresApiKey: false, isLocal: true },
    lmstudio: { name: 'LM Studio', description: 'Local LLM server (OpenAI-compatible)', requiresApiKey: false, isLocal: true },
    openai: { name: 'OpenAI', description: 'GPT-4o, GPT-4o-mini, o1, etc.', requiresApiKey: true, isLocal: false },
    anthropic: { name: 'Anthropic', description: 'Claude Sonnet, Opus, Haiku', requiresApiKey: true, isLocal: false },
    google: { name: 'Google AI', description: 'Gemini 2.0 Flash, Pro, etc.', requiresApiKey: true, isLocal: false },
    mistral: { name: 'Mistral AI', description: 'Mistral Large, Medium, Small', requiresApiKey: true, isLocal: false },
    groq: { name: 'Groq', description: 'Ultra-fast inference (Llama, Mixtral)', requiresApiKey: true, isLocal: false },
    custom: { name: 'Custom (OpenAI-Compatible)', description: 'Any OpenAI-compatible API endpoint', requiresApiKey: false, isLocal: false },
};
