/**
 * Space on a section's summary (a `<details>` in a note) opens or closes it, as the browser has it do.
 * React Flow listens for Space as its hold-to-pan key, on the window in the bubble phase (its other keys
 * listen on the document), and cancels the keydown, which would keep the summary shut. React's own root is
 * the document too, so a React onKeyDown only acts once the event is already up there. So the canvas and
 * the note view each stop that one keydown on its way down, with a capture listener on their own element
 * below the document, before it reaches any of those listeners; nothing cancels it, so the browser still
 * toggles the section. Every other key, and Space anywhere else, goes on as before.
 */

/** Whether a keydown is Space on a summary (or on something inside one). */
export function isSpaceOnSummary(e: { key: string; target: EventTarget | null }): boolean {
  return e.key === ' ' && (e.target as Element | null)?.closest('summary') != null;
}

/** Keeps Space on the summaries inside `el` for the summaries; returns what undoes it. */
export function keepSpaceOnSummaries(el: Pick<HTMLElement, 'addEventListener' | 'removeEventListener'>): () => void {
  const stop = (e: KeyboardEvent) => {
    if (isSpaceOnSummary(e)) e.stopPropagation();
  };
  el.addEventListener('keydown', stop, true);
  return () => el.removeEventListener('keydown', stop, true);
}
