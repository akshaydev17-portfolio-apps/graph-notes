'use client';

/**
 * The note view: a card's note, opened. Along the bottom of the screen as it has always been, or docked to
 * the left or the right edge like a browser's devtools, the canvas resizing to the room beside it
 * (lib/noteDock.ts: where it docks, how wide it may be). Three buttons in its header choose the place
 * (the pressed one is where it is), a handle on its inner edge resizes it (mouse, touch, or the arrow keys),
 * and both choices are remembered per browser. Below 768px it is only ever the bottom sheet, and the buttons
 * are not shown.
 *
 * `useNoteDock` is the choice; `NoteSheet` is the panel and its resize handle, to be rendered inside
 * `.workspace` next to `.canvas`: the stylesheet orders them (globals.css .sheet.docked). The open/close of
 * the note, and what it holds, stay the page's.
 */
import { useCallback, useEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent, type ReactNode } from 'react';

import { DEFAULT_DOCK, WIDTH, canDock, clampWidth, draggedWidth, parseDock, serializeDock, sideOn, widthRange, type Dock, type DockSide } from '@/lib/noteDock';
import { keepSpaceOnSummaries } from '@/lib/summarySpace';

const STORAGE_KEY = 'graph-notes:note-dock';
/** Arrow keys move the panel's edge by this much, Shift four times that. */
const KEY_STEP = 16;

/** The choice, as this browser last made it; storage that is missing or refuses leaves it for this visit only. */
function savedDock(): Dock {
  try {
    return parseDock(window.localStorage.getItem(STORAGE_KEY));
  } catch {
    return DEFAULT_DOCK;
  }
}

function remember(dock: Dock) {
  try {
    window.localStorage.setItem(STORAGE_KEY, serializeDock(dock));
  } catch {
    // Private mode, blocked or full storage: the choice holds until the page is closed.
  }
}

export type NoteDock = {
  /** Where the note sits on this screen. */
  side: DockSide;
  /** The docked panel's width on this screen. */
  width: number;
  /** The screen's width, and whether it is wide enough to dock. */
  viewport: number;
  canDock: boolean;
  /** Choose a side, or a width (`keep` false while a drag is under way: `remember` it when it ends). */
  choose: (next: Partial<Dock>, keep?: boolean) => void;
  remember: () => void;
};

export function useNoteDock(): NoteDock {
  // The default until the page has mounted (static export: storage and the window are not there to prerender).
  const [dock, setDock] = useState<Dock>(DEFAULT_DOCK);
  const [viewport, setViewport] = useState(0);
  const latest = useRef(dock);
  latest.current = dock;

  useEffect(() => {
    setDock(savedDock());
    const measure = () => setViewport(window.innerWidth);
    measure();
    window.addEventListener('resize', measure);
    return () => window.removeEventListener('resize', measure);
  }, []);

  const choose = useCallback((next: Partial<Dock>, keep = true) => {
    const now = { ...latest.current, ...next };
    latest.current = now;
    setDock(now);
    if (keep) remember(now);
  }, []);
  const keep = useCallback(() => remember(latest.current), []);

  return { side: sideOn(dock.side, viewport), width: clampWidth(dock.width, viewport), viewport, canDock: canDock(viewport), choose, remember: keep };
}

const PLACES: { side: DockSide; label: string }[] = [
  { side: 'left', label: 'Dock to the left' },
  { side: 'bottom', label: 'Dock to the bottom' },
  { side: 'right', label: 'Dock to the right' },
];

/** A screen with the part the note takes filled in. */
function PlaceIcon({ side }: { side: DockSide }) {
  const filled = { left: { x: 1.5, y: 1.5, width: 5, height: 13 }, right: { x: 9.5, y: 1.5, width: 5, height: 13 }, bottom: { x: 1.5, y: 9.5, width: 13, height: 5 } }[side];
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true" focusable="false">
      <rect x="1.5" y="1.5" width="13" height="13" rx="1.5" fill="none" stroke="currentColor" strokeWidth="1.3" />
      <rect {...filled} fill="currentColor" />
    </svg>
  );
}

/** The panel's inner edge: drag it (mouse or touch), or focus it and use the arrow keys, Home and End. */
function ResizeHandle({ side, dock }: { side: 'left' | 'right'; dock: NoteDock }) {
  const drag = useRef<{ x: number; width: number } | null>(null);
  const { min, max } = widthRange(dock.viewport);
  const [dragging, setDragging] = useState(false);

  const onPointerDown = (e: PointerEvent<HTMLDivElement>) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    e.preventDefault(); // no text selection from the drag
    e.currentTarget.setPointerCapture(e.pointerId);
    drag.current = { x: e.clientX, width: dock.width };
    setDragging(true);
  };
  const onPointerMove = (e: PointerEvent<HTMLDivElement>) => {
    if (drag.current) dock.choose({ width: draggedWidth(side, drag.current.width, e.clientX - drag.current.x, dock.viewport) }, false);
  };
  const onPointerEnd = () => {
    if (!drag.current) return;
    drag.current = null;
    setDragging(false);
    dock.remember();
  };
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    // The arrow points where the edge moves: away from the screen's edge widens the panel.
    const outward = side === 'left' ? 'ArrowRight' : 'ArrowLeft';
    const inward = side === 'left' ? 'ArrowLeft' : 'ArrowRight';
    const step = e.shiftKey ? 4 * KEY_STEP : KEY_STEP;
    const next = e.key === outward ? dock.width + step : e.key === inward ? dock.width - step : e.key === 'Home' ? min : e.key === 'End' ? max : null;
    if (next === null) return;
    e.preventDefault();
    e.stopPropagation();
    dock.choose({ width: clampWidth(next, dock.viewport) });
  };

  return (
    <div
      className={`sheet-resize dock-${side}${dragging ? ' dragging' : ''}`}
      role="separator"
      aria-orientation="vertical"
      aria-label="Resize note"
      aria-valuemin={min}
      aria-valuemax={max}
      aria-valuenow={dock.width}
      aria-valuetext={`${dock.width} pixels wide`}
      tabIndex={0}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerEnd}
      onPointerCancel={onPointerEnd}
      onLostPointerCapture={onPointerEnd}
      onKeyDown={onKeyDown}
      onDoubleClick={() => dock.choose({ width: clampWidth(WIDTH.start, dock.viewport) })}
    />
  );
}

export function NoteSheet({ dock, onClose, children }: { dock: NoteDock; onClose: () => void; children: ReactNode }) {
  const docked = dock.side === 'left' || dock.side === 'right' ? dock.side : null;
  const body = useRef<HTMLDivElement>(null);
  useEffect(() => (body.current ? keepSpaceOnSummaries(body.current) : undefined), []);
  return (
    <>
      <section
        className={`sheet${docked ? ` docked dock-${docked}` : ''}`}
        role="dialog"
        aria-label="Note"
        style={docked ? ({ '--dock-width': `${dock.width}px` } as CSSProperties) : undefined}
      >
        <div className="sheet-tools">
          {dock.canDock && (
            <div className="dock-places" role="group" aria-label="Where the note sits">
              {PLACES.map(({ side, label }) => (
                <button key={side} type="button" className="dock-place" aria-pressed={dock.side === side} aria-label={label} title={label} onClick={() => dock.choose({ side })}>
                  <PlaceIcon side={side} />
                </button>
              ))}
            </div>
          )}
          <button className="sheet-close" onClick={onClose} aria-label="Close">
            ×
          </button>
        </div>
        <div ref={body} className="sheet-body">{children}</div>
      </section>
      {docked && <ResizeHandle side={docked} dock={dock} />}
    </>
  );
}
