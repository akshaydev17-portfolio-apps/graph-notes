import type { Metadata, Viewport } from 'next';
import './globals.css';

// Paths carry the /graph basePath by hand: metadata URLs are emitted as written.
// No `manifest` here: Next renders that link without crossorigin (see RootLayout).
export const metadata: Metadata = {
  title: 'Graph notes',
  description: 'Personal knowledge graph',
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
      <head>
        {/* Browsers fetch a manifest without cookies unless crossorigin="use-credentials",
            even from the same origin. Without the Access cookie /graph/* answers with a
            302 to the Access login, so Chrome finds no manifest and will not install. */}
        <link rel="manifest" href="/graph/manifest.webmanifest" crossOrigin="use-credentials" />
      </head>
      <body>{children}</body>
    </html>
  );
}
