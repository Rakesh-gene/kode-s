export type Provider = 'anthropic' | 'bedrock' | 'vertex' | 'foundry';

export interface ProviderSettings {
  provider: Provider;
  bedrockRegion?: string;
  vertexProjectId?: string;
  vertexRegion?: string;
  foundryResource?: string;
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
  }
}

/**
 * The agent child process environment: the host's environment without any inherited provider
 * variables (so exactly one source is active) and without inherited Claude session variables
 * (VS Code may itself run inside a Claude session, whose sign-in must never be borrowed),
 * plus the active credentials.
 */
export function childEnv(base: NodeJS.ProcessEnv, credEnv: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(base)) {
    if (v === undefined) continue;
    const upper = k.toUpperCase();
    if (PROVIDER_VARS.includes(upper)) continue;
    if (upper.startsWith('CLAUDE')) continue; // CLAUDECODE, CLAUDE_CODE_*, CLAUDE_CONFIG_DIR, …
    if (upper === 'ANTHROPIC_API_KEY' || upper === 'ANTHROPIC_AUTH_TOKEN') continue;
    out[k] = v;
  }
  return { ...out, ...credEnv };
}

/** The key source the runtime must report for these credentials, if it can be checked. */
export function expectedKeySource(credEnv: Record<string, string>): string | undefined {
  return credEnv.ANTHROPIC_API_KEY ? 'ANTHROPIC_API_KEY' : undefined;
}

export function looksLikeAnthropicKey(key: string): boolean {
  return /^sk-ant-[A-Za-z0-9_-]{20,}$/.test(key.trim());
}
