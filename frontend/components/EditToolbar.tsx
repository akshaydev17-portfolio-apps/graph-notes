'use client';

/** Edit mode's tools over the canvas: add a card at the middle of the view, undo, redo. */
import { useReactFlow } from '@xyflow/react';

export type NewCard = 'text' | 'group' | 'link';

export function EditToolbar(props: {
  onAdd: (type: NewCard, center: { x: number; y: number }) => void;
  onUndo: () => void;
  onRedo: () => void;
  canUndo: boolean;
  canRedo: boolean;
}) {
  const flow = useReactFlow();
  const add = (type: NewCard) => {
    const pane = document.querySelector('.react-flow')?.getBoundingClientRect();
    const center = pane ? { x: pane.left + pane.width / 2, y: pane.top + pane.height / 2 } : { x: innerWidth / 2, y: innerHeight / 2 };
    props.onAdd(type, flow.screenToFlowPosition(center));
  };
  return (
    <div className="edit-toolbar" role="toolbar" aria-label="Edit">
      <button className="tool" onClick={() => add('text')} title="Add a note (or double-click the canvas)">
        <span aria-hidden>＋</span> Note
      </button>
      <button className="tool" onClick={() => add('group')} title="Add a group box">
        <span aria-hidden>＋</span> Group
      </button>
      <button className="tool" onClick={() => add('link')} title="Add a link card">
        <span aria-hidden>＋</span> Link
      </button>
      <span className="tool-sep" aria-hidden />
      <button className="tool icon" onClick={props.onUndo} disabled={!props.canUndo} title="Undo (⌘Z)" aria-label="Undo">
        <TurnArrow />
      </button>
      <button className="tool icon" onClick={props.onRedo} disabled={!props.canRedo} title="Redo (⇧⌘Z)" aria-label="Redo">
        <TurnArrow flip />
      </button>
    </div>
  );
}

/** A curved arrow pointing back (undo); `flip` points it forward (redo). */
function TurnArrow({ flip = false }: { flip?: boolean }) {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" aria-hidden style={flip ? { transform: 'scaleX(-1)' } : undefined}>
      <path d="M9 14 4 9l5-5" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}
