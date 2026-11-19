'use client';

/**
 * The graph menu's dialogs (new graph, rename, move to trash, visibility), the
 * trash's Delete forever and the image library's Delete image. Native <dialog>
 * (focus trapped, Escape closes), one at a time.
 */
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';

import { slugFor, TRASH_DAYS } from '@/lib/api';
import { describeImage, type LibraryImage } from '@/lib/images';

function Modal({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current;
    if (dialog && !dialog.open) dialog.showModal();
  }, []);
  return (
    <dialog ref={ref} className="modal" onClose={onClose} onCancel={onClose} aria-label={title}>
      <h2>{title}</h2>
      {children}
    </dialog>
  );
}

type Submit = () => Promise<string | null>; // an error message, or null when done

function useSubmit(run: Submit, onDone: () => void) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    const problem = await run();
    setBusy(false);
    if (problem) setError(problem);
    else onDone();
  };
  return { busy, error, submit };
}

export function NewGraphDialog({ onCreate, onClose }: { onCreate: (slug: string, title: string) => Promise<string | null>; onClose: () => void }) {
  const [title, setTitle] = useState('');
  const [slug, setSlug] = useState('');
  const [slugTouched, setSlugTouched] = useState(false);
  const shownSlug = slugTouched ? slug : slugFor(title);
  const { busy, error, submit } = useSubmit(() => onCreate(shownSlug, title), onClose);
  return (
    <Modal title="New graph" onClose={onClose}>
      <form onSubmit={submit}>
        <label className="field">
          <span className="field-label">Title</span>
          <input className="input" autoFocus required maxLength={120} value={title} onChange={(e) => setTitle(e.target.value)} />
        </label>
        <label className="field">
          <span className="field-label">
            Address <span className="field-hint">· /graph/?g=…, and the file name in the Obsidian export; fixed once made</span>
          </span>
          <input
            className="input mono"
            required
            pattern="[a-z0-9][a-z0-9\-]{0,62}"
            title="Lowercase letters, digits and -"
            value={shownSlug}
            onChange={(e) => {
              setSlugTouched(true);
              setSlug(e.target.value.toLowerCase());
            }}
          />
        </label>
        {error && <p className="form-error">{error}</p>}
        <div className="modal-actions">
          <button type="button" className="button" onClick={onClose}>Cancel</button>
          <button className="button primary" disabled={busy || !title.trim()}>{busy ? 'Creating…' : 'Create'}</button>
        </div>
      </form>
    </Modal>
  );
}

export function RenameDialog({ current, onRename, onClose }: { current: string; onRename: (title: string) => Promise<string | null>; onClose: () => void }) {
  const [title, setTitle] = useState(current);
  const { busy, error, submit } = useSubmit(() => onRename(title), onClose);
  return (
    <Modal title="Rename graph" onClose={onClose}>
      <form onSubmit={submit}>
        <label className="field">
          <span className="field-label">Title</span>
          <input className="input" autoFocus required maxLength={120} value={title} onChange={(e) => setTitle(e.target.value)} />
        </label>
        {error && <p className="form-error">{error}</p>}
        <div className="modal-actions">
          <button type="button" className="button" onClick={onClose}>Cancel</button>
          <button className="button primary" disabled={busy || !title.trim() || title.trim() === current}>Rename</button>
        </div>
      </form>
    </Modal>
  );
}

export function TrashDialog({ title, onTrash, onClose }: { title: string; onTrash: () => Promise<string | null>; onClose: () => void }) {
  const { busy, error, submit } = useSubmit(onTrash, onClose);
  return (
    <Modal title="Move to trash" onClose={onClose}>
      <form onSubmit={submit}>
        <p>
          Move <strong>{title}</strong> to the trash? It leaves the graph list and the Obsidian export. Its history is kept,
          and ⋯ → Trash brings it back for {TRASH_DAYS} days. After that it is deleted for good.
        </p>
        {error && <p className="form-error">{error}</p>}
        <div className="modal-actions">
          <button type="button" className="button" onClick={onClose}>Cancel</button>
          <button className="button danger" autoFocus disabled={busy}>Move to trash</button>
        </div>
      </form>
    </Modal>
  );
}

