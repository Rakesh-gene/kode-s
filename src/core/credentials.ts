export type Provider = 'anthropic' | 'bedrock' | 'vertex' | 'foundry' | 'gateway';

/**
 * A company LLM gateway: the variables the Claude runtime gets, either the Claude Code
 * extension's `claudeCode.environmentVariables` (read each time, so they stay one source) or
 * Kode-S's own gateway settings.
 */
export interface GatewaySettings {
  source: 'claudeCode' | 'kodeS';
  env: Record<string, string>;
}

export interface ProviderSettings {
  provider: Provider;
  bedrockRegion?: string;
  vertexProjectId?: string;
  vertexRegion?: string;
  foundryResource?: string;
  gateway?: GatewaySettings;
}

export const GATEWAY_SOURCE_NAMES: Record<GatewaySettings['source'], string> = {
  claudeCode: "the Claude Code extension's settings (claudeCode.environmentVariables)",
  kodeS: "Kode-S's gateway settings",
};

/**
 * Variables a gateway setup must not hand the runtime: a Claude subscription sign-in (T4) or
 * another configuration folder, whose sign-ins the runtime would then use.
 */
const GATEWAY_BLOCKED = /^(CLAUDE_CODE_OAUTH\w*|CLAUDE_CONFIG_DIR)$/i;

/**
 * Reads `claudeCode.environmentVariables`: a list of `{ name, value }` (what the Claude Code
 * extension writes), or a plain `{ NAME: value }` object. Anything else is ignored.
 */
