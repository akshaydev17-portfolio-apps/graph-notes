import type { Metadata, Viewport } from 'next';
import './globals.css';

// Paths carry the /graph basePath by hand: metadata URLs are emitted as written.
export const metadata: Metadata = {
  title: 'Graph notes',
  description: 'Personal knowledge graph',
  manifest: '/graph/manifest.webmanifest',
  icons: { icon: '/graph/icons/icon-192.png', apple: '/graph/icons/apple-touch-icon.png' },
  appleWebApp: { capable: true, title: 'Graph', statusBarStyle: 'default' },
};

export const viewport: Viewport = {
  width: 'device-width',
  initialScale: 1,
  viewportFit: 'cover',
  themeColor: '#0f172a',
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
