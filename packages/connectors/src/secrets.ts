import { createHash, createHmac } from 'node:crypto';
import { readFile } from 'node:fs/promises';

/**
 * Secret references (architecture §10): rows store a reference, never the value.
 *
 *   env:NAME                         process environment of the CMS/worker
 *   file:/run/secrets/name           mounted secret file (Docker/Kubernetes)
 *   vault:secret/data/app#field      HashiCorp Vault KV v2 (VAULT_ADDR, VAULT_TOKEN[, VAULT_NAMESPACE])
 *   aws-sm:secret-id#field           AWS Secrets Manager (AWS_REGION, AWS_ACCESS_KEY_ID,
 *                                    AWS_SECRET_ACCESS_KEY[, AWS_SESSION_TOKEN])
 *
 * `#field` picks a key from a JSON secret. Remote values (vault, aws-sm) are cached
 * in memory for GCMS_SECRET_CACHE_MS (default 60s), so revoking one takes up to
 * that long to apply; env: and file: are read on every use. Values are never logged.
 */
type Env = NodeJS.ProcessEnv;
const cache = new Map<string, { value: string | null; until: number }>();

export class SecretError extends Error {}

export function clearSecretCache() {
  cache.clear();
}

function pick(raw: string, field: string | undefined, ref: string) {
  if (!field) return raw;
  let obj: any;
  try {
    obj = JSON.parse(raw);
  } catch {
    throw new SecretError(`Secret ${redactRef(ref)} is not JSON, so field "${field}" cannot be read`);
  }
  if (!(field in obj)) throw new SecretError(`Secret ${redactRef(ref)} has no field "${field}"`);
  return String(obj[field]);
}

const redactRef = (ref: string) => ref.split('#')[0];

export async function resolveSecretAsync(ref: string | null | undefined, env: Env = process.env, fetchImpl: typeof fetch = fetch): Promise<string | null> {
  if (!ref) return null;
  const idx = ref.indexOf(':');
  const scheme = idx > 0 ? ref.slice(0, idx) : '';
  const rest = idx > 0 ? ref.slice(idx + 1) : '';
  const [target, field] = rest.split('#', 2);
  // Local sources are read every time so revocation is immediate; remote providers are cached briefly.
  const remote = scheme === 'vault' || scheme === 'aws-sm';
  const hit = remote ? cache.get(ref) : undefined;
  if (hit && hit.until > Date.now()) return hit.value;
  let value: string | null;
  switch (scheme) {
    case 'env':
      value = env[target] ?? null;
      if (value !== null && field) value = pick(value, field, ref);
      break;
    case 'file':
      value = pick((await readFile(target, 'utf8')).replace(/\r?\n$/, ''), field, ref);
      break;
    case 'vault':
      value = pick(await vaultRead(target, env, fetchImpl), field, ref);
      break;
    case 'aws-sm':
      value = pick(await awsSecret(target, env, fetchImpl), field, ref);
      break;
    default:
      throw new SecretError(`Unsupported secret reference scheme "${scheme}". Use env:, file:, vault: or aws-sm:`);
  }
  if (remote) cache.set(ref, { value, until: Date.now() + Number(env.GCMS_SECRET_CACHE_MS ?? 60_000) });
  return value;
}

/* ------------------------------------------------------------------ Vault */

