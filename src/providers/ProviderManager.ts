/**
 * ProviderManager — Central registry for all LLM providers
 * Handles provider selection, configuration, API key storage, and routing
 */

import * as vscode from 'vscode';
import { LLMProvider, ProviderId, ProviderConfig, GenerateOptions, ConnectionTestResult, ModelInfo, PROVIDER_INFO } from './types';
import { OllamaProvider } from './OllamaProvider';
import { LMStudioProvider } from './LMStudioProvider';
import { OpenAIProvider } from './OpenAIProvider';
import { AnthropicProvider } from './AnthropicProvider';
import { GoogleProvider } from './GoogleProvider';
import { MistralProvider } from './MistralProvider';
import { GroqProvider } from './GroqProvider';
import { CustomProvider } from './CustomProvider';

export class ProviderManager {
    private providers: Map<ProviderId, LLMProvider> = new Map();
    private activeProviderId: ProviderId = 'ollama';
    private secretStorage: vscode.SecretStorage;
    private onProviderChangeEmitter = new vscode.EventEmitter<ProviderId>();
    public readonly onProviderChange = this.onProviderChangeEmitter.event;

    constructor(private context: vscode.ExtensionContext) {
        this.secretStorage = context.secrets;
        this.registerAllProviders();
    }

    /** Initialize all providers and load configuration */
    async initialize(): Promise<void> {
        // Load active provider from settings
        const config = vscode.workspace.getConfiguration('astrelium');
        this.activeProviderId = (config.get<string>('provider') || 'ollama') as ProviderId;

        // Configure all providers from settings
        await this.configureAllProviders();

        // Listen for settings changes
        vscode.workspace.onDidChangeConfiguration(async (e) => {
            if (e.affectsConfiguration('astrelium')) {
                await this.configureAllProviders();
                const newProvider = vscode.workspace.getConfiguration('astrelium').get<string>('provider') as ProviderId;
                if (newProvider && newProvider !== this.activeProviderId) {
                    this.activeProviderId = newProvider;
                    this.onProviderChangeEmitter.fire(this.activeProviderId);
                }
            }
        });
    }

    private registerAllProviders(): void {
        this.providers.set('ollama', new OllamaProvider());
        this.providers.set('lmstudio', new LMStudioProvider());
        this.providers.set('openai', new OpenAIProvider());
        this.providers.set('anthropic', new AnthropicProvider());
        this.providers.set('google', new GoogleProvider());
        this.providers.set('mistral', new MistralProvider());
        this.providers.set('groq', new GroqProvider());
        this.providers.set('custom', new CustomProvider());
    }

    private async configureAllProviders(): Promise<void> {
        const config = vscode.workspace.getConfiguration('astrelium');

        // Configure each provider from VS Code settings + secrets
        for (const [id, provider] of this.providers) {
            const providerConfig: ProviderConfig = {};

            // Get endpoint from settings
            const endpoint = config.get<string>(`providers.${id}.endpoint`);
            if (endpoint) { providerConfig.endpoint = endpoint; }

            // Get model from settings (provider-specific or global)
            const model = config.get<string>(`providers.${id}.model`) || config.get<string>('modelName');
            if (model) { providerConfig.model = model; }

            // Get API key from SecretStorage first, fallback to settings
            const secretKey = await this.secretStorage.get(`astrelium.${id}.apiKey`);
            if (secretKey) {
                providerConfig.apiKey = secretKey;
            } else {
                const settingsKey = config.get<string>(`providers.${id}.apiKey`);
                if (settingsKey) { providerConfig.apiKey = settingsKey; }
            }

            provider.configure(providerConfig);
        }
    }

    // ─── Public API ──────────────────────────────────────────────

    /** Get the active provider */
    getActiveProvider(): LLMProvider {
        const provider = this.providers.get(this.activeProviderId);
        if (!provider) {
            // Fallback to Ollama
            return this.providers.get('ollama')!;
        }
        return provider;
    }

    /** Get provider by ID */
    getProvider(id: ProviderId): LLMProvider | undefined {
        return this.providers.get(id);
    }

    /** Get the active provider ID */
    getActiveProviderId(): ProviderId {
        return this.activeProviderId;
    }

    /** Set the active provider */
    async setActiveProvider(id: ProviderId): Promise<void> {
        if (!this.providers.has(id)) {
            throw new Error(`Unknown provider: ${id}`);
        }
        this.activeProviderId = id;
        await vscode.workspace.getConfiguration('astrelium').update('provider', id, vscode.ConfigurationTarget.Global);
        this.onProviderChangeEmitter.fire(id);
    }

    /** Generate response using the active provider */
    async generateResponse(prompt: string, options?: GenerateOptions): Promise<string> {
        const provider = this.getActiveProvider();
        return provider.generateResponse(prompt, options);
    }

    /** Test connection for the active provider */
    async testConnection(id?: ProviderId): Promise<ConnectionTestResult> {
        const provider = id ? this.providers.get(id) : this.getActiveProvider();
        if (!provider) {
            return { ok: false, error: 'Provider not found' };
        }
        return provider.testConnection();
    }

    /** List models for the active provider */
    async listModels(id?: ProviderId): Promise<ModelInfo[]> {
        const provider = id ? this.providers.get(id) : this.getActiveProvider();
        if (!provider) { return []; }
        return provider.listModels();
    }

