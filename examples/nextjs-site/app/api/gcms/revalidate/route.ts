import { revalidatePath } from 'next/cache';
import { verifyWebhookSignature, type GcmsWebhookPayload } from '@gcms/delivery-client/webhook';

/**
 * Receives signed publication events from the platform's `nextjs` connector.
 * Revalidation marks paths stale; the platform then confirms visibility by
 * reading the rendered page's gcms-revision meta tag.
 */
export async function POST(request: Request) {
  const secret = process.env.GCMS_WEBHOOK_SECRET;
  const raw = await request.text();
  if (!secret || !verifyWebhookSignature(secret, raw, request.headers.get('x-gcms-signature'))) {
    return Response.json({ error: 'invalid signature' }, { status: 401 });
  }
  const event = JSON.parse(raw) as GcmsWebhookPayload;
  const paths = new Set(event.paths ?? []);
  // Listing pages may include the changed item.
  paths.add('/');
  paths.add('/blog');
  for (const p of paths) revalidatePath(p);
  return Response.json({ revalidated: [...paths], idempotencyKey: event.idempotencyKey });
}