/** The one action here that cannot be undone, so Cancel has the focus and the button says what it does. */
export function DeleteForeverDialog({ title, slug, images = 0, onDelete, onClose }: { title: string; slug: string; images?: number; onDelete: () => Promise<string | null>; onClose: () => void }) {
  const { busy, error, submit } = useSubmit(onDelete, onClose);
  return (
    <Modal title="Delete forever" onClose={onClose}>
      <form onSubmit={submit}>
        <p>
          Delete <strong>{title}</strong>, its whole history{images > 0 ? <> and its {images} image{images === 1 ? '' : 's'}</> : null} for good? Its
          address, <code>{slug}</code>, becomes free for a new graph.
        </p>
        <p>
          <strong>This cannot be undone.</strong>
        </p>
        {error && <p className="form-error">{error}</p>}
        <div className="modal-actions">
          <button type="button" className="button" autoFocus onClick={onClose}>Cancel</button>
          <button className="button danger" disabled={busy}>{busy ? 'Deleting…' : 'Delete forever'}</button>
        </div>
      </form>
    </Modal>
  );
}

/** Making a graph public or private again: what changes for whom, said before it happens. */
export function VisibilityDialog({
  title,
  making,
  onConfirm,
  onClose,
}: {
  title: string;
  making: 'public' | 'private';
  onConfirm: () => Promise<string | null>;
  onClose: () => void;
}) {
  const { busy, error, submit } = useSubmit(onConfirm, onClose);
  return (
    <Modal title={making === 'public' ? 'Make this graph public' : 'Make this graph private'} onClose={onClose}>
      <form onSubmit={submit}>
        {making === 'public' ? (
          <p>
            Anyone will be able to view the current version of <strong>{title}</strong>, signed in or not, read-only, at its
            public page. Its history, its trash and your email stay private, and only you can edit it.
          </p>
        ) : (
          <p>
            <strong>{title}</strong> will be visible to you alone again. Its public page and its place in other people&rsquo;s
            lists go away at once.
          </p>
        )}
        <p className="muted small-print">Either way the change is kept in the graph&rsquo;s history.</p>
        {error && <p className="form-error">{error}</p>}
        <div className="modal-actions">
          <button type="button" className="button" onClick={onClose}>Cancel</button>
          <button className="button primary" autoFocus disabled={busy}>{making === 'public' ? 'Make public' : 'Make private'}</button>
        </div>
      </form>
    </Modal>
  );
}

/** A device that is offline cannot hear of the delete until it next syncs (lib/offlineImages.ts). */
const OTHER_DEVICES = 'Copies saved for offline on your other devices go the next time they are online.';

/**
 * Delete image: the one way an image leaves a graph's library, and it cannot be undone. It names every
 * card that shows the image (they lose it, as one new version), so Cancel has the focus.
 */
export function DeleteImageDialog({
  image,
  thumb,
  graphTitle,
  cards,
  publicGraph,
  notice,
  onDelete,
  onClose,
}: {
  image: LibraryImage;
  thumb: string;
  graphTitle: string;
  cards: string[];
  publicGraph: boolean;
  /** Said first when the dialog was rebuilt because the graph moved on. */
  notice?: string;
  onDelete: () => Promise<string | null>;
  onClose: () => void;
}) {
  const { busy, error, submit } = useSubmit(onDelete, onClose);
  return (
    <Modal title="Delete image" onClose={onClose}>
      <form onSubmit={submit}>
        {notice && <p className="form-notice">{notice}</p>}
        <div className="delete-image-what">
          <img src={thumb} alt="" />
          <span>
            <strong>{image.name}</strong>
            <span className="muted small-print">{describeImage(image)}</span>
          </span>
        </div>
        {cards.length > 0 ? (
          <>
            <p>
              Delete it from <strong>{graphTitle}</strong> for good? It is on {cards.length} card{cards.length === 1 ? '' : 's'}, and will be
              removed from {cards.length === 1 ? 'it' : 'them'}:
            </p>
            <ul className="delete-image-cards">
              {cards.map((title, i) => (
                <li key={i}><strong>{title}</strong></li>
              ))}
            </ul>
            <p className="muted small-print">
              Older versions in History will show &ldquo;Image removed&rdquo;.{publicGraph ? ' It leaves the public page at once.' : ''} {OTHER_DEVICES}
            </p>
          </>
        ) : (
          <>
            <p>
              Delete it from <strong>{graphTitle}</strong> for good? It isn&rsquo;t on any card.
            </p>
            <p className="muted small-print">Older versions in History that show it will show &ldquo;Image removed&rdquo;. {OTHER_DEVICES}</p>
          </>
        )}
        <p>
          <strong>This cannot be undone.</strong>
        </p>
        {error && <p className="form-error">{error}</p>}
        <div className="modal-actions">
          <button type="button" className="button" autoFocus onClick={onClose}>Cancel</button>
          <button className="button danger" disabled={busy}>{busy ? 'Deleting…' : 'Delete image'}</button>
        </div>
      </form>
    </Modal>
  );
}
