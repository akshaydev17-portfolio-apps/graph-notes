import type { Metadata, Viewport } from 'next';
import { IBM_Plex_Mono, Newsreader } from 'next/font/google';
// The shared theme (boot script, tokens, picker) is not bundled: site-shell
// adds it to every page's <head> at the edge (worker.js). globals.css aliases
// the app's names onto the shared tokens and carries the Classic Light fallback.
// KaTeX's own stylesheet and fonts, served from this app's origin (and precached), for the math in notes
// (lib/markdown.ts). Before globals.css so its few overrides there win.
import 'katex/dist/katex.min.css';
import './globals.css';

// Downloaded at build time and self-hosted under /graph/_next/static/media/, so the
// fonts are precached with the rest of the export and nothing is fetched from Google.
// The classes go on <html>, where the shared --font-mono and --font-serif tokens resolve them.
const plexMono = IBM_Plex_Mono({ subsets: ['latin'], weight: ['400', '500'], variable: '--font-plex-mono' });
// The site path (site-shell's switcher) is set in --font-serif, which resolves var(--font-newsreader).
const newsreader = Newsreader({ subsets: ['latin'], weight: ['400'], variable: '--font-newsreader' });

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
    // suppressHydrationWarning: site-shell's boot script sets data-theme on <html>
    // before React hydrates, so the exported markup never carries it.
    <html lang="en" className={`${plexMono.variable} ${newsreader.variable}`} suppressHydrationWarning>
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
