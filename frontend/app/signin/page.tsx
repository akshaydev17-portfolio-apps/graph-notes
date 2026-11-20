'use client';

/**
 * /graph/signin — the one page Cloudflare Access always guards with its Allow
 * policy, so opening it signed out shows Access's login, and coming back from it
 * mints the session (docs/adr/0002-signed-out-graph-is-the-public-gallery.md). The
 * service worker never answers it from its cache, so it always reaches the network.
 * Once through, it returns to the graph: the one named by `?g=`, else /graph/, with the workflow
 * step that was open (`w`, `step`), so its directions reopen in place.
 */
import { useEffect } from 'react';

export default function SignIn() {
  useEffect(() => {
    const from = new URLSearchParams(window.location.search);
    const slug = from.get('g');
    const back = new URLSearchParams();
    if (slug) back.set('g', slug);
    for (const key of ['w', 'step']) if (slug && from.get(key)) back.set(key, from.get(key)!);
    window.location.replace(slug ? `/graph/?${back}` : '/graph/');
  }, []);
  return <p style={{ padding: 24 }}>Signed in. Returning to the graph…</p>;
}
