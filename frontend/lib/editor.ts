/**
 * The editor's state as plain data and the transitions between states, so the
 * save loop's rules are testable without React (lib/editor.test.ts).
 *
 * `saved` is what D1 holds at version `base`; `doc`/`title` are what the reader
 * sees. They differ while edits are unsaved, and the page saves (`sending`) after
 * a short pause. A save names `base`, so a save from a stale copy comes back as a
 * conflict instead of overwriting someone else's version.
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
  saved: Snapshot;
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
  return e.doc !== e.saved.doc || e.title !== e.saved.title;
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

/**
 * D1 has the sent copy as `version`. `title` is the title D1 now holds: when this
 * save did not change the title, it may be someone else's rename, which is taken
 * unless the reader has renamed here since.
 */
export function sent(e: Editor, version: number, title: string = e.sending?.title ?? e.title): Editor {
  if (!e.sending) return e;
  const renamedHere = e.title !== e.sending.title;
  return {
    ...e,
    base: version,
    saved: { doc: e.sending.doc, title },
    title: renamedHere ? e.title : title,
    sending: null,
    status: { kind: 'saved' },
  };
}

export function notSent(e: Editor, status: Exclude<SaveStatus, { kind: 'saved' | 'saving' }>): Editor {
  return { ...e, sending: null, status };
}

/** Try again (back online, signed in again, or the reader asked). */
export function retry(e: Editor): Editor {
  return e.status.kind === 'saving' || e.status.kind === 'conflict' ? e : { ...e, status: { kind: 'saved' } };
}

/** Conflict, "keep mine": build on the newer version, so the next save puts these edits over it. */
export function keptMine(e: Editor): Editor {
  if (e.status.kind !== 'conflict') return e;
  const n = e.status.head.version?.n;
  return typeof n === 'number' ? { ...e, base: n, status: { kind: 'saved' } } : e;
}

// ── drafts: unsaved edits kept on this device until D1 has them ────────────

export type Draft = { base: number; doc: CanvasDoc; title: string; at: number };

export const draftKey = (slug: string) => `graph-notes:draft:${slug}`;

export function draftOf(e: Editor, now = Date.now()): Draft | null {
  return isDirty(e) ? { base: e.base, doc: e.doc, title: e.title, at: now } : null;
}

/** A stored draft worth offering: readable, and different from what D1 now holds. */
export function readDraft(raw: string | null, current: { doc: CanvasDoc; title: string }): Draft | null {
  if (!raw) return null;
  try {
    const draft = JSON.parse(raw) as Draft;
    if (typeof draft?.base !== 'number' || typeof draft.doc !== 'object' || typeof draft.title !== 'string') return null;
    const same = JSON.stringify(draft.doc) === JSON.stringify(current.doc) && draft.title === current.title;
    return same ? null : draft;
  } catch {
    return null;
  }
}
