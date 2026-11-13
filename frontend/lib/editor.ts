/**
 * The editor's state as plain data and the transitions between states, so the
 * save loop's rules are testable without React (lib/editor.test.ts).
 *
 * `saved` is what D1 holds at version `base`, or null when this tab has not seen
 * that version (after "keep mine"); `doc`/`title` are what the reader sees. They
 * differ while edits are unsaved, and the page saves (`sending`) after a short
 * pause. A save names `base`, so a save from a stale copy comes back as a conflict
 * instead of overwriting someone else's version.
 */
import type { CanvasDoc } from './canvas.ts';
import type { GraphSummary } from './graph.ts';

export type SaveStatus =
  | { kind: 'saved' }
  | { kind: 'saving' }
  | { kind: 'offline' }
  | { kind: 'signin' }
  | { kind: 'error'; message: string }
  | { kind: 'conflict'; head: GraphSummary };

type Snapshot = { doc: CanvasDoc; title: string };

export type Editor = {
  slug: string;
  base: number;
  saved: Snapshot | null;
  doc: CanvasDoc;
  title: string;
  past: CanvasDoc[];
  future: CanvasDoc[];
  typing: { key: string; at: number } | null;
  sending: Snapshot | null;
  status: SaveStatus;
};

/** How long a run of edits with the same key (typing into one field) stays one undo step. */
export const COALESCE_MS = 1500;
export const UNDO_LIMIT = 200;

export function loaded(slug: string, base: number, doc: CanvasDoc, title: string): Editor {
  return { slug, base, saved: { doc, title }, doc, title, past: [], future: [], typing: null, sending: null, status: { kind: 'saved' } };
}

export function isDirty(e: Editor): boolean {
  return e.saved === null || e.doc !== e.saved.doc || e.title !== e.saved.title;
}

/** What a save sends: each part that differs from what D1 holds at `base`, and both when that is unknown. */
export function unsaved(e: Editor): { canvas?: CanvasDoc; title?: string } {
  return {
    canvas: e.doc !== e.saved?.doc ? e.doc : undefined,
    title: e.title !== e.saved?.title ? e.title : undefined,
  };
}

/** Ready to send: changes waiting, nothing in flight, and nothing the reader must resolve first. */
export function needsSave(e: Editor): boolean {
  return isDirty(e) && !e.sending && e.status.kind === 'saved';
}

export function edited(e: Editor, doc: CanvasDoc, key: string | null = null, now = Date.now()): Editor {
  if (doc === e.doc) return e;
  const sameRun = key !== null && e.typing?.key === key && now - e.typing.at < COALESCE_MS;
  return {
    ...e,
    doc,
    past: sameRun ? e.past : [...e.past, e.doc].slice(-UNDO_LIMIT),
    future: [],
    typing: key === null ? null : { key, at: now },
  };
}

export function undone(e: Editor): Editor {
  const previous = e.past[e.past.length - 1];
  if (!previous) return e;
  return { ...e, doc: previous, past: e.past.slice(0, -1), future: [e.doc, ...e.future], typing: null };
}

export function redone(e: Editor): Editor {
  const [next, ...rest] = e.future;
  if (!next) return e;
  return { ...e, doc: next, past: [...e.past, e.doc], future: rest, typing: null };
}

export function renamed(e: Editor, title: string): Editor {
  return { ...e, title };
}

export function sending(e: Editor): Editor {
  return { ...e, sending: { doc: e.doc, title: e.title }, status: { kind: 'saving' } };
}

/** D1 has the sent copy as `version`. */
export function sent(e: Editor, version: number): Editor {
  if (!e.sending) return e;
  return { ...e, base: version, saved: e.sending, sending: null, status: { kind: 'saved' } };
}

export function notSent(e: Editor, status: Exclude<SaveStatus, { kind: 'saved' | 'saving' }>): Editor {
  return { ...e, sending: null, status };
}

/**
 * D1 moved this graph to `version` without changing its content or title (it was
 * made public or private): build on it. Only while nothing is unsaved or in flight.
 */
export function rebased(e: Editor, version: number): Editor {
  return isDirty(e) || e.sending ? e : { ...e, base: version };
}

/** Try again (back online, signed in again, or the reader asked). */
export function retry(e: Editor): Editor {
  return e.status.kind === 'saving' || e.status.kind === 'conflict' ? e : { ...e, status: { kind: 'saved' } };
}

/** Conflict, "keep mine": build on the newer version, which this tab never loaded, so the next save sends all of this copy over it. */
export function keptMine(e: Editor): Editor {
  if (e.status.kind !== 'conflict') return e;
  const n = e.status.head.version?.n;
  return typeof n === 'number' ? { ...e, base: n, saved: null, status: { kind: 'saved' } } : e;
}
