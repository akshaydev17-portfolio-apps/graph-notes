import type { Metadata, Viewport } from 'next';
import { IBM_Plex_Mono } from 'next/font/google';
import { bootScript } from 'site-themes';
import 'site-themes/themes.css'; // before the app's own CSS, which aliases its tokens
import './globals.css';

// Downloaded at build time and self-hosted under /graph/_next/static/media/, so the
// font is precached with the rest of the export and nothing is fetched from Google.
// The class goes on <html>, where site-themes' --font-mono resolves var(--font-plex-mono).
const plexMono = IBM_Plex_Mono({ subsets: ['latin'], weight: ['400', '500'], variable: '--font-plex-mono' });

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
    // suppressHydrationWarning: the boot script sets data-theme on <html> before React hydrates.
    <html lang="en" className={plexMono.variable} suppressHydrationWarning>
      <head>
        {/* Inline, first in <head>: sets <html data-theme> from localStorage 'site-theme'
            before first paint, with no request (the themes are bundled into the CSS). */}
        <script dangerouslySetInnerHTML={{ __html: bootScript }} />
        {/* Browsers fetch a manifest without cookies unless crossorigin="use-credentials",
            even from the same origin. Without the Access cookie /graph/* answers with a
            302 to the Access login, so Chrome finds no manifest and will not install. */}
        <link rel="manifest" href="/graph/manifest.webmanifest" crossOrigin="use-credentials" />
      </head>
      <body>{children}</body>
    </html>
  );
}
