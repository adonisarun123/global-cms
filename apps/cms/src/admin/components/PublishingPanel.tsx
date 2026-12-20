import * as React from 'react';
import { useFetchClient } from '@strapi/strapi/admin';
import { Badge, Box, Button, Flex, Typography, Textarea } from '@strapi/design-system';

/**
 * "Publishing" side panel on the content edit screen: delivery state per
 * destination, review/approval actions and revision rollback. Talks to the
 * admin API mounted at /gcms (admin JWT; organization-scoped on the server).
 */
const TYPES: Record<string, string> = { 'api::page.page': 'page', 'api::article.article': 'article' };

const STATE_LABEL: Record<string, { text: string; variant: string }> = {
  queued: { text: 'Queued', variant: 'secondary' },
  sending: { text: 'Sending', variant: 'secondary' },
  uncertain: { text: 'Retrying', variant: 'warning' },
  accepted: { text: 'Accepted, checking site', variant: 'secondary' },
  awaiting_visibility: { text: 'Waiting for site to show it', variant: 'warning' },
  verified_live: { text: 'Live (verified)', variant: 'success' },
  verification_unavailable: { text: 'Delivered, not verifiable', variant: 'warning' },
  failed: { text: 'Failed', variant: 'danger' },
  superseded: { text: 'Superseded', variant: 'neutral' },
  withdrawn: { text: 'Withdrawn', variant: 'neutral' },
  pending: { text: 'Waiting for approval', variant: 'warning' },
  approved: { text: 'Approved', variant: 'success' },
  rejected: { text: 'Rejected', variant: 'danger' },
  stale: { text: 'Out of date', variant: 'neutral' },
  used: { text: 'Approved and published', variant: 'success' },
};

function StateBadge({ state }: { state: string }) {
  const s = STATE_LABEL[state] ?? { text: state, variant: 'neutral' };
  const colors: Record<string, [string, string]> = {
    success: ['success100', 'success700'],
    warning: ['warning100', 'warning700'],
    danger: ['danger100', 'danger700'],
    secondary: ['secondary100', 'secondary700'],
    neutral: ['neutral150', 'neutral700'],
  };
  const [bg, fg] = colors[s.variant];
  return (
    <Badge backgroundColor={bg} textColor={fg}>
      {s.text}
    </Badge>
  );
}

function localeFromUrl() {
  const q = new URLSearchParams(window.location.search);
  return q.get('plugins[i18n][locale]') ?? 'en';
}