export function parseEnvironmentVariables(value: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  const add = (name: unknown, v: unknown) => {
    if (typeof name === 'string' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(name.trim()) && (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean')) out[name.trim()] = String(v);
  };
  if (Array.isArray(value)) for (const e of value) add((e as { name?: unknown })?.name, (e as { value?: unknown })?.value);
  else if (value && typeof value === 'object') for (const [k, v] of Object.entries(value)) add(k, v);
  return out;
}

/** The runtime's environment for a gateway, or what is missing. */
export function gatewayCredentialEnv(g: GatewaySettings | undefined): { env?: Record<string, string>; missing?: string } {
  if (!g) return { missing: 'No gateway is set up. Run "Kode-S: Connect to Claude" and choose Company gateway.' };
  const from = GATEWAY_SOURCE_NAMES[g.source];
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(g.env)) if (!GATEWAY_BLOCKED.test(k)) env[k] = v;
  const url = env.ANTHROPIC_BASE_URL?.trim();
  if (!url) return { missing: `The gateway address (ANTHROPIC_BASE_URL) is missing from ${from}.` };
  try {
    if (!/^https?:$/.test(new URL(url).protocol)) throw new Error();
  } catch {
    return { missing: `ANTHROPIC_BASE_URL in ${from} is not an http(s) address.` };
  }
  if (!env.ANTHROPIC_AUTH_TOKEN?.trim() && !env.ANTHROPIC_API_KEY?.trim()) return { missing: `There is no gateway token (ANTHROPIC_AUTH_TOKEN or ANTHROPIC_API_KEY) in ${from}.` };
  // The runtime's optional background requests (telemetry, update checks) would go straight to
  // Anthropic and wait on a network that only allows the gateway.
  return { env: { CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', ...env } };
}

/** The gateway's host, for messages. */
export function gatewayHost(credEnv: Record<string, string> | undefined): string | undefined {
  try {
    return credEnv?.ANTHROPIC_BASE_URL ? new URL(credEnv.ANTHROPIC_BASE_URL).host : undefined;
  } catch {
    return undefined;
  }
}

/**
 * A gateway names its models itself (ANTHROPIC_DEFAULT_OPUS_MODEL, …_SONNET_…, …_HAIKU_…).
 * An agent set to a Claude Opus, Sonnet or Haiku model gets the gateway's model of that family,
 * so kodespaces made before keep working. Other models are used as they are.
 */
export function mapModel(model: string, credEnv: Record<string, string> | undefined): string {
  if (!credEnv) return model;
  const family = /^(?:claude-.*?)?(opus|sonnet|haiku)\b/i.exec(model)?.[1];
  if (!family || !(/^claude-/i.test(model) || /^(opus|sonnet|haiku)$/i.test(model))) return model;
  return credEnv[`ANTHROPIC_DEFAULT_${family.toUpperCase()}_MODEL`]?.trim() || model;
}

/** Environment variables that select the provider; they go only into the agent's child process. */
const PROVIDER_VARS = [
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_VERTEX',
  'CLAUDE_CODE_USE_FOUNDRY',
  'AWS_REGION',
  'ANTHROPIC_VERTEX_PROJECT_ID',
  'CLOUD_ML_REGION',
  'ANTHROPIC_FOUNDRY_RESOURCE',
];

/** Returns `undefined` env plus a reason when the credentials are incomplete. */
export function credentialEnv(
  settings: ProviderSettings,
  apiKey: string | undefined,
): { env?: Record<string, string>; missing?: string } {
  switch (settings.provider) {
    case 'anthropic':
      if (!apiKey) return { missing: 'No API key is set. Run "Kode-S: Connect to Claude".' };
      return { env: { ANTHROPIC_API_KEY: apiKey } };
    case 'bedrock':
      if (!settings.bedrockRegion) return { missing: 'Set kodeS.bedrock.region for Amazon Bedrock.' };
      return { env: { CLAUDE_CODE_USE_BEDROCK: '1', AWS_REGION: settings.bedrockRegion } };
    case 'vertex':
      if (!settings.vertexProjectId || !settings.vertexRegion) return { missing: 'Set kodeS.vertex.projectId and kodeS.vertex.region for Google Vertex AI.' };
      return { env: { CLAUDE_CODE_USE_VERTEX: '1', ANTHROPIC_VERTEX_PROJECT_ID: settings.vertexProjectId, CLOUD_ML_REGION: settings.vertexRegion } };
    case 'foundry':
      if (!settings.foundryResource) return { missing: 'Set kodeS.foundry.resource for Microsoft Foundry.' };
      return { env: { CLAUDE_CODE_USE_FOUNDRY: '1', ANTHROPIC_FOUNDRY_RESOURCE: settings.foundryResource } };
    case 'gateway':
      return gatewayCredentialEnv(settings.gateway);
  }
}

/**
 * The runtime's own network settings: which certificates it trusts and the client certificate
 * for networks that require one. They select no sign-in, so they are kept.
 */
const CLAUDE_NETWORK_VARS = ['CLAUDE_CODE_CERT_STORE', 'CLAUDE_CODE_CLIENT_CERT', 'CLAUDE_CODE_CLIENT_KEY', 'CLAUDE_CODE_CLIENT_KEY_PASSPHRASE'];

const PROXY_VAR = /^(HTTPS?|ALL)_PROXY$/i;
const NO_PROXY_VAR = /^NO_PROXY$/i;

/**
 * The agent child process environment: the host's environment without any inherited provider
 * variables (so exactly one source is active) and without inherited Claude session variables
 * (VS Code may itself run inside a Claude session, whose sign-in must never be borrowed),
 * plus the network settings (see network.ts) and the active credentials. A gateway's own
 * proxy variables win over the network settings. Whoever sets a proxy, inherited proxy
 * variables in any case are dropped, so the runtime can't pick a different one.
 */
export function childEnv(base: NodeJS.ProcessEnv, credEnv: Record<string, string>, netEnv: Record<string, string> = {}): Record<string, string> {
  const credProxy = Object.keys(credEnv).some((k) => PROXY_VAR.test(k));
  const credNoProxy = Object.keys(credEnv).some((k) => NO_PROXY_VAR.test(k));
  const net: Record<string, string> = {};
  for (const [k, v] of Object.entries(netEnv)) if (!(credProxy && PROXY_VAR.test(k)) && !(credNoProxy && NO_PROXY_VAR.test(k))) net[k] = v;
  const setsProxy = credProxy || Object.keys(net).some((k) => PROXY_VAR.test(k));
  const setsNoProxy = credNoProxy || Object.keys(net).some((k) => NO_PROXY_VAR.test(k));
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(base)) {
    if (v === undefined) continue;
    const upper = k.toUpperCase();
    if (PROVIDER_VARS.includes(upper)) continue;
    if (upper.startsWith('CLAUDE') && !CLAUDE_NETWORK_VARS.includes(upper)) continue; // CLAUDECODE, CLAUDE_CODE_*, CLAUDE_CONFIG_DIR, …
    if (upper === 'ANTHROPIC_API_KEY' || upper === 'ANTHROPIC_AUTH_TOKEN') continue;
    if (setsProxy && PROXY_VAR.test(upper)) continue;
    if (setsNoProxy && NO_PROXY_VAR.test(upper)) continue;
    out[k] = v;
  }
  return { ...out, ...net, ...credEnv };
}

/**
 * Whether the sign-in the runtime reports is the one Kode-S gave it (T4). An API key must be
 * reported as such. With a gateway token (sent as a Bearer token, which the runtime reports as
 * no API key), any Claude sign-in or key helper of its own is refused.
 */
export function keySourceAllowed(credEnv: Record<string, string>, source: string | undefined): boolean {
  if (!source) return true;
  if (credEnv.ANTHROPIC_API_KEY) return source === 'ANTHROPIC_API_KEY';
  if (credEnv.ANTHROPIC_AUTH_TOKEN) return !['oauth', '/login managed key', 'apiKeyHelper', 'user', 'project', 'org', 'temporary'].includes(source);
  return true;
}

/** A pasted key without the spaces and line breaks copying can add. */
export function normalizeKey(key: string): string {
  return key.replace(/\s+/g, '');
}

export function looksLikeAnthropicKey(key: string): boolean {
  return /^sk-ant-[A-Za-z0-9_-]{20,}$/.test(normalizeKey(key));
}

/**
 * What the key input box says about a pasted key. An error blocks Enter; a warning does not, so
 * a key in a format Kode-S does not recognise can still be used (Connect checks it with the API).
 */
export function keyInputMessage(key: string): { message: string; severity: 'error' | 'warning' } | undefined {
  const k = normalizeKey(key);
  if (!k) return { message: 'Enter a key.', severity: 'error' };
  if (/^sk-ant-oat/i.test(k)) {
    return {
      message: 'This is a Claude subscription sign-in token (sk-ant-oat…), not an API key. Create an API key in the Claude Console (console.anthropic.com, API keys).',
      severity: 'error',
    };
  }
  if (!looksLikeAnthropicKey(k)) return { message: 'This does not look like an Anthropic API key (sk-ant-…). Press Enter to use it anyway.', severity: 'warning' };
  return undefined;
}
