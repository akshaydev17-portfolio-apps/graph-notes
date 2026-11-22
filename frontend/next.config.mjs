import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

/** @type {import('next').NextConfig} */
const nextConfig = {
  // Pin the tracing root so a stray lockfile in a parent directory is ignored.
  outputFileTracingRoot: dirname(fileURLToPath(import.meta.url)),

  devIndicators: false,

  // Static export served by a Worker under /graph (see worker.js). Everything,
  // chunks included, stays under /graph/: ai-chat-archive owns the site-wide
  // /_next/* and /api/*.
  output: 'export',
  basePath: '/graph',
  images: { unoptimized: true },

  // `npm run build:check` builds into .next-build so it never collides with a
  // running dev server's .next (same as quiz-app).
  distDir: process.env.NEXT_DIST_DIR ?? '.next',

  // KaTeX's stylesheet lists each font as woff2, woff and ttf; keep woff2 only (scripts/katex-woff2-only-loader.cjs),
  // so out/, and with it the service worker's precache, holds one file per font.
  webpack(config) {
    config.module.rules.push({
      test: /katex[\\/]dist[\\/]katex\.min\.css$/,
      enforce: 'pre',
      loader: fileURLToPath(new URL('./scripts/katex-woff2-only-loader.cjs', import.meta.url)),
    });
    return config;
  },
};

export default nextConfig;
