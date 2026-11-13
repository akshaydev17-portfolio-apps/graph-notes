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
  /** Who can see the graph, and the control that changes it (held while changes are saving). */
  visibility: 'private' | 'public';
  onVisibility: () => void;
  visibilityReady: boolean;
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
      <span className="tool-sep" aria-hidden />
      <button
        className={`tool visibility ${props.visibility}`}
        onClick={props.onVisibility}
        disabled={!props.visibilityReady}
        title={props.visibilityReady ? (props.visibility === 'public' ? 'Public: anyone can view it. Make it private…' : 'Private: only you can see it. Make it public…') : 'Saving your changes first'}
        aria-label={props.visibility === 'public' ? 'Public. Make private' : 'Private. Make public'}
      >
        <VisibilityIcon visibility={props.visibility} />
        <span className="tool-word">{props.visibility === 'public' ? 'Public' : 'Private'}</span>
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

/** A padlock for private, a globe for public. */
export function VisibilityIcon({ visibility }: { visibility: 'private' | 'public' }) {
  return visibility === 'public' ? (
    <svg width="15" height="15" viewBox="0 0 24 24" aria-hidden>
      <circle cx="12" cy="12" r="9" fill="none" stroke="currentColor" strokeWidth="2" />
      <path d="M3 12h18M12 3c2.5 2.8 3.8 5.8 3.8 9s-1.3 6.2-3.8 9c-2.5-2.8-3.8-5.8-3.8-9s1.3-6.2 3.8-9z" fill="none" stroke="currentColor" strokeWidth="2" />
    </svg>
  ) : (
    <svg width="15" height="15" viewBox="0 0 24 24" aria-hidden>
      <rect x="5" y="10.5" width="14" height="10" rx="2" fill="none" stroke="currentColor" strokeWidth="2" />
      <path d="M8 10.5V8a4 4 0 0 1 8 0v2.5" fill="none" stroke="currentColor" strokeWidth="2" />
    </svg>
  );
}
