'use client';

/**
 * The editor's state (lib/editor.ts) wired to the network: edits save themselves
 * a moment after the last change, one save at a time, each naming the version it
 * builds on. Until D1 confirms them, unsaved edits are also kept in localStorage,
 * so a closed tab or a sign-in round trip offers them back.
 */
import { useCallback, useEffect, useRef, useState } from 'react';

import { saveGraph, versionNumber } from '@/lib/api';
import type { CanvasDoc } from '@/lib/canvas';
import {
  draftKey,
  draftOf,
  edited,
  isDirty,
  keptMine,
  loaded,
  needsSave,
  notSent,
  readDraft,
  redone,
  renamed,
  retry,
  sending,
  sent,
  undone,
  type Draft,
  type Editor,
} from '@/lib/editor';
import type { GraphResponse } from '@/lib/graphData';

export const SAVE_DELAY_MS = 800;
const RETRY_MS = 10_000;

function storage(): Storage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null; // storage blocked: drafts are simply not kept
  }
}

export function useEditor(source: GraphResponse | null, onSaved: (res: GraphResponse) => void) {
  const [editor, setEditor] = useState<Editor | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const current = useRef(editor);
  current.current = editor;
  const offering = useRef(draft);
  offering.current = draft;
  const saved = useRef(onSaved);
  saved.current = onSaved;

  // Take the server's copy for a new graph, or a newer version while nothing here is unsaved.
  // Only then is a draft left by an earlier visit worth offering (never after a save of ours).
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
    setDraft(readDraft(storage()?.getItem(draftKey(source.slug)) ?? null, next.saved));
  }, [source]);

  // Keep unsaved edits on this device; drop them once saved (unless one is being offered).
  useEffect(() => {
    if (!editor) return;
    const timer = setTimeout(() => {
      const d = draftOf(editor);
      if (d) storage()?.setItem(draftKey(editor.slug), JSON.stringify(d));
      else if (!offering.current) storage()?.removeItem(draftKey(editor.slug));
    }, 300);
    return () => clearTimeout(timer);
  }, [editor]);

  const save = useCallback(async () => {
    const e = current.current;
    if (!e || !needsSave(e)) return;
    const next = sending(e);
    current.current = next;
    setEditor(next);
    const change = {
      canvas: e.doc !== e.saved.doc ? e.doc : undefined,
      title: e.title !== e.saved.title ? e.title : undefined,
    };
    const res = await saveGraph(e.slug, e.base, change);
    setEditor((cur) => {
      if (!cur || cur.slug !== e.slug || !cur.sending) return cur;
      if (res.kind === 'ok') return sent(cur, versionNumber(res.data.version) ?? cur.base, res.data.title);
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
      if (e && (isDirty(e) || e.sending)) event.preventDefault();
    };
    window.addEventListener('online', online);
    window.addEventListener('beforeunload', leaving);
    return () => {
      window.removeEventListener('online', online);
      window.removeEventListener('beforeunload', leaving);
    };
  }, []);

  const update = (step: (e: Editor) => Editor) => setEditor((e) => (e ? step(e) : e));
  return {
    editor,
    draft,
    edit: (change: (doc: CanvasDoc) => CanvasDoc, key?: string) => update((e) => edited(e, change(e.doc), key ?? null)),
    undo: () => update(undone),
    redo: () => update(redone),
    rename: (title: string) => update((e) => renamed(e, title)),
    retry: () => update(retry),
    keepMine: () => update(keptMine),
    /** Conflict, "load theirs" (or any reload that should drop local edits). */
    reset: (res: GraphResponse) => {
      const n = versionNumber(res.version);
      if (!res.canvas || n === null) return;
      storage()?.removeItem(draftKey(res.slug));
      setDraft(null);
      const next = loaded(res.slug, n, res.canvas, res.title);
      current.current = next;
      setEditor(next);
    },
    restoreDraft: () => {
      const d = offering.current;
      setDraft(null);
      if (d) update((e) => edited(renamed(e, d.title), d.doc));
    },
    discardDraft: () => {
      const e = current.current;
      setDraft(null);
      if (e) storage()?.removeItem(draftKey(e.slug));
    },
  };
}
