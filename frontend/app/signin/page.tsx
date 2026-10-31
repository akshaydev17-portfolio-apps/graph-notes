'use client';

/**
 * /graph/signin — the service worker never answers this path from its cache, so
 * opening it goes to the network, where Cloudflare Access shows its login when the
 * session has expired. Once through, it returns to the graph.
 */
import { useEffect } from 'react';

export default function SignIn() {
  useEffect(() => {
    window.location.replace('/graph/');
  }, []);
  return <p style={{ padding: 24 }}>Signed in. Returning to the graph…</p>;
}
