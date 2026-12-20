import type { ReactNode } from 'react';

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body style={{ fontFamily: 'system-ui, sans-serif', maxWidth: 760, margin: '2rem auto', padding: '0 1rem', lineHeight: 1.6 }}>
        <nav style={{ marginBottom: '2rem' }}>
          <a href="/">Home</a> · <a href="/blog">Blog</a>
        </nav>
        {children}
      </body>
    </html>
  );
}
