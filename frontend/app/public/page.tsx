'use client';

/**
 * /graph/public — the graphs their owners made public, read-only, for anyone.
 *
 * Without `?g=` it lists them; with `?g=<slug>` it draws that graph's current
 * version. It reads only /graph/api/public/*, which answers without an Access
 * identity and carries no email, so the page works signed out once the owner
 * adds the public Access Bypass (docs/adr/0001-signed-out-view-via-access-bypass.md),
 * and behind the sign-in until then. No history, no trash, no editing, no
 * offline copy, and no service worker of its own.
 */
import { ReactFlowProvider } from '@xyflow/react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import Markdown from 'react-markdown';
import remarkGfm from 'remark-gfm';

import { VisibilityIcon } from '@/components/EditToolbar';
import { GraphView, type Selection } from '@/components/GraphView';
import { clustersByNode, hiddenNodeIds, type GraphSummary } from '@/lib/graph';
import { publicGraphUrl, publicGraphsUrl, toGraph, type GraphResponse } from '@/lib/graphData';
import { checkSession } from '@/lib/signOut';

const SITE_PATH_FALLBACK = { __html: '' };
const NO_SELECTION: Selection = { nodes: [], edges: [] };
const nothing = () => {};

type Load<T> = { kind: 'loading' } | { kind: 'ok'; data: T } | { kind: 'missing' } | { kind: 'failed'; message: string };

async function getJson<T>(url: string): Promise<Load<T>> {
  let res: Response;
  try {
    res = await fetch(url, { credentials: 'same-origin', cache: 'no-store' });
  } catch {
    return { kind: 'failed', message: 'Offline: the public graphs need a connection.' };
  }
  if (res.status === 404) return { kind: 'missing' };
  try {
    if (res.ok) return { kind: 'ok', data: (await res.json()) as T };
  } catch {
    /* an HTML login page instead of JSON: fall through */
  }
  return { kind: 'failed', message: res.ok || res.status === 401 || res.status === 403 ? 'Sign in to see the public graphs.' : `Could not load (HTTP ${res.status}).` };
}

function formatDate(iso: string | undefined): string {
  if (!iso) return '';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
}

function wantedSlug(): string | null {
  return typeof window === 'undefined' ? null : new URLSearchParams(window.location.search).get('g');
}

function showInUrl(slug: string | null) {
  const url = new URL(window.location.href);
  if (slug) url.searchParams.set('g', slug);
  else url.searchParams.delete('g');
  window.history.pushState(null, '', url.pathname + url.search);
}

