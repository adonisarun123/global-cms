import type { Connector } from './contract';
import { webhookConnector } from './webhook';
import { nextjsConnector } from './nextjs';
import { wordpressConnector } from './wordpress';

export * from './contract';
export { signPayload, verifySignature } from './signing';
export { assertAllowedUrl } from './http';
export { webhookConnector, nextjsConnector, wordpressConnector };

export const connectors: Record<string, Connector> = {
  webhook: webhookConnector,
  nextjs: nextjsConnector,
  wordpress: wordpressConnector,
};

export function getConnector(type: string): Connector {
  const c = connectors[type];
  if (!c) throw new Error(`Unknown connector type: ${type}`);
  return c;
}

/**
 * Resolve a secret reference. Secrets live in a managed store; job metadata and
 * database rows carry only references (architecture §9.3).
 * Supported here: "env:NAME" (process environment). Add providers for
 * Vault / AWS Secrets Manager / Render secret files as deployments require.
 */
/** Synchronous resolution, `env:` only. Prefer resolveSecretAsync, which supports every provider. */
export function resolveSecret(ref: string | null | undefined, env: NodeJS.ProcessEnv = process.env): string | null {
  if (!ref) return null;
  const [scheme, name] = ref.split(':', 2);
  if (scheme === 'env' && name) return env[name] ?? null;
  throw new Error(`Secret reference scheme "${scheme}" needs resolveSecretAsync`);
}

export { resolveSecretAsync, clearSecretCache, signV4, SecretError } from './secrets';
