import { ConnectorError, classifyStatus } from './contract';

export interface HttpOptions {
  method?: string;
  headers?: Record<string, string>;
  body?: string | Uint8Array;
  timeoutMs?: number;
}

/**
 * Outbound HTTP with a timeout and an SSRF guard. A user-supplied destination URL
 * must not be able to reach unrelated internal services (architecture §9.3).
 * Loopback/private targets are refused unless GCMS_ALLOW_PRIVATE_DESTINATIONS=true
 * (set only for local development and the acceptance suite).
 */
export async function http(url: string, opts: HttpOptions = {}): Promise<Response> {
  assertAllowedUrl(url);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? 15000);
  try {
    return await fetch(url, {
      method: opts.method ?? 'GET',
      headers: opts.headers,
      body: opts.body as any,
      signal: controller.signal,
      redirect: 'manual',
    });
  } catch (err: any) {
    throw new ConnectorError(`Network error calling ${redact(url)}: ${err?.name === 'AbortError' ? 'timeout' : err?.message}`, 'transient');
  } finally {
    clearTimeout(timer);
  }
}

export async function expectOk(res: Response, what: string): Promise<void> {
  if (res.ok) return;
  let text = '';
  try {
    text = (await res.text()).slice(0, 300);
  } catch {}
  throw new ConnectorError(`${what} failed with HTTP ${res.status}${text ? `: ${text}` : ''}`, classifyStatus(res.status));
}

const PRIVATE_HOST = /^(localhost|127\.|10\.|192\.168\.|169\.254\.|0\.0\.0\.0|\[?::1\]?$|172\.(1[6-9]|2\d|3[01])\.)/i;

export function assertAllowedUrl(raw: string): void {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ConnectorError(`Invalid destination URL`, 'permanent');
  }
  if (!['http:', 'https:'].includes(url.protocol)) {
    throw new ConnectorError(`Destination URL must use http or https`, 'permanent');
  }
  const allowPrivate = process.env.GCMS_ALLOW_PRIVATE_DESTINATIONS === 'true';
  if (!allowPrivate && (PRIVATE_HOST.test(url.hostname) || url.hostname.endsWith('.internal') || url.hostname.endsWith('.local'))) {
    throw new ConnectorError(`Destination host ${url.hostname} is a private or loopback address and is not allowed`, 'permanent');
  }
  if (!allowPrivate && url.protocol === 'http:') {
    throw new ConnectorError(`Destination URL must use https`, 'permanent');
  }
}

export function redact(url: string): string {
  try {
    const u = new URL(url);
    u.username = '';
    u.password = '';
    u.search = '';
    return u.toString();
  } catch {
    return '[invalid url]';
  }
}

export function fillTemplate(template: string, vars: Record<string, string | null | undefined>): string {
  return template.replace(/\{(\w+)\}/g, (_, k) => encodeURI(String(vars[k] ?? '')).replace(/%2F/gi, '/'));
}