function PanelContent({ model, documentId }: { model: string; documentId: string }) {
  const { get, post } = useFetchClient();
  const type = TYPES[model];
  const locale = localeFromUrl();
  const [data, setData] = React.useState<any>(null);
  const [error, setError] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState(false);
  const [note, setNote] = React.useState('');

  const load = React.useCallback(async () => {
    try {
      const r = await get(`/gcms/content/${type}/${documentId}?locale=${encodeURIComponent(locale)}`);
      setData(r.data.data);
      setError(null);
    } catch (e: any) {
      setError(e?.response?.data?.error?.message ?? e?.message ?? 'Could not load publishing status');
    }
  }, [type, documentId, locale]);

  React.useEffect(() => {
    load();
    const t = setInterval(load, 5000);
    return () => clearInterval(t);
  }, [load]);

  const act = async (path: string, body: any = {}) => {
    setBusy(true);
    try {
      await post(path, body);
      await load();
    } catch (e: any) {
      setError(e?.response?.data?.error?.message ?? e?.message ?? 'Action failed');
    } finally {
      setBusy(false);
    }
  };

  if (error && !data) return <Typography textColor="danger600">{error}</Typography>;
  if (!data) return <Typography textColor="neutral600">Loading…</Typography>;

  const current = data.approvals.find((a: any) => a.revision === data.draftRevision && ['pending', 'approved'].includes(a.state));
  const decided = current?.decisions?.some((d: any) => d.userId === data.userId);

  return (
    <Flex direction="column" alignItems="stretch" gap={4} width="100%">
      {error && <Typography textColor="danger600">{error}</Typography>}

      <Box>
        <Typography variant="sigma" textColor="neutral600">
          Destinations
        </Typography>
        {data.publications.length === 0 && (
          <Box paddingTop={1}>
            <Typography textColor="neutral600">Not delivered anywhere yet.</Typography>
          </Box>
        )}
        {data.publications.map((p: any) => (
          <Flex key={p.publicationId} direction="column" alignItems="flex-start" gap={1} paddingTop={2}>
            <Flex gap={2}>
              <Typography fontWeight="bold">{p.destination.name ?? 'Destination'}</Typography>
              <StateBadge state={p.state} />
            </Flex>
            {p.externalUrl && (
              <Typography variant="pi" textColor="neutral600">
                {p.externalUrl}
              </Typography>
            )}
            {p.lastError && (
              <Typography variant="pi" textColor="danger600">
                {p.lastError}
              </Typography>
            )}
            {['failed', 'verification_unavailable'].includes(p.state) && (
              <Button size="S" variant="secondary" disabled={busy} onClick={() => act(`/gcms/publications/${p.publicationId}/retry`)}>
                Retry
              </Button>
            )}
          </Flex>
        ))}
      </Box>

      {data.requireApproval && (
        <Box>
          <Typography variant="sigma" textColor="neutral600">
            Review ({data.approvalsRequired} approval{data.approvalsRequired > 1 ? 's' : ''} required)
          </Typography>
          <Box paddingTop={2}>
            {current ? (
              <Flex direction="column" alignItems="flex-start" gap={2}>
                <Flex gap={2}>
                  <StateBadge state={current.state} />
                  <Typography variant="pi">
                    {(current.decisions ?? []).filter((d: any) => d.decision === 'approve').length}/{current.requiredApprovals}
                  </Typography>
                </Flex>
                {current.requestNote && <Typography variant="pi">“{current.requestNote}”</Typography>}
                {current.state === 'pending' && data.canApprove && !decided && current.requestedById !== data.userId && (
                  <Flex gap={2}>
                    <Button size="S" disabled={busy} onClick={() => act(`/gcms/approvals/${current.documentId}/decide`, { decision: 'approve' })}>
                      Approve
                    </Button>
                    <Button size="S" variant="danger-light" disabled={busy} onClick={() => act(`/gcms/approvals/${current.documentId}/decide`, { decision: 'reject' })}>
                      Reject
                    </Button>
                  </Flex>
                )}
                {current.state === 'approved' && <Typography variant="pi">You can publish this version now.</Typography>}
              </Flex>
            ) : (
              <Flex direction="column" alignItems="stretch" gap={2}>
                <Typography variant="pi" textColor="neutral600">
                  Save your changes, then ask for review. Editing after approval needs a new review.
                </Typography>
                <Textarea placeholder="Note for reviewers (optional)" value={note} onChange={(e: any) => setNote(e.target.value)} />
                <Button size="S" disabled={busy} onClick={() => act(`/gcms/content/${type}/${documentId}/request-review`, { locale, note })}>
                  Request review
                </Button>
              </Flex>
            )}
          </Box>
        </Box>
      )}

      {data.revisions.length > 0 && (
        <Box>
          <Typography variant="sigma" textColor="neutral600">
            Published versions
          </Typography>
          {data.revisions.slice(0, 8).map((r: any) => (
            <Flex key={r.revision} justifyContent="space-between" paddingTop={2} gap={2}>
              <Flex direction="column" alignItems="flex-start">
                <Typography variant="pi" fontWeight={r.current ? 'bold' : undefined}>
                  {r.title ?? r.revision.slice(0, 8)}
                </Typography>
                <Typography variant="pi" textColor="neutral600">
                  {new Date(r.publishedAt).toLocaleString()} {r.current ? '· current' : ''}
                </Typography>
              </Flex>
              {!r.current && (
                <Button
                  size="S"
                  variant="tertiary"
                  disabled={busy}
                  onClick={() => {
                    if (window.confirm('Restore this version and publish it to all destinations?')) act(`/gcms/content/${type}/${documentId}/rollback`, { locale, revision: r.revision });
                  }}
                >
                  Roll back
                </Button>
              )}
            </Flex>
          ))}
        </Box>
      )}
    </Flex>
  );
}

export const PublishingPanel = ({ model, documentId }: any) => {
  if (!TYPES[model] || !documentId) return null;
  return { title: 'Publishing', content: <PanelContent model={model} documentId={documentId} /> };
};
