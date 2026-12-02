import * as vscode from 'vscode';
import { credentialEnv, keyInputMessage, normalizeKey, type Provider, type ProviderSettings } from '../core/credentials';
import type { Redactor } from '../core/redact';
import type { Ui } from './ui';

const SECRET_KEY = 'kodeS.anthropicApiKey';

/** Reads and writes credentials. The API key lives only in VS Code SecretStorage. */
export class CredentialService {
  private apiKey: string | undefined;
  private readonly changed = new vscode.EventEmitter<void>();
  readonly onDidChange = this.changed.event;

  constructor(
    private readonly secrets: vscode.SecretStorage,
    private readonly redactor: Redactor,
  ) {
    secrets.onDidChange(async (e) => {
      if (e.key === SECRET_KEY) {
        await this.load();
        this.changed.fire();
      }
    });
  }

  async load(): Promise<void> {
    const key = await this.secrets.get(SECRET_KEY);
    if (this.apiKey && this.apiKey !== key) this.redactor.removeSecret(this.apiKey);
    this.apiKey = key;
    this.redactor.addSecret(key);
  }

  settings(): ProviderSettings {
    const c = vscode.workspace.getConfiguration('kodeS');
    return {
      provider: c.get<Provider>('provider', 'anthropic'),
      bedrockRegion: c.get<string>('bedrock.region') || undefined,
      vertexProjectId: c.get<string>('vertex.projectId') || undefined,
      vertexRegion: c.get<string>('vertex.region') || undefined,
      foundryResource: c.get<string>('foundry.resource') || undefined,
    };
  }

  /** The variables for the agent's child process, or undefined when not connected. */
  env(): Record<string, string> | undefined {
    return credentialEnv(this.settings(), this.apiKey).env;
  }

  missingReason(): string | undefined {
    return credentialEnv(this.settings(), this.apiKey).missing;
  }

  isConnected(): boolean {
    return this.env() !== undefined;
  }

  hasApiKey(): boolean {
    return !!this.apiKey;
  }

  async setApiKey(key: string): Promise<void> {
    const trimmed = key.trim();
    if (!trimmed) throw new Error('The API key is empty.');
    this.redactor.addSecret(trimmed);
    await this.secrets.store(SECRET_KEY, trimmed);
    await vscode.workspace.getConfiguration('kodeS').update('provider', 'anthropic', vscode.ConfigurationTarget.Global);
    await this.load();
    this.changed.fire();
  }

  async removeApiKey(): Promise<void> {
    await this.secrets.delete(SECRET_KEY);
    await this.load();
    this.changed.fire();
  }

  /**
   * Asks for a key in the masked input and saves it, replacing any saved key. Returns true when
   * a key was saved; Escape or a blocked key leaves the saved key as it was.
   */
  async promptApiKey(ui: Ui): Promise<boolean> {
    const replacing = this.hasApiKey();
    const key = await ui.inputBox({
      title: replacing ? 'Update Anthropic API key' : 'Anthropic API key',
      prompt: replacing
        ? 'Paste the new API key. It replaces the saved key and is stored only in VS Code secret storage. Press Escape to keep the saved key.'
        : 'Paste your API key. It is stored only in VS Code secret storage.',
      password: true,
      placeHolder: 'sk-ant-…',
      // A plain string would be an error, which blocks Enter; an unfamiliar format is only a warning.
      validateInput: (v) => {
        const m = keyInputMessage(v);
        return m && { message: m.message, severity: m.severity === 'error' ? vscode.InputBoxValidationSeverity.Error : vscode.InputBoxValidationSeverity.Warning };
      },
    });
    if (!key || keyInputMessage(key)?.severity === 'error') return false;
    await this.setApiKey(normalizeKey(key));
    return true;
  }

  /** The Connect to Claude flow. Returns true when credentials were saved. */
  async connect(ui: Ui, preset?: { apiKey?: string }): Promise<boolean> {
    if (preset?.apiKey) {
      await this.setApiKey(preset.apiKey);
      return true;
    }
    const choice = await ui.pick(
      [
        { label: 'API key', description: this.hasApiKey() ? 'Replace the saved Anthropic API key' : 'An Anthropic API key from the Claude Console', id: 'anthropic' as Provider },
        { label: 'Amazon Bedrock', description: 'Preview, not yet verified: uses the AWS credentials already set up on this machine', id: 'bedrock' as Provider },
        { label: 'Google Vertex AI', description: 'Preview, not yet verified: uses Google Cloud application default credentials', id: 'vertex' as Provider },
        { label: 'Microsoft Foundry', description: 'Preview, not yet verified: uses the Azure credentials already set up on this machine', id: 'foundry' as Provider },
      ],
      { title: 'Connect to Claude', placeHolder: 'How should Kode-S reach Claude?' },
    );
    if (!choice) return false;
    const cfg = vscode.workspace.getConfiguration('kodeS');
    const g = vscode.ConfigurationTarget.Global;
    switch (choice.id) {
      case 'anthropic':
        return this.promptApiKey(ui);
      case 'bedrock': {
        const region = await ui.inputBox({ title: 'Amazon Bedrock region', value: this.settings().bedrockRegion ?? 'us-east-1' });
        if (!region) return false;
        await cfg.update('bedrock.region', region.trim(), g);
        break;
      }
      case 'vertex': {
        const project = await ui.inputBox({ title: 'Google Cloud project ID', value: this.settings().vertexProjectId ?? '' });
        if (!project) return false;
        const region = await ui.inputBox({ title: 'Vertex AI region', value: this.settings().vertexRegion ?? 'us-east5' });
        if (!region) return false;
        await cfg.update('vertex.projectId', project.trim(), g);
        await cfg.update('vertex.region', region.trim(), g);
        break;
      }
      case 'foundry': {
        const resource = await ui.inputBox({ title: 'Microsoft Foundry resource name', value: this.settings().foundryResource ?? '' });
        if (!resource) return false;
        await cfg.update('foundry.resource', resource.trim(), g);
        break;
      }
    }
    await cfg.update('provider', choice.id, g);
    this.changed.fire();
    return true;
  }
}
