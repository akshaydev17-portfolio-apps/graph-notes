'use client';

/**
 * /graph/ — the one page. Picks a graph (`?g=<slug>`, else the last one picked,
 * else the first), keeps `?g=` in step with the picker, shows the cached copy at
 * once, then refreshes from the network.
 */
import { ReactFlowProvider } from '@xyflow/react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import Markdown from 'react-markdown';
import remarkGfm from 'remark-gfm';

import { GraphView } from '@/components/GraphView';
import { clusterColor, clustersByNode, hiddenNodeIds, type Graph, type GraphSummary } from '@/lib/graph';
import { fetchFresh, graphUrl, graphsUrl, readCached, saveGraphsForOffline, type Fresh } from '@/lib/graphData';
import { chooseGraph, withGraphParam } from '@/lib/graphSelection';
import { applyUpdate, registerServiceWorker } from '@/lib/serviceWorker';

const LAST_GRAPH_KEY = 'graph-notes:last-graph';
const BUILD_VERSION = process.env.NEXT_PUBLIC_BUILD_VERSION ?? 'dev';
const BUILD_DATE = process.env.NEXT_PUBLIC_BUILD_DATE ?? '';

// One object, so React never rewrites the slot that site-shell filled.
const SITE_PATH_FALLBACK = { __html: '' };

type Sync = 'loading' | 'fresh' | Exclude<Fresh<unknown>['kind'], 'ok'>;

function remembered(): string | null {
  try {
    return localStorage.getItem(LAST_GRAPH_KEY);
  } catch {
    return null;
  }
}

function remember(slug: string) {
  try {
    localStorage.setItem(LAST_GRAPH_KEY, slug);
  } catch {
    /* storage blocked: the next visit falls back to the first graph */
  }
}

function showInUrl(slug: string) {
  window.history.replaceState(window.history.state, '', withGraphParam(window.location.href, slug));
}

function chooseOnLoad(list: GraphSummary[]) {
  return chooseGraph(list, new URLSearchParams(window.location.search).get('g'), remembered());
}

function formatDate(iso: string | undefined): string {
  if (!iso) return 'unknown date';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
}