    /** Store API key securely */
    async setApiKey(providerId: ProviderId, apiKey: string): Promise<void> {
        await this.secretStorage.store(`astrelium.${providerId}.apiKey`, apiKey);
        // Re-configure the provider
        const provider = this.providers.get(providerId);
        if (provider) {
            provider.configure({ apiKey });
        }
    }

    /** Delete stored API key */
    async deleteApiKey(providerId: ProviderId): Promise<void> {
        await this.secretStorage.delete(`astrelium.${providerId}.apiKey`);
        const provider = this.providers.get(providerId);
        if (provider) {
            provider.configure({ apiKey: '' });
        }
    }

    /** Check if API key is stored for a provider */
    async hasApiKey(providerId: ProviderId): Promise<boolean> {
        const key = await this.secretStorage.get(`astrelium.${providerId}.apiKey`);
        if (key) { return true; }
        const settingsKey = vscode.workspace.getConfiguration('astrelium').get<string>(`providers.${providerId}.apiKey`);
        return !!settingsKey;
    }

    /** Get all provider IDs */
    getAllProviderIds(): ProviderId[] {
        return Array.from(this.providers.keys()) as ProviderId[];
    }

    /** Get display info for all providers */
    getAllProviderInfo(): Array<{ id: ProviderId; name: string; description: string; requiresApiKey: boolean; isLocal: boolean; isActive: boolean }> {
        return this.getAllProviderIds().map(id => ({
            id,
            ...PROVIDER_INFO[id],
            isActive: id === this.activeProviderId,
        }));
    }

    /** Auto-detect available local providers */
    async detectLocalProviders(): Promise<ProviderId[]> {
        const available: ProviderId[] = [];

        // Check Ollama
        const ollamaResult = await this.testConnection('ollama');
        if (ollamaResult.ok) { available.push('ollama'); }

        // Check LM Studio
        const lmResult = await this.testConnection('lmstudio');
        if (lmResult.ok) { available.push('lmstudio'); }

        return available;
    }

    // ─── VS Code Commands ────────────────────────────────────────

    /** Register VS Code commands for provider management */
    registerCommands(): vscode.Disposable[] {
        return [
            vscode.commands.registerCommand('astrelium.selectProvider', () => this.showProviderPicker()),
            vscode.commands.registerCommand('astrelium.setApiKey', () => this.showApiKeyInput()),
            vscode.commands.registerCommand('astrelium.listModels', () => this.showModelPicker()),
            vscode.commands.registerCommand('astrelium.testConnection', () => this.showConnectionTest()),
        ];
    }

    private async showProviderPicker(): Promise<void> {
        const items = this.getAllProviderInfo().map(p => ({
            label: `${p.isActive ? '✅ ' : ''}${p.name}`,
            description: p.description,
            detail: `${p.isLocal ? '🖥️ Local' : '☁️ Cloud'}${p.requiresApiKey ? ' • API key required' : ''}`,
            id: p.id,
        }));

        const selected = await vscode.window.showQuickPick(items, {
            placeHolder: 'Select LLM provider',
            title: 'Astrelium: Select Provider',
        });

        if (selected) {
            await this.setActiveProvider(selected.id as ProviderId);
            vscode.window.showInformationMessage(`Astrelium: Switched to ${selected.label.replace('✅ ', '')}`);
        }
    }

    private async showApiKeyInput(): Promise<void> {
        const providerId = this.activeProviderId;
        const provider = this.getActiveProvider();

        if (!provider.requiresApiKey) {
            vscode.window.showInformationMessage(`${provider.name} doesn't require an API key (local provider).`);
            return;
        }

        const apiKey = await vscode.window.showInputBox({
            prompt: `Enter API key for ${provider.name}`,
            placeHolder: 'sk-...',
            password: true,
            title: `Astrelium: Set ${provider.name} API Key`,
        });

        if (apiKey) {
            await this.setApiKey(providerId, apiKey);
            vscode.window.showInformationMessage(`API key saved for ${provider.name}`);
        }
    }

    private async showModelPicker(): Promise<void> {
        const provider = this.getActiveProvider();

        const progressOptions = { location: vscode.ProgressLocation.Notification, title: 'Fetching models...' };
        const models = await vscode.window.withProgress(progressOptions, () => provider.listModels());

        if (models.length === 0) {
            vscode.window.showWarningMessage(`No models found for ${provider.name}. Is the service running?`);
            return;
        }

        const items = models.map(m => ({
            label: m.name,
            description: m.description || '',
            detail: m.id,
        }));

        const selected = await vscode.window.showQuickPick(items, {
            placeHolder: `Select model for ${provider.name}`,
            title: 'Astrelium: Select Model',
        });

        if (selected) {
            const config = vscode.workspace.getConfiguration('astrelium');
            await config.update(`providers.${this.activeProviderId}.model`, selected.detail, vscode.ConfigurationTarget.Global);
            provider.configure({ model: selected.detail });
            vscode.window.showInformationMessage(`Astrelium: Model set to ${selected.label}`);
        }
    }

    private async showConnectionTest(): Promise<void> {
        const provider = this.getActiveProvider();

        const result = await vscode.window.withProgress(
            { location: vscode.ProgressLocation.Notification, title: `Testing ${provider.name} connection...` },
            () => this.testConnection()
        );

        if (result.ok) {
            vscode.window.showInformationMessage(
                `✅ ${provider.name}: Connected (${result.latencyMs}ms)\n${result.modelInfo || ''}`
            );
        } else {
            vscode.window.showErrorMessage(
                `❌ ${provider.name}: ${result.error}`
            );
        }
    }
}