async function vaultRead(path: string, env: Env, fetchImpl: typeof fetch): Promise<string> {
  const addr = env.VAULT_ADDR;
  const token = env.VAULT_TOKEN;
  if (!addr || !token) throw new SecretError('vault: references need VAULT_ADDR and VAULT_TOKEN');
  const headers: Record<string, string> = { 'x-vault-token': token };
  if (env.VAULT_NAMESPACE) headers['x-vault-namespace'] = env.VAULT_NAMESPACE;
  const res = await fetchImpl(`${addr.replace(/\/$/, '')}/v1/${path.replace(/^\//, '')}`, { headers, signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw new SecretError(`Vault returned HTTP ${res.status} for ${path}`);
  const body: any = await res.json();
  const data = body?.data?.data ?? body?.data; // KV v2 nests under data.data
  if (!data) throw new SecretError(`Vault secret ${path} has no data`);
  return JSON.stringify(data);
}

/* ---------------------------------------------------- AWS Secrets Manager */

async function awsSecret(secretId: string, env: Env, fetchImpl: typeof fetch): Promise<string> {
  const region = env.AWS_REGION ?? env.AWS_DEFAULT_REGION;
  const accessKeyId = env.AWS_ACCESS_KEY_ID;
  const secretAccessKey = env.AWS_SECRET_ACCESS_KEY;
  if (!region || !accessKeyId || !secretAccessKey) throw new SecretError('aws-sm: references need AWS_REGION, AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY');
  const endpoint = env.AWS_ENDPOINT_URL_SECRETS_MANAGER ?? `https://secretsmanager.${region}.amazonaws.com`;
  const url = new URL('/', endpoint);
  const body = JSON.stringify({ SecretId: secretId });
  const headers: Record<string, string> = {
    'content-type': 'application/x-amz-json-1.1',
    'x-amz-target': 'secretsmanager.GetSecretValue',
    host: url.host,
  };
  if (env.AWS_SESSION_TOKEN) headers['x-amz-security-token'] = env.AWS_SESSION_TOKEN;
  const signed = signV4({ method: 'POST', url, headers, body, region, service: 'secretsmanager', accessKeyId, secretAccessKey, date: new Date() });
  const { host: _h, ...sendHeaders } = signed;
  const res = await fetchImpl(url, { method: 'POST', headers: sendHeaders, body, signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw new SecretError(`AWS Secrets Manager returned HTTP ${res.status} for ${secretId}`);
  const out: any = await res.json();
  if (typeof out.SecretString !== 'string') throw new SecretError(`AWS secret ${secretId} has no SecretString (binary secrets are not supported)`);
  return out.SecretString;
}

const sha256 = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex');
const hmac = (k: Buffer | string, s: string) => createHmac('sha256', k).update(s, 'utf8').digest();
const enc = (s: string) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

/** AWS Signature Version 4 (header-based). Exported for its test vector. */
export function signV4(p: {
  method: string;
  url: URL;
  headers: Record<string, string>;
  body: string;
  region: string;
  service: string;
  accessKeyId: string;
  secretAccessKey: string;
  date: Date;
}): Record<string, string> {
  const amzDate = p.date.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const day = amzDate.slice(0, 8);
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(p.headers)) headers[k.toLowerCase()] = String(v).trim().replace(/\s+/g, ' ');
  headers['x-amz-date'] = amzDate;
  const names = Object.keys(headers).sort();
  const canonicalHeaders = names.map((n) => `${n}:${headers[n]}\n`).join('');
  const signedHeaders = names.join(';');
  const query = [...p.url.searchParams.entries()]
    .map(([k, v]) => [enc(k), enc(v)])
    .sort(([a, x], [b, y]) => (a < b ? -1 : a > b ? 1 : x < y ? -1 : 1))
    .map(([k, v]) => `${k}=${v}`)
    .join('&');
  const canonicalPath = p.url.pathname.split('/').map((seg) => enc(decodeURIComponent(seg))).join('/') || '/';
  const canonicalRequest = [p.method, canonicalPath, query, canonicalHeaders, signedHeaders, sha256(p.body)].join('\n');
  const scope = `${day}/${p.region}/${p.service}/aws4_request`;
  const toSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256(canonicalRequest)].join('\n');
  const kSigning = hmac(hmac(hmac(hmac(`AWS4${p.secretAccessKey}`, day), p.region), p.service), 'aws4_request');
  const signature = createHmac('sha256', kSigning).update(toSign, 'utf8').digest('hex');
  return { ...headers, authorization: `AWS4-HMAC-SHA256 Credential=${p.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}` };
}
