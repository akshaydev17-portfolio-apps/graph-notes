'use client';

/**
 * Side panels: a graph's history (preview and restore any version), the trash
 * (restore a deleted graph, or delete it for good), and the graph's image library
 * (upload, see which cards show each image, open one, add it to the selected note,
 * Delete image). All read the network, so the page shows them only online.
 */
import { useCallback, useEffect, useRef, useState, type DragEvent } from 'react';

import { DeleteForeverDialog } from '@/components/Dialogs';
import { useFullView } from '@/components/ImageViewer';
import { listTrash, listVersions, TRASH_DAYS, type VersionRow } from '@/lib/api';
import type { GraphSummary } from '@/lib/graph';
import { API_BASE } from '@/lib/graphData';
import { describeImage, formatBytes, ownImageUrl, type LibraryImage } from '@/lib/images';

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
  'delete-image': 'Image deleted',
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
  const [graphs, setGraphs] = useState<(GraphSummary & { images?: number })[] | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<(GraphSummary & { images?: number }) | null>(null);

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
      <p className="muted small-print">Graphs and their images are removed automatically after {TRASH_DAYS} days in the trash.</p>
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
          images={deleting.images ?? 0}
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

/** An upload into the library (or a failure), as the panel and the inspector list it. */
export type UploadRow = { id: string; name: string; bytes?: number; progress?: number; error?: string; cleaned?: boolean };

/** One upload's row: progress with Cancel, or why it was not added with Try another… and Dismiss. */
export function UploadLine({ row, onCancel, onDismiss, onRetry }: { row: UploadRow; onCancel: () => void; onDismiss: () => void; onRetry?: () => void }) {
  if (row.error) {
    return (
      <li className="image-row failed">
        <span className="image-what">
          <strong>⚠ {row.name}: not added</strong>
          <span className="small-print">{row.error}</span>
          <span className="image-actions">
            {onRetry && <button className="link" onClick={onRetry}>Try another…</button>}
            <button className="link" onClick={onDismiss}>Dismiss</button>
          </span>
        </span>
      </li>
    );
  }
  const percent = Math.round((row.progress ?? 0) * 100);
  return (
    <li className="image-row uploading">
      <span className="image-what">
        <strong>{row.name}</strong>
        <span className="small-print muted">
          Uploading {percent}%{row.bytes ? ` · ${formatBytes(row.bytes)}` : ''}
          {row.cleaned ? ', metadata removed' : ''}
        </span>
        <span className="upload-bar" role="progressbar" aria-label={`Uploading ${row.name}`} aria-valuenow={percent} aria-valuemin={0} aria-valuemax={100}>
          <span style={{ width: `${percent}%` }} />
        </span>
        <span className="image-actions">
          <button className="link" onClick={onCancel}>Cancel</button>
        </span>
      </span>
    </li>
  );
}

/** A file picker behind a button, for images; `multiple` for the library. */
export function PickImages({ label, multiple, onPick, className }: { label: string; multiple?: boolean; onPick: (files: File[]) => void; className?: string }) {
  const input = useRef<HTMLInputElement>(null);
  return (
    <>
      <button className={className ?? 'button'} onClick={() => input.current?.click()}>{label}</button>
      <input
        ref={input}
        type="file"
        accept="image/png,image/jpeg,image/webp,image/gif,image/heic,image/heif"
        multiple={multiple}
        hidden
        onChange={(e) => {
          const files = [...(e.target.files ?? [])];
          e.target.value = '';
          if (files.length) onPick(files);
        }}
      />
    </>
  );
}

/**
 * The graph's image library, ⋯ → Images. Its rows are the library's (D1's) entries, newest first; which
 * cards show each one is worked out here from the canvas on screen (`usage`), so the server keeps no
 * references. Only the owner of the graph sees it, online, in view and edit mode.
 */