export default function Page() {
  const [list, setList] = useState<GraphSummary[]>([]);
  const [slug, setSlug] = useState<string | null>(null);
  const [graph, setGraph] = useState<Graph | null>(null);
  const [sync, setSync] = useState<Sync>('loading');
  const [offlineReady, setOfflineReady] = useState(false);
  const [update, setUpdate] = useState<ServiceWorker | null>(null);
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [shownClusters, setShownClusters] = useState<Set<string>>(new Set());
  const [focusCluster, setFocusCluster] = useState<string | null>(null);
  const [openNote, setOpenNote] = useState<string | null>(null);
  const [drawerOpen, setDrawerOpen] = useState(false);

  useEffect(() => {
    registerServiceWorker(setUpdate);
    if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
      navigator.serviceWorker.ready.then(() => setOfflineReady(true)).catch(() => {});
    }
  }, []);

  // The graph list: cached first, then fresh.
  useEffect(() => {
    (async () => {
      const cached = await readCached<{ graphs: GraphSummary[] }>(graphsUrl());
      if (cached) {
        const choice = chooseOnLoad(cached.graphs);
        if (choice?.remember) remember(choice.slug);
        setList(cached.graphs);
        setSlug(choice?.slug ?? null);
      }
      const fresh = await fetchFresh<{ graphs: GraphSummary[] }>(graphsUrl());
      if (fresh.kind === 'ok') {
        const choice = chooseOnLoad(fresh.data.graphs);
        if (choice?.remember) remember(choice.slug);
        if (choice?.rewriteUrl) showInUrl(choice.slug);
        setList(fresh.data.graphs);
        setSlug(choice?.slug ?? null);
        void saveGraphsForOffline(fresh.data.graphs.map((g) => g.slug).filter((s) => s !== choice?.slug));
      } else {
        setSync(fresh.kind);
      }
    })();
  }, []);

  // The chosen graph: cached first, then fresh.
  useEffect(() => {
    if (!slug) return;
    setShownClusters(new Set());
    let live = true;
    const show = (g: Graph) => {
      if (!live) return;
      setGraph(g);
      setCollapsed(new Set(g.nodes.filter((n) => n.type === 'group' && n.collapsed).map((n) => n.id)));
      setShownClusters((prev) => (prev.size ? prev : new Set(g.clusters.map((c) => c.name))));
    };
    (async () => {
      const cached = await readCached<Graph>(graphUrl(slug));
      if (cached) show(cached);
      const fresh = await fetchFresh<Graph>(graphUrl(slug));
      if (!live) return;
      if (fresh.kind === 'ok') {
        if (fresh.data.version?.commit_sha !== cached?.version?.commit_sha || !cached) show(fresh.data);
        setSync('fresh');
      } else {
        setSync(fresh.kind);
      }
    })();
    return () => {
      live = false;
    };
  }, [slug]);

  const hidden = useMemo(() => (graph ? hiddenNodeIds(graph.nodes, collapsed) : new Set<string>()), [graph, collapsed]);
  const memberships = useMemo(() => clustersByNode(graph?.clusters ?? []), [graph]);
  const toggleGroup = useCallback(
    (id: string) =>
      setCollapsed((prev) => {
        const next = new Set(prev);
        if (!next.delete(id)) next.add(id);
        return next;
      }),
    [],
  );
  const toggleCluster = (name: string) =>
    setShownClusters((prev) => {
      const next = new Set(prev);
      if (!next.delete(name)) next.add(name);
      return next;
    });

  const note = graph?.nodes.find((n) => n.id === openNote) ?? null;
  const date = formatDate(graph?.version?.committed_at);

  return (
    <main className="app">
      {/* The site path (site-shell fills it at the edge, see worker.js). Empty as built, so the
          line stays hidden when site-shell is absent; graph notes is one page, so no tail crumbs. */}
      <site-slot name="site-path" data-tail="[]" dangerouslySetInnerHTML={SITE_PATH_FALLBACK} suppressHydrationWarning />
      <div className="stage">
        <header className="bar">
          <select
            className="graph-picker"
            value={slug ?? ''}
            onChange={(e) => {
              remember(e.target.value);
              showInUrl(e.target.value);
              setSlug(e.target.value);
            }}
            aria-label="Graph"
          >
            {list.map((g) => (
              <option key={g.slug} value={g.slug}>
                {g.title}
              </option>
            ))}
          </select>
          <button className="chip" onClick={() => setDrawerOpen((o) => !o)}>
            Clusters{graph ? ` (${graph.clusters.length})` : ''}
          </button>
          {/* Defined by site-shell's site.js; an empty element where site-shell is absent (next dev). */}
          <site-theme-picker hide-label="" />
        </header>

        <div className="status">
          {graph && offlineReady && <span className="badge ok">✓ Offline ready · graph from {date}</span>}
          {graph && !offlineReady && <span className="badge">Graph from {date}</span>}
          {sync === 'offline' && <span className="badge warn">Offline: showing the saved copy</span>}
          {sync === 'signin' && (
            <a className="badge warn" href="/graph/signin">
              Sign in to refresh
            </a>
          )}
          {sync === 'error' && <span className="badge warn">Could not refresh; showing the saved copy</span>}
          {update && (
            <button className="badge update" onClick={() => applyUpdate(update)}>
              Update ready, tap to reload
            </button>
          )}
        </div>

        <div className="canvas">
          {graph ? (
            <ReactFlowProvider>
              <GraphView
                graph={graph}
                collapsed={collapsed}
                hidden={hidden}
                shownClusters={shownClusters}
                focusCluster={focusCluster}
                onToggleGroup={toggleGroup}
                onOpenNote={setOpenNote}
              />
            </ReactFlowProvider>
          ) : (
            <p className="empty">
              {sync === 'loading' ? 'Loading…' : sync === 'signin' ? 'Sign in to load the graph.' : 'No saved copy yet. Open once while online.'}
            </p>
          )}
        </div>

        {drawerOpen && graph && (
          <aside className="drawer">
            <h2>Clusters</h2>
            {graph.clusters.length === 0 && <p className="muted">No clusters. Add #tags on a note’s last line.</p>}
            <ul>
              {graph.clusters.map((c) => (
                <li key={c.name}>
                  <label>
                    <input type="checkbox" checked={shownClusters.has(c.name)} onChange={() => toggleCluster(c.name)} />
                    <span className="swatch" style={{ background: clusterColor(c) }} />#{c.name}
                    <span className="muted"> {c.members.length}</span>
                  </label>
                  <button className="link" onClick={() => setFocusCluster(c.name)}>
                    focus
                  </button>
                </li>
              ))}
            </ul>
            <div className="drawer-actions">
              <button className="link" onClick={() => setShownClusters(new Set(graph.clusters.map((c) => c.name)))}>
                show all
              </button>
              <button className="link" onClick={() => setShownClusters(new Set())}>
                hide all
              </button>
            </div>
            <p className="muted small">
              App {BUILD_VERSION.slice(0, 7)}
              {BUILD_DATE ? ` · built ${formatDate(BUILD_DATE)}` : ''}
            </p>
          </aside>
        )}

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
