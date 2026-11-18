'use client';

/**
 * /graph/public — the old address of the public graphs. /graph itself now shows them
 * to a reader who is not signed in (docs/adr/0002-signed-out-graph-is-the-public-gallery.md),
 * so this page sends every visit on to /graph/ with the same `?g=`, as soon as that
 * leads somewhere the reader can see: when they are signed in, or when /graph opens
 * signed out, which it does once the owner's Access change is made.
 *
 * Before that change, Access still asks for the sign-in at /graph, while this address
 * opens signed out. Sending a signed-out reader on would strand them at the login, so
 * then this page shows the public gallery itself, as it always did. It is served from
 * the network only (sw.js), never from the app's offline copy.
 */
import { useEffect, useState } from 'react';

import { PublicGallery } from '@/components/PublicGallery';
import { checkSession, opensSignedOut } from '@/lib/signOut';

const SITE_PATH_FALLBACK = { __html: '' };

export default function OldPublicAddress() {
  const [stay, setStay] = useState(false);

  useEffect(() => {
    void Promise.all([checkSession(), opensSignedOut('/graph/')]).then(([session, open]) => {
      if (session === 'signed-in' || open) window.location.replace(`/graph/${window.location.search}${window.location.hash}`);
      else setStay(true);
    });
  }, []);

  return (
    <main className="app">
      <site-slot name="site-path" data-tail="[]" dangerouslySetInnerHTML={SITE_PATH_FALLBACK} suppressHydrationWarning />
      {stay ? (
        <PublicGallery />
      ) : (
        <div className="stage">
          <header className="bar">
            <span className="bar-title" />
            <site-theme-picker hide-label="" />
          </header>
          <div className="canvas">
            <p className="empty">Loading…</p>
          </div>
        </div>
      )}
    </main>
  );
}
