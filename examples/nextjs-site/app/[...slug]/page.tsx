import { notFound } from 'next/navigation';
import { draftMode } from 'next/headers';
import type { Metadata } from 'next';
import { cms, metadataFor, renderMarkdown } from '@/lib/cms';

// ISR: pages are generated on first request and cached until the platform
// sends a signed revalidation for their path (or at most an hour passes).
export const revalidate = 3600;
export const dynamicParams = true;
export async function generateStaticParams() {
  return [];
}

type Props = { params: Promise<{ slug: string[] }> };

async function load(slug: string[]) {
  const preview = (await draftMode()).isEnabled;
  return cms.getPage(slug.map(decodeURIComponent).join('/'), { preview });
}

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const page = await load((await params).slug);
  return page ? metadataFor(page) : {};
}

export default async function Page({ params }: Props) {
  const page = await load((await params).slug);
  if (!page) notFound();
  return (
    <article>
      <h1>{page.title}</h1>
      {page.coverImage && (
        // eslint-disable-next-line @next/next/no-img-element
        <img src={page.coverImage.url} alt={page.coverImage.alternativeText ?? ''} width={page.coverImage.width ?? undefined} height={page.coverImage.height ?? undefined} />
      )}
      <div dangerouslySetInnerHTML={{ __html: renderMarkdown(page.body) }} />
    </article>
  );
}