export function ImagesPanel(props: {
  slug: string;
  images: LibraryImage[] | null;
  problem: string | null;
  usage: Map<string, string[]>;
  cardTitle: (id: string) => string;
  publicGraph: boolean;
  uploads: UploadRow[];
  /** Set while one text note is selected in Edit mode: puts the image on it. */
  onAdd: ((image: LibraryImage) => void) | null;
  addTo: string | null;
  onUpload: (files: File[]) => void;
  onCancel: (id: string) => void;
  onDismiss: (id: string) => void;
  onDelete: (image: LibraryImage) => void;
  /** Why Delete is not offered right now (unsaved changes), or null. */
  deleteBlocked: string | null;
  onClose: () => void;
}) {
  const { images, usage } = props;
  const [filter, setFilter] = useState<'all' | 'unused'>('all');
  const [dragging, setDragging] = useState(false);
  const { show, viewer } = useFullView();
  const unused = (images ?? []).filter((i) => !(usage.get(i.file)?.length));
  const shown = filter === 'unused' ? unused : images ?? [];
  const files = (e: DragEvent) => e.dataTransfer.types.includes('Files');
  return (
    <aside
      className={`panel images-panel${dragging ? ' dragging' : ''}`}
      aria-label="Images"
      onDragOver={(e) => {
        if (!files(e)) return;
        e.preventDefault();
        e.stopPropagation();
        setDragging(true);
      }}
      onDragLeave={(e) => {
        if (!(e.relatedTarget as Element | null)?.closest?.('.images-panel')) setDragging(false);
      }}
      onDrop={(e) => {
        if (!files(e)) return;
        e.preventDefault();
        e.stopPropagation();
        setDragging(false);
        props.onUpload([...e.dataTransfer.files]);
      }}
    >
      <PanelHead title={images ? `Images · ${images.length}` : 'Images'} onClose={props.onClose} />
      <p className="muted small-print">
        This graph&rsquo;s pictures. A card shows one by referring to it; removing it from a card keeps it here. Delete removes it for good.
      </p>
      <div className="images-upload">
        <PickImages label="＋ Upload images…" multiple onPick={props.onUpload} />
        <span className="muted small-print">or drop files here</span>
      </div>
      {props.problem && <p className="form-error">{props.problem}</p>}
      {images && images.length > 0 && (
        <div className="filters" role="radiogroup" aria-label="Show">
          <button role="radio" aria-checked={filter === 'all'} className={`filter${filter === 'all' ? ' on' : ''}`} onClick={() => setFilter('all')}>All</button>
          <button role="radio" aria-checked={filter === 'unused'} className={`filter${filter === 'unused' ? ' on' : ''}`} onClick={() => setFilter('unused')}>
            Not on any card ({unused.length})
          </button>
        </div>
      )}
      <ul className="image-list">
        {props.uploads.map((row) => (
          <UploadLine key={row.id} row={row} onCancel={() => props.onCancel(row.id)} onDismiss={() => props.onDismiss(row.id)} />
        ))}
        {shown.map((image) => {
          const cards = usage.get(image.file) ?? [];
          const titles = cards.map((id) => props.cardTitle(id) || 'Untitled note');
          return (
            <li key={image.file} className="image-row">
              <img className="image-thumb" src={ownImageUrl(props.slug, image.file, API_BASE)} alt="" loading="lazy" />
              <span className="image-what">
                <strong className="image-name">{image.name}</strong>
                <span className="small-print muted">{describeImage(image)}</span>
                <span className="small-print image-usage">
                  {cards.length ? `On ${cards.length} card${cards.length === 1 ? '' : 's'}: ${titles.join(', ')}` : `Not on any card${props.publicGraph ? ' · private' : ''}`}
                </span>
                <span className="image-actions">
                  {props.onAdd && (
                    <button className="link" onClick={() => props.onAdd!(image)} title={props.addTo ? `Add to “${props.addTo}”` : undefined}>
                      Add to note
                    </button>
                  )}
                  <button
                    className="link"
                    onClick={(e) => show((e.currentTarget.closest('li')!.querySelector('img.image-thumb') as HTMLImageElement))}
                  >
                    Open
                  </button>
                  <button className="link danger-link" disabled={props.deleteBlocked !== null} title={props.deleteBlocked ?? undefined} onClick={() => props.onDelete(image)}>
                    Delete…
                  </button>
                </span>
              </span>
            </li>
          );
        })}
      </ul>
      {images?.length === 0 && props.uploads.length === 0 && <p className="muted">No images yet.</p>}
      {filter === 'unused' && images && unused.length === 0 && <p className="muted">Every image is on a card.</p>}
      {props.publicGraph && <p className="muted small-print images-public">This graph is public: images on its cards are public. The rest stay private.</p>}
      {viewer}
    </aside>
  );
}
