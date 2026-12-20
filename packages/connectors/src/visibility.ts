import { http } from './http';
import type { VerifyResult } from './contract';

/**
 * Websites that render platform content emit
 *   <meta name="gcms-revision" content="<revision>">
 * so a connector can obtain evidence that the expected revision is visible
 * (architecture §10.1 "Verified live"). A cache-invalidation acknowledgement on
 * its own is not proof of a fresh page.
 */
export async function checkRevisionAtUrl(url: string, revision: string | null, operation: 'publish' | 'withdraw'): Promise<VerifyResult> {
  const res = await http(url, { headers: { 'cache-control': 'no-cache' } });
  if (operation === 'withdraw') {
    if (res.status === 404 || res.status === 410) return { state: 'verified', detail: `HTTP ${res.status} at ${url}` };
    const html = res.ok ? await res.text() : '';
    if (res.ok && !/name=["']gcms-revision["']/i.test(html)) return { state: 'verified', detail: 'page no longer renders platform content' };
    return { state: 'not_yet', detail: `still served (HTTP ${res.status})` };
  }
  if (!res.ok) return { state: 'not_yet', detail: `HTTP ${res.status} at ${url}` };
  const html = await res.text();
  const m = html.match(/<meta[^>]+name=["']gcms-revision["'][^>]*content=["']([^"']+)["']/i) ?? html.match(/<meta[^>]+content=["']([^"']+)["'][^>]*name=["']gcms-revision["']/i);
  if (!m) return { state: 'not_yet', detail: 'page does not expose a gcms-revision marker yet' };
  if (m[1] === revision) return { state: 'verified', detail: `revision ${revision!.slice(0, 12)} visible at ${url}` };
  return { state: 'not_yet', detail: `page shows revision ${m[1].slice(0, 12)}, expected ${revision?.slice(0, 12)}` };
}
