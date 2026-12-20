/**
 * Connector contract.
 *
 * Every destination adapter advertises what it can do instead of pretending that
 * every destination supports every operation (architecture §9.1). The worker only
 * calls operations that a connector advertises; the CMS refuses to queue content
 * types a destination does not support and records an explicit "unsupported"
 * outcome instead of a false success.
 */

export type Operation = 'publish' | 'withdraw';

export type VerificationSupport =
  /** The connector can obtain evidence that the expected revision is visible. */
  | 'full'
  /** Verification exists only when optional configuration (e.g. a verify URL) is supplied. */
  | 'configurable'
  /** The destination exposes no evidence of visibility. */
  | 'none';

export interface ConnectorCapabilities {
  connector: string;
  version: string;
  operations: Operation[];
  /** Platform content type UIDs this destination accepts, or '*' for all. */
  contentTypes: string[] | '*';
  fields: { supported: string[]; unsupported: string[] };
  locales: boolean;
  media: boolean;
  preview: boolean;
  verification: VerificationSupport;
  conflictDetection: boolean;
  authentication: string;
  rateLimit?: { requestsPerMinute: number };
  timeoutMs: number;
  maxPayloadBytes: number;
  notes: string[];
}

export interface MediaRef {
  url: string;
  alternativeText: string | null;
  width: number | null;
  height: number | null;
  mime: string | null;
  /** Content hash of the file: same hash, same bytes. */
  hash: string | null;
  name: string | null;
}

/** The serialized, approved revision that is delivered. Never a live draft. */
export interface ContentSnapshot {
  id: string; // stable platform document id
  type: string; // e.g. "page" | "article"
  contentUid: string; // e.g. "api::page.page"
  locale: string | null;
  revision: string;
  title: string;
  slug: string;
  body: string | null; // Markdown source
  excerpt?: string | null;
  publishedDate?: string | null;
  seo?: {
    metaTitle?: string | null;
    metaDescription?: string | null;
    canonicalUrl?: string | null;
    noIndex?: boolean | null;
  } | null;
  coverImage?: MediaRef | null;
  site: { id: string; siteKey: string };
  publishedAt: string | null;
  updatedAt: string | null;
}

export interface DeliveryContext {
  publicationId: string;
  idempotencyKey: string;
  operation: Operation;
  generation: number;
  revision: string | null;
  contentUid: string;
  contentDocumentId: string;
  locale: string | null;
  snapshot: ContentSnapshot | null;
  site: { documentId: string; siteKey: string; baseUrl: string | null };
  destination: { documentId: string; name: string; connector: string; config: Record<string, any> };
  /** Resolved secret value. Never logged, never persisted by the worker. */
  secret: string | null;
  link: { externalId: string | null; externalUrl: string | null; externalVersion: string | null };
  /** True when an earlier attempt may have written to the destination without acknowledgement. */
  uncertain: boolean;
}

export type ErrorKind = 'transient' | 'permanent' | 'unsupported' | 'conflict';

export interface DeliveryResult {
  outcome: 'accepted' | 'failed';
  errorKind?: ErrorKind;
  error?: string;
  externalId?: string | null;
  externalUrl?: string | null;
  /** Destination-side version marker (e.g. WordPress modified_gmt) for conflict detection. */
  externalVersion?: string | null;
  /** What the connector knows about visibility right after the write. */
  visibility: 'verified' | 'awaiting' | 'unavailable';
  detail?: string;
}

export interface VerifyResult {
  state: 'verified' | 'not_yet' | 'unavailable';
  detail?: string;
}

export interface ConnectionTestResult {
  ok: boolean;
  message: string;
}

export interface Connector {
  type: string;
  capabilities(config: Record<string, any>): ConnectorCapabilities;
  /** Validate configuration without network access. Returns a list of problems. */
  validateConfig(config: Record<string, any>): string[];
  testConnection(config: Record<string, any>, secret: string | null): Promise<ConnectionTestResult>;
  deliver(ctx: DeliveryContext): Promise<DeliveryResult>;
  verify(ctx: DeliveryContext): Promise<VerifyResult>;
}

export class ConnectorError extends Error {
  constructor(message: string, public kind: ErrorKind) {
    super(message);
  }
}

/** Classify an HTTP status into a retry policy. */
export function classifyStatus(status: number): ErrorKind {
  if (status === 408 || status === 425 || status === 429 || status >= 500) return 'transient';
  if (status === 409 || status === 412) return 'conflict';
  return 'permanent';
}

export function supportsContentType(caps: ConnectorCapabilities, uid: string): boolean {
  return caps.contentTypes === '*' || caps.contentTypes.includes(uid);
}
