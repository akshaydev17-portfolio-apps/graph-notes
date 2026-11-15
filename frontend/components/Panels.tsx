'use client';

/**
 * Side panels: a graph's history (preview and restore any version) and the trash
 * (restore a deleted graph, or delete it for good). Both read the network, so the
 * page shows them only online.
 */
import { useCallback, useEffect, useState } from 'react';

import { DeleteForeverDialog } from '@/components/Dialogs';
import { listTrash, listVersions, TRASH_DAYS, type VersionRow } from '@/lib/api';
import type { GraphSummary } from '@/lib/graph';

const ACTIONS: Record<string, string> = {
  import: 'Imported from the canvas file',
  create: 'Created',
  save: 'Saved',
  rename: 'Renamed',
  restore: 'Restored',
  delete: 'Moved to trash',
  undelete: 'Back from trash',
  publish: 'Made public',
  unpublish: 'Made private',
};

export function when(iso: string | undefined): string {
  if (!iso) return 'unknown date';
  const d = new Date(iso);
  return Number.isNaN(d.getTime())
    ? iso
    : d.toLocaleString(undefined, { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
}

function PanelHead({ title, onClose }: { title: string; onClose: () => void }) {
  return (
    <header className="panel-head">
      <h2>{title}</h2>
      <button className="icon-button" onClick={onClose} aria-label="Close">×</button>
    </header>
  );
}

export function HistoryPanel(props: {
  slug: string;
  head: number | null;
  viewing: number | null;
  onView: (n: number) => void;
  onClose: () => void;
}) {
  const { slug, head } = props;
  const [rows, setRows] = useState<VersionRow[]>([]);
  const [more, setMore] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  const load = useCallback(
    async (before?: number) => {
      const res = await listVersions(slug, before);
      if (res.kind !== 'ok') {
        setProblem(res.kind === 'offline' ? 'Offline: history needs a connection.' : res.kind === 'signin' ? 'Sign in to see the history.' : 'Could not load the history.');
        return;
      }
      setProblem(null);
      setRows((prev) => (before ? [...prev, ...res.data.versions] : res.data.versions));
      setMore(res.data.versions.length === 100);
    },
    [slug],
  );
  // Reloads whenever the graph gets a new version, so a save or restore shows up at once.
  useEffect(() => {
    void load();
  }, [load, head]);

  return (
    <aside className="panel" aria-label="History">
      <PanelHead title="History" onClose={props.onClose} />
      <p className="muted small-print">Every save is kept. View one to see it, then restore it as the newest version.</p>
      {problem && <p className="form-error">{problem}</p>}
      <ol className="versions">
        {rows.map((v) => (
          <li key={v.n} className={v.n === props.viewing ? 'current' : undefined}>
            <button className="version" onClick={() => props.onView(v.n)} aria-current={v.n === props.viewing ? 'true' : undefined}>
              <span className="version-n">v{v.n}</span>
              <span className="version-what">
                {ACTIONS[v.action] ?? v.action}
                {v.n === head && <span className="pill">current</span>}
                {v.note && <span className="muted"> · {v.note}</span>}
              </span>
              <span className="version-when muted">
                {when(v.saved_at)} · {v.saved_by}
              </span>
            </button>
          </li>
        ))}
      </ol>
      {more && (
        <button className="link" onClick={() => load(rows[rows.length - 1]?.n)}>
          Older versions
        </button>
      )}
    </aside>
  );
}

/** `onRestore` and `onDeleteForever` resolve to an error message, or null when done. */
export function TrashPanel({
  onRestore,
  onDeleteForever,
  onClose,
}: {
  onRestore: (slug: string) => Promise<string | null>;
  onDeleteForever: (graph: GraphSummary) => Promise<string | null>;
  onClose: () => void;
}) {
  const [graphs, setGraphs] = useState<GraphSummary[] | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<GraphSummary | null>(null);

  const load = useCallback(async () => {
    const res = await listTrash();
    if (res.kind === 'ok') setGraphs(res.data.graphs);
    else setProblem(res.kind === 'offline' ? 'Offline: the trash needs a connection.' : 'Could not load the trash.');
  }, []);
  useEffect(() => {
    void load();
  }, [load]);

  return (
    <aside className="panel" aria-label="Trash">
      <PanelHead title="Trash" onClose={onClose} />
      <p className="muted small-print">Graphs are removed automatically after {TRASH_DAYS} days in the trash.</p>
      {problem && <p className="form-error">{problem}</p>}
      {graphs?.length === 0 && <p className="muted">The trash is empty.</p>}
      <ul className="trash">
        {graphs?.map((g) => (
          <li key={g.slug}>
            <span className="trash-what">
              <strong>{g.title}</strong>
              <span className="muted small-print">deleted {when(g.deleted_at ?? undefined)}</span>
            </span>
            <span className="trash-actions">
              <button
                className="button"
                disabled={busy !== null}
                onClick={async () => {
                  setBusy(g.slug);
                  const failed = await onRestore(g.slug);
                  setBusy(null);
                  if (failed) setProblem(failed);
                  else void load();
                }}
              >
                {busy === g.slug ? 'Restoring…' : 'Restore'}
              </button>
              <button className="button danger-outline" disabled={busy !== null} onClick={() => setDeleting(g)}>
                Delete forever
              </button>
            </span>
          </li>
        ))}
      </ul>
      {deleting && (
        <DeleteForeverDialog
          title={deleting.title}
          slug={deleting.slug}
          onDelete={async () => {
            const failed = await onDeleteForever(deleting);
            if (!failed) {
              setProblem(null);
              void load();
            }
            return failed;
          }}
          onClose={() => setDeleting(null)}
        />
      )}
    </aside>
  );
}
