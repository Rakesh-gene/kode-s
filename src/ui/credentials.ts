import * as vscode from 'vscode';
import {
  credentialEnv,
  GATEWAY_SOURCE_NAMES,
  gatewayCredentialEnv,
  gatewayHost,
  keyInputMessage,
  normalizeKey,
  parseEnvironmentVariables,
  type GatewaySettings,
  type Provider,
  type ProviderSettings,
} from '../core/credentials';
import type { NetworkTarget } from '../core/network';
import type { Redactor } from '../core/redact';
import type { Ui } from './ui';

const SECRET_KEY = 'kodeS.anthropicApiKey';
const GATEWAY_TOKEN_KEY = 'kodeS.gatewayToken';

/** The Claude Code extension's `claudeCode.environmentVariables`, read fresh each time. */
export function claudeCodeVariables(): Record<string, string> {
  return parseEnvironmentVariables(vscode.workspace.getConfiguration('claudeCode').get('environmentVariables'));
}

function httpUrlError(v: string): string | undefined {
  try {
    if (/^https?:$/.test(new URL(v.trim()).protocol)) return undefined;
  } catch {
    // fall through
  }
  return 'Enter an http(s) address, for example https://llm-gateway.example.com';
}

/**
 * Reads and writes credentials. The API key and Kode-S's own gateway token live only in VS Code
 * SecretStorage. A gateway taken from the Claude Code extension is read from its settings each
 * time and never copied.
 */
export class CredentialService {
  private apiKey: string | undefined;
  private gatewayToken: string | undefined;
  private readonly changed = new vscode.EventEmitter<void>();
  readonly onDidChange = this.changed.event;

