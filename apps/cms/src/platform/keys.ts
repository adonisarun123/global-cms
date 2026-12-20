import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

/**
 * Site keys look like  gcms_live_<siteKey>.<secret>  or  gcms_prev_<siteKey>.<secret>.
 * Only a SHA-256 hash is stored. Keys are high-entropy random values, so a fast
 * hash is adequate; comparison is constant-time.
 */
export type KeyKind = 'live' | 'prev';

export function generateKey(kind: KeyKind, siteKey: string): string {
  return `gcms_${kind}_${siteKey}.${randomBytes(32).toString('base64url')}`;
}

export function hashKey(key: string): string {
  return createHash('sha256').update(key).digest('hex');
}

export function parseKey(raw: string | undefined | null): { kind: KeyKind; siteKey: string; key: string } | null {
  if (!raw) return null;
  const key = raw.replace(/^Bearer\s+/i, '').trim();
  const m = key.match(/^gcms_(live|prev)_([a-z0-9-]+)\.[A-Za-z0-9_-]{20,}$/);
  if (!m) return null;
  return { kind: m[1] as KeyKind, siteKey: m[2], key };
}

export function hashMatches(key: string, storedHash: string | null | undefined): boolean {
  if (!storedHash) return false;
  const a = Buffer.from(hashKey(key), 'hex');
  const b = Buffer.from(storedHash, 'hex');
  return a.length === b.length && timingSafeEqual(a, b);
}

export function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}
