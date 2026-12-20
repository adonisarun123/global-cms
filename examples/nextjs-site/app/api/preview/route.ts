import { draftMode } from 'next/headers';
import { redirect } from 'next/navigation';

/** /api/preview?secret=...&path=/services  — enables draft mode, then shows the draft via the preview key. */
export async function GET(request: Request) {
  const url = new URL(request.url);
  if (!process.env.PREVIEW_SECRET || url.searchParams.get('secret') !== process.env.PREVIEW_SECRET) {
    return new Response('Invalid preview secret', { status: 401 });
  }
  const path = url.searchParams.get('path') ?? '/';
  if (!path.startsWith('/') || path.startsWith('//')) return new Response('Invalid path', { status: 400 });
  (await draftMode()).enable();
  redirect(path);
}
