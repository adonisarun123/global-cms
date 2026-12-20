export const PUBLISHABLE: Record<string, 'page' | 'article'> = {
  'api::page.page': 'page',
  'api::article.article': 'article',
};

export const PUB_UID = 'api::publication.publication' as const;
export const LINK_UID = 'api::delivery-link.delivery-link' as const;
export const SITE_UID = 'api::site.site' as const;
export const DEST_UID = 'api::destination.destination' as const;
export const ORG_UID = 'api::organization.organization' as const;

export const QUEUE_NAME = 'gcms-publications';

export const settings = () => ({
  leaseMs: Number(process.env.GCMS_LEASE_MS ?? 120_000),
  maxAttempts: Number(process.env.GCMS_MAX_ATTEMPTS ?? 5),
  maxVerifyAttempts: Number(process.env.GCMS_MAX_VERIFY_ATTEMPTS ?? 8),
  retryBaseMs: Number(process.env.GCMS_RETRY_BASE_MS ?? 2_000),
  verifyBaseMs: Number(process.env.GCMS_VERIFY_BASE_MS ?? 2_000),
  redispatchAfterMs: Number(process.env.GCMS_REDISPATCH_AFTER_MS ?? 60_000),
});

/** States in which a publication still needs work from the platform. */
export const ACTIVE_STATES = ['queued', 'sending', 'uncertain', 'accepted', 'awaiting_visibility'];
