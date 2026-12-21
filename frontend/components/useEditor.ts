'use client';

/**
 * The editor's state (lib/editor.ts) wired to the network: edits save themselves
 * a moment after the last change, one save at a time, each naming the version it
 * builds on. Unsaved edits live only in this tab, which asks before it is closed
 * with any.
 */
import { useCallback, useEffect, useRef, useState } from 'react';

import { saveGraph, versionNumber } from '@/lib/api';
import type { CanvasDoc } from '@/lib/canvas';
import {
  edited,
  isDirty,
  keptMine,
  loaded,
  needsSave,
  rebased,
  notSent,
  redone,
  renamed,
  retry,
  sending,
  sent,
  undone,
  unsaved,
  type Editor,
} from '@/lib/editor';
import type { GraphResponse } from '@/lib/graphData';

export const SAVE_DELAY_MS = 800;
const RETRY_MS = 10_000;

export function useEditor(source: GraphResponse | null, onSaved: (res: GraphResponse) => void) {
  const [editor, setEditor] = useState<Editor | null>(null);
  const current = useRef(editor);
  current.current = editor;
  const saved = useRef(onSaved);
  saved.current = onSaved;
  const leavingAllowed = useRef(false);

  // Take the server's copy for a new graph, or a newer version while nothing here is unsaved.
  useEffect(() => {
    const n = versionNumber(source?.version);
    const prev = current.current;
    if (!source?.canvas || n === null) {
      if (prev && prev.slug !== source?.slug) setEditor(null);
      return;
    }
    if (prev && prev.slug === source.slug && (prev.base === n || isDirty(prev) || prev.sending)) return;
    const next = loaded(source.slug, n, source.canvas, source.title);
    current.current = next;
    setEditor(next);
  }, [source]);

  const save = useCallback(async () => {
    const e = current.current;
    if (!e || !needsSave(e)) return;
    const next = sending(e);
    current.current = next;
    setEditor(next);
    const res = await saveGraph(e.slug, e.base, unsaved(e));
    setEditor((cur) => {
      if (!cur || cur.slug !== e.slug || !cur.sending) return cur;
      if (res.kind === 'ok') return sent(cur, versionNumber(res.data.version) ?? cur.base);
      if (res.kind === 'conflict') return notSent(cur, { kind: 'conflict', head: res.head });
      if (res.kind === 'error') return notSent(cur, { kind: 'error', message: res.message });
      return notSent(cur, { kind: res.kind });
    });
    if (res.kind === 'ok') saved.current({ ...res.data, canvas: e.doc });
  }, []);

  useEffect(() => {
    if (!editor || !needsSave(editor)) return;
    const timer = setTimeout(() => void save(), SAVE_DELAY_MS);
    return () => clearTimeout(timer);
  }, [editor, save]);

  // The server was unreachable though the browser says it is online: try again now and then.
  useEffect(() => {
    if (editor?.status.kind !== 'offline') return;
    const timer = setTimeout(() => setEditor((e) => (e && e.status.kind === 'offline' && navigator.onLine ? retry(e) : e)), RETRY_MS);
    return () => clearTimeout(timer);
  }, [editor]);

  useEffect(() => {
    const online = () => setEditor((e) => (e && e.status.kind === 'offline' ? retry(e) : e));
    const leaving = (event: BeforeUnloadEvent) => {
      const e = current.current;
      if (!leavingAllowed.current && e && (isDirty(e) || e.sending)) event.preventDefault();
    };
    window.addEventListener('online', online);
    window.addEventListener('beforeunload', leaving);
    return () => {
      window.removeEventListener('online', online);
      window.removeEventListener('beforeunload', leaving);
    };
  }, []);

  // The same functions for as long as the page is open (made once, kept in state), so that what is built
  // from them (the canvas's handlers, the keyboard shortcuts) is not rebuilt on every render: a new `edit`
  // used to reach every card on the canvas and redraw it (docs/adr/0003-cards-redraw-only-when-they-change.md).
  // None of them may read `editor` from the render that made it: each asks React for the editor as it is when
  // the change is applied (setEditor's updater), or goes through a ref.
  const [actions] = useState(() => {
    const update = (step: (e: Editor) => Editor) => setEditor((e) => (e ? step(e) : e));
    return {
      edit: (change: (doc: CanvasDoc) => CanvasDoc, key?: string) => update((e) => edited(e, change(e.doc), key ?? null)),
      undo: () => update(undone),
      /** The server moved the graph to `version` without changing its content (visibility). */
      rebase: (version: number) => update((e) => rebased(e, version)),
      redo: () => update(redone),
      rename: (title: string) => update((e) => renamed(e, title)),
      retry: () => update(retry),
      keepMine: () => update(keptMine),
      /** The reader already agreed to drop unsaved edits: leaving the page asks nothing more. */
      allowLeaving: () => {
        leavingAllowed.current = true;
      },
      /** Conflict, "load theirs" (or any reload that should drop local edits). */
      reset: (res: GraphResponse) => {
        const n = versionNumber(res.version);
        if (!res.canvas || n === null) return;
        const next = loaded(res.slug, n, res.canvas, res.title);
        current.current = next;
        setEditor(next);
      },
    };
  });
  return { editor, ...actions };
}