  constructor(
    private readonly secrets: vscode.SecretStorage,
    private readonly redactor: Redactor,
  ) {
    secrets.onDidChange(async (e) => {
      if (e.key === SECRET_KEY || e.key === GATEWAY_TOKEN_KEY) {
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
    const token = await this.secrets.get(GATEWAY_TOKEN_KEY);
    if (this.gatewayToken && this.gatewayToken !== token) this.redactor.removeSecret(this.gatewayToken);
    this.gatewayToken = token;
    this.redactor.addSecret(token);
  }

  settings(): ProviderSettings {
    const c = vscode.workspace.getConfiguration('kodeS');
    const provider = c.get<Provider>('provider', 'anthropic');
    return {
      provider,
      bedrockRegion: c.get<string>('bedrock.region') || undefined,
      vertexProjectId: c.get<string>('vertex.projectId') || undefined,
      vertexRegion: c.get<string>('vertex.region') || undefined,
      foundryResource: c.get<string>('foundry.resource') || undefined,
      gateway: provider === 'gateway' ? this.gatewaySettings() : undefined,
    };
  }

  private gatewaySettings(): GatewaySettings {
    const c = vscode.workspace.getConfiguration('kodeS');
    if (c.get<string>('gateway.source', 'claudeCode') !== 'kodeS') return { source: 'claudeCode', env: claudeCodeVariables() };
    const env = parseEnvironmentVariables(c.get('gateway.environmentVariables'));
    const url = c.get<string>('gateway.url')?.trim();
    if (url) env.ANTHROPIC_BASE_URL = url;
    if (this.gatewayToken) env[c.get<string>('gateway.auth', 'bearer') === 'x-api-key' ? 'ANTHROPIC_API_KEY' : 'ANTHROPIC_AUTH_TOKEN'] = this.gatewayToken;
    return { source: 'kodeS', env };
  }

  /** The variables for the agent's child process, or undefined when not connected. */
  env(): Record<string, string> | undefined {
    const env = credentialEnv(this.settings(), this.apiKey).env;
    // A gateway's token and extra headers come from settings: keep them out of logs and messages.
    if (env) {
      this.redactor.addSecret(env.ANTHROPIC_AUTH_TOKEN);
      this.redactor.addSecret(env.ANTHROPIC_API_KEY);
      for (const line of (env.ANTHROPIC_CUSTOM_HEADERS ?? '').split(/\r?\n/)) {
        const value = line.slice(line.indexOf(':') + 1).trim();
        if (line.includes(':') && value.length >= 8) this.redactor.addSecret(value);
      }
    }
    return env;
  }

  /** Where the runtime sends its calls: a gateway (and where it is set up), or Anthropic. */
  target(): NetworkTarget {
    const s = this.settings();
    const env = this.env();
    const host = gatewayHost(env) ?? gatewayHost(process.env as Record<string, string>);
    if (!host) return { host: 'api.anthropic.com' };
    const from = s.provider === 'gateway' && s.gateway ? GATEWAY_SOURCE_NAMES[s.gateway.source] : 'the ANTHROPIC_BASE_URL environment variable';
    return { host, gatewayFrom: from };
  }

  /** One line for the status bar: how Kode-S reaches Claude. */
  describe(): string {
    const s = this.settings();
    if (s.provider === 'gateway') {
      const t = this.target();
      return `Claude through the gateway ${t.host} (${s.gateway?.source === 'kodeS' ? 'Kode-S settings' : 'Claude Code extension settings'})`;
    }
    if (s.provider === 'anthropic') return 'Claude with your Anthropic API key';
    return `Claude through ${s.provider === 'bedrock' ? 'Amazon Bedrock' : s.provider === 'vertex' ? 'Google Vertex AI' : 'Microsoft Foundry'}`;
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

  /**
   * Replaces Kode-S's own gateway token. A gateway from the Claude Code extension's settings has
   * its token there, so this says where to change it instead.
   */
  async promptGatewayToken(ui: Ui): Promise<boolean> {
    const s = this.settings();
    if (s.gateway?.source !== 'kodeS') {
      const open = await ui.info(`Kode-S uses the gateway token from ${GATEWAY_SOURCE_NAMES.claudeCode}. Change it there; Kode-S reads it every time.`, 'Open Settings (JSON)');
      if (open) await vscode.commands.executeCommand('workbench.action.openSettingsJson');
      return false;
    }
    const token = await ui.inputBox({
      title: 'Update the gateway token',
      prompt: 'Paste the new token. It replaces the saved one and is stored only in VS Code secret storage. Press Escape to keep the saved token.',
      password: true,
      validateInput: (v) => (v.trim() ? undefined : 'Enter the token.'),
    });
    if (!token?.trim()) return false;
    await this.secrets.store(GATEWAY_TOKEN_KEY, normalizeKey(token));
    await this.load();
    this.changed.fire();
    return true;
  }

  /** Company gateway: the Claude Code extension's settings, or an address and token entered here. */
  private async connectGateway(ui: Ui): Promise<boolean> {
    const cc = claudeCodeVariables();
    const ccCheck = gatewayCredentialEnv({ source: 'claudeCode', env: cc });
    type Item = vscode.QuickPickItem & { id: 'claudeCode' | 'kodeS' };
    const items: Item[] = [];
    if (cc.ANTHROPIC_BASE_URL) {
      items.push({
        label: "Use the Claude Code extension's settings",
        description: `${gatewayHost(cc) ?? cc.ANTHROPIC_BASE_URL} · ${Object.keys(cc).sort().join(', ')}`,
        detail: ccCheck.missing ?? 'Read from claudeCode.environmentVariables every time, so a new token there applies here too.',
        id: 'claudeCode',
      });
    }
    items.push({ label: 'Enter the gateway address and token', description: 'The token is stored only in VS Code secret storage', id: 'kodeS' });
    const choice = items.length > 1 ? await ui.pick(items, { title: 'Company gateway', placeHolder: 'Which gateway settings should Kode-S use?' }) : items[0];
    if (!choice) return false;
    const cfg = vscode.workspace.getConfiguration('kodeS');
    const g = vscode.ConfigurationTarget.Global;
    if (choice.id === 'claudeCode') {
      if (ccCheck.missing) {
        void ui.warn(ccCheck.missing);
        return false;
      }
      await cfg.update('gateway.source', 'claudeCode', g);
    } else {
      const url = await ui.inputBox({
        title: 'Gateway address (ANTHROPIC_BASE_URL)',
        value: cfg.get<string>('gateway.url') || cc.ANTHROPIC_BASE_URL || process.env.ANTHROPIC_BASE_URL || '',
        placeHolder: 'https://llm-gateway.example.com',
        validateInput: httpUrlError,
      });
      if (!url || httpUrlError(url)) return false;
      const token = await ui.inputBox({
        title: 'Gateway token',
        prompt: 'The token or key your gateway gave you. It is stored only in VS Code secret storage.',
        password: true,
        validateInput: (v) => (v.trim() ? undefined : 'Enter the token.'),
      });
      if (!token?.trim()) return false;
      const auth = await ui.pick(
        [
          { label: 'Authorization: Bearer', description: 'Most gateways (ANTHROPIC_AUTH_TOKEN)', id: 'bearer' },
          { label: 'x-api-key', description: 'Gateways that take an Anthropic-style key (ANTHROPIC_API_KEY)', id: 'x-api-key' },
        ],
        { title: 'How does the gateway take the token?' },
      );
      if (!auth) return false;
      await this.secrets.store(GATEWAY_TOKEN_KEY, normalizeKey(token));
      await this.load();
      await cfg.update('gateway.url', url.trim(), g);
      await cfg.update('gateway.auth', auth.id, g);
      await cfg.update('gateway.source', 'kodeS', g);
    }
    await cfg.update('provider', 'gateway', g);
    this.changed.fire();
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
        { label: 'Company gateway', description: 'An LLM gateway your company runs (ANTHROPIC_BASE_URL), for example as the Claude Code extension is set up', id: 'gateway' as Provider },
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
      case 'gateway':
        return this.connectGateway(ui);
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
