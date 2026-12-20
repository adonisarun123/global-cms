import { notFound } from 'next/navigation';
import { draftMode } from 'next/headers';
import type { Metadata } from 'next';
import { cms, metadataFor, renderMarkdown } from '@/lib/cms';

export const revalidate = 3600;
export const dynamicParams = true;
export async function generateStaticParams() {
  return [];
}

type Props = { params: Promise<{ slug: string }> };

async function load(slug: string) {
  const preview = (await draftMode()).isEnabled;
  return cms.getArticle(decodeURIComponent(slug), { preview });
}

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const a = await load((await params).slug);
  return a ? metadataFor(a) : {};
}

export default async function Article({ params }: Props) {
  const a = await load((await params).slug);
  if (!a) notFound();
  return (
    <article>
      <h1>{a.title}</h1>
      {a.coverImage && (
        // eslint-disable-next-line @next/next/no-img-element
        <img src={a.coverImage.url} alt={a.coverImage.alternativeText ?? ''} width={a.coverImage.width ?? undefined} height={a.coverImage.height ?? undefined} />
      )}
      {a.publishedDate ? <time dateTime={a.publishedDate}>{new Date(a.publishedDate).toUTCString()}</time> : null}
      <div dangerouslySetInnerHTML={{ __html: renderMarkdown(a.body) }} />
    </article>
  );
}
