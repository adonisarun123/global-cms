import { cms } from '@/lib/cms';

export const revalidate = 3600;

export default async function Home() {
  // Builds may run without the CMS reachable; the platform revalidates this
  // listing on every publication, so an empty build-time render is replaced.
  const pages = await cms.listPages({ pageSize: 100 }).catch(() => ({ data: [], meta: { page: 1, pageSize: 0, total: 0 } }));
  return (
    <main>
      <h1>Pages</h1>
      <ul>
        {pages.data.map((p) => (
          <li key={p.id}>
            <a href={`/${p.slug}`}>{p.title}</a>
          </li>
        ))}
      </ul>
    </main>
  );
}
