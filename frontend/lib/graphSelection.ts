/** Which graph to show on load, and how the picked graph is kept in the URL. */
import type { GraphSummary } from './graph.ts';

export type Choice = { slug: string; remember: boolean; rewriteUrl: boolean };

/**
 * `wanted` (from `?g=`) if it exists, else the remembered graph, else the first.
 * Only a real `?g=` match is worth remembering; a fallback never overwrites the remembered graph.
 * An unknown `?g=` is replaced by the fallback; an absent one stays absent.
 */
export function chooseGraph(list: GraphSummary[], wanted: string | null, remembered: string | null): Choice | null {
  if (list.some((g) => g.slug === wanted)) return { slug: wanted!, remember: true, rewriteUrl: false };
  const rewriteUrl = wanted !== null;
  if (list.some((g) => g.slug === remembered)) return { slug: remembered!, remember: false, rewriteUrl };
  return list[0] ? { slug: list[0].slug, remember: false, rewriteUrl } : null;
}

/** `href` with `?g=<slug>`, everything else (path, other params, hash) kept. */
export function withGraphParam(href: string, slug: string): string {
  const url = new URL(href);
  url.searchParams.set('g', slug);
  return url.pathname + url.search + url.hash;
}
