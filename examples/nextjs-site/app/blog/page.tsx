import { cms } from '@/lib/cms';

export const revalidate = 3600;

export default async function Blog() {
  // Builds may run without the CMS reachable; the platform revalidates this
  // listing on every publication, so an empty build-time render is replaced.
  const articles = await cms.listArticles({ pageSize: 50 }).catch(() => ({ data: [], meta: { page: 1, pageSize: 0, total: 0 } }));
  return (
    <main>
      <h1>Blog</h1>
      <ul>
        {articles.data.map((a) => (
          <li key={a.id}>
            <a href={`/blog/${a.slug}`}>{a.title}</a>
            {a.excerpt ? <p>{a.excerpt}</p> : null}
          </li>
        ))}
      </ul>
    </main>
  );
}