export default function PublicPage() {
  const [list, setList] = useState<Load<GraphSummary[]>>({ kind: 'loading' });
  const [slug, setSlug] = useState<string | null>(null);
  const [graph, setGraph] = useState<Load<GraphResponse>>({ kind: 'loading' });
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [openNote, setOpenNote] = useState<string | null>(null);
  // Signed out (where Sign out lands the reader), the way back is Sign in; otherwise "Your graphs".
  const [signedOut, setSignedOut] = useState(false);

  useEffect(() => {
    void checkSession().then((s) => setSignedOut(s === 'signed-out'));
    setSlug(wantedSlug());
    const back = () => setSlug(wantedSlug());
    window.addEventListener('popstate', back);
    void getJson<{ graphs: GraphSummary[] }>(publicGraphsUrl()).then((r) =>
      setList(r.kind === 'ok' ? { kind: 'ok', data: r.data.graphs } : r.kind === 'missing' ? { kind: 'ok', data: [] } : r),
    );
    return () => window.removeEventListener('popstate', back);
  }, []);

  useEffect(() => {
    setOpenNote(null);
    if (!slug) return;
    let live = true;
    setGraph({ kind: 'loading' });
    void getJson<GraphResponse>(publicGraphUrl(slug)).then((r) => {
      if (!live) return;
      setGraph(r);
      if (r.kind === 'ok') setCollapsed(new Set((r.data.canvas?.nodes ?? []).filter((n) => n.type === 'group' && n.collapsed === true).map((n) => n.id)));
    });
    return () => {
      live = false;
    };
  }, [slug]);

  const open = (next: string | null) => {
    showInUrl(next);
    setSlug(next);
  };

  const drawn = useMemo(() => (graph.kind === 'ok' ? toGraph(graph.data) : null), [graph]);
  const hidden = useMemo(() => (drawn ? hiddenNodeIds(drawn.nodes, collapsed) : new Set<string>()), [drawn, collapsed]);
  const memberships = useMemo(() => clustersByNode(drawn?.clusters ?? []), [drawn]);
  const toggleGroup = useCallback(
    (id: string) =>
      setCollapsed((prev) => {
        const next = new Set(prev);
        if (!next.delete(id)) next.add(id);
        return next;
      }),
    [],
  );
  const shownCluster = useCallback(() => true, []);
  const note = drawn?.nodes.find((n) => n.id === openNote) ?? null;
  const graphs = list.kind === 'ok' ? list.data : [];

  return (
    <main className="app">
      <site-slot name="site-path" data-tail="[]" dangerouslySetInnerHTML={SITE_PATH_FALLBACK} suppressHydrationWarning />
      <div className="stage">
        <header className="bar">
          {slug ? (
            <select className="graph-picker" name="graph" value={slug} onChange={(e) => open(e.target.value)} aria-label="Public graph">
              {!graphs.some((g) => g.slug === slug) && <option value={slug}>{drawn?.title ?? slug}</option>}
              {graphs.map((g) => (
                <option key={g.slug} value={g.slug}>
                  {g.title}
                </option>
              ))}
            </select>
          ) : (
            <h1 className="bar-title">Public graphs</h1>
          )}
          {slug && (
            <button className="chip" onClick={() => open(null)}>
              All public graphs
            </button>
          )}
          {/* /graph/signin always goes to the network, where Access asks for the sign-in, then returns to /graph/. */}
          <a className="chip" href={signedOut ? '/graph/signin' : '/graph/'}>
            {signedOut ? 'Sign in' : 'Your graphs'}
          </a>
          <site-theme-picker hide-label="" />
        </header>

        {slug && graph.kind === 'ok' && (
          <div className="status">
            <span className="badge public">
              <VisibilityIcon visibility="public" /> Public · view only
            </span>
            <span className="badge">Saved {formatDate(graph.data.version?.saved_at)}</span>
          </div>
        )}

        <div className="canvas">
          {!slug && (
            <section className="public-list" aria-label="Public graphs">
              <p className="public-intro muted">Graphs their owners have made public, to view read-only. Nothing here needs an account.</p>
              {list.kind === 'loading' && <p className="muted">Loading…</p>}
              {list.kind === 'failed' && <p className="muted">{list.message}</p>}
              {list.kind === 'ok' && graphs.length === 0 && <p className="muted">No graphs are public yet.</p>}
              {graphs.length > 0 && (
                <ul>
                  {graphs.map((g) => (
                    <li key={g.slug}>
                      <a
                        className="public-card"
                        href={`/graph/public?g=${encodeURIComponent(g.slug)}`}
                        onClick={(e) => {
                          e.preventDefault();
                          open(g.slug);
                        }}
                      >
                        <span className="public-card-title">{g.title}</span>
                        <span className="muted small-print">Saved {formatDate(g.version?.saved_at)}</span>
                      </a>
                    </li>
                  ))}
                </ul>
              )}
            </section>
          )}
          {slug && graph.kind === 'loading' && <p className="empty">Loading…</p>}
          {slug && graph.kind === 'missing' && (
            <p className="empty">
              This graph is not public, or does not exist. <button className="link" onClick={() => open(null)}>See the public graphs</button>
            </p>
          )}
          {slug && graph.kind === 'failed' && <p className="empty">{graph.message}</p>}
          {slug && drawn && (
            <ReactFlowProvider>
              <GraphView
                graph={drawn}
                doc={null}
                collapsed={collapsed}
                hidden={hidden}
                shownCluster={shownCluster}
                focusCluster={null}
                onToggleGroup={toggleGroup}
                onOpenNote={setOpenNote}
                editing={false}
                selection={NO_SELECTION}
                onSelect={nothing}
                onPlace={nothing}
                onConnect={nothing}
                onDelete={nothing}
                onAddNote={nothing}
              />
            </ReactFlowProvider>
          )}
        </div>

        {note && (
          <section className="sheet" role="dialog" aria-label="Note">
            <button className="sheet-close" onClick={() => setOpenNote(null)} aria-label="Close">
              ×
            </button>
            <div className="sheet-body">
              {note.type === 'text' ? <Markdown remarkPlugins={[remarkGfm]}>{note.text ?? ''}</Markdown> : <p>{note.file ?? note.url}</p>}
              {(memberships.get(note.id) ?? []).length > 0 && (
                <p className="tags">
                  {(memberships.get(note.id) ?? []).map((t) => (
                    <span key={t} className="tag">
                      #{t}
                    </span>
                  ))}
                </p>
              )}
            </div>
          </section>
        )}
      </div>
    </main>
  );
}
