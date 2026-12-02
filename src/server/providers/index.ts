import type { AppContext } from '../context.js';
import type { ConnectionRow } from '../db/rows.js';
import { decryptSecret } from '../lib/crypto.js';
import { AppError } from '../lib/errors.js';
import { N8nAdapter, n8nCapabilities, normalizeN8nBaseUrl } from './n8n.js';
import type { ProviderAdapter, ProviderCapabilities } from './types.js';

export interface ProviderDescriptor {
  id: string;
  label: string;
  docsUrl: string;
  apiKeyHint: string;
  baseUrlHint: string;
}

export const PROVIDERS: ProviderDescriptor[] = [
  {
    id: 'n8n',
    label: 'n8n',
    docsUrl: 'https://docs.n8n.io/api/',
    apiKeyHint:
      'Create an API key in n8n under Settings → n8n API. Grant workflow:list/read, execution:list/read and (for actions) workflow:activate and execution:retry.',
    baseUrlHint: 'https://your-n8n.example.com',
  },
];

export function getProvider(id: string): ProviderDescriptor | undefined {
  return PROVIDERS.find((p) => p.id === id);
}

export function providerCapabilities(id: string, observed: Record<string, unknown> = {}): ProviderCapabilities {
  if (id === 'n8n') {
    const caps = n8nCapabilities();
    const mechanism = typeof observed.activationMechanism === 'string' ? observed.activationMechanism : null;
    if (mechanism && caps.workflowActivation) {
      caps.workflowActivation = {
        ...caps.workflowActivation,
        mechanism: `${mechanism} (observed)`,
      };
    }
    return caps;
  }
  return {};
}

export function normalizeConnectionBaseUrl(provider: string, raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (provider === 'n8n') return normalizeN8nBaseUrl(trimmed);
  return trimmed;
}

export function buildAdapter(ctx: AppContext, connection: ConnectionRow): ProviderAdapter {
  const apiKey = decryptSecret(connection.secret_ciphertext, ctx.config);
  const providerConnection = {
    id: connection.id,
    baseUrl: connection.base_url,
    apiKey,
    allowSelfSignedTls: connection.allow_insecure_tls === 1,
    timeoutMs: ctx.config.sync.timeoutMs,
    minRequestIntervalMs: ctx.config.sync.minRequestIntervalMs,
    allowPrivateNetwork: ctx.config.allowPrivateNetwork,
  };
  switch (connection.provider) {
    case 'n8n':
      return new N8nAdapter(providerConnection, ctx.config);
    default:
      throw new AppError(
        'PROVIDER_UNSUPPORTED',
        `Provider "${connection.provider}" is not supported by this release`,
        422,
      );
  }
}
