'use client';

/**
 * /graph/signin — the one page Cloudflare Access always guards with its Allow
 * policy, so opening it signed out shows Access's login, and coming back from it
 * mints the session (docs/adr/0002-signed-out-graph-is-the-public-gallery.md). The
 * service worker never answers it from its cache, so it always reaches the network.
 * Once through, it returns to the graph: the one named by `?g=`, else /graph/.
 */
import { useEffect } from 'react';

export default function SignIn() {
  useEffect(() => {
    const slug = new URLSearchParams(window.location.search).get('g');
    window.location.replace(slug ? `/graph/?g=${encodeURIComponent(slug)}` : '/graph/');
  }, []);
  return <p style={{ padding: 24 }}>Signed in. Returning to the graph…</p>;
}
