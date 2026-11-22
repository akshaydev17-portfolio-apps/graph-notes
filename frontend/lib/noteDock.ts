/**
 * Where the note view sits: along the bottom as it always has (a sheet), or docked to the left or right
 * edge of the screen like a browser's devtools, the canvas beside it. The choice and the docked width are
 * remembered per browser (components/NoteSheet.tsx keeps them in localStorage; this file only decides).
 *
 * Docking needs a screen with room for a panel and a canvas side by side: from MIN_VIEWPORT (768 CSS px,
 * a tablet held upright) up. On a narrower screen the note stays a bottom sheet whatever was chosen, and
 * nothing is forgotten: the choice is back when the screen is wide again.
 */

export type DockSide = 'bottom' | 'left' | 'right';
export type Dock = { side: DockSide; width: number };

/** The narrowest screen (CSS px) that docks. */
export const MIN_VIEWPORT = 768;
/** The docked panel's width: the least and the most it takes, and where it starts. */
export const WIDTH = { min: 280, max: 760, start: 420 } as const;
/** The canvas always keeps at least this much beside the panel, so its own panels and controls still fit. */
export const MIN_CANVAS = 360;

export const DEFAULT_DOCK: Dock = { side: 'bottom', width: WIDTH.start };
const SIDES: readonly string[] = ['bottom', 'left', 'right'];

export const canDock = (viewport: number): boolean => viewport >= MIN_VIEWPORT;

/** The widths the panel may have on a screen `viewport` wide. */
export function widthRange(viewport: number): { min: number; max: number } {
  return { min: WIDTH.min, max: Math.max(WIDTH.min, Math.min(WIDTH.max, viewport - MIN_CANVAS)) };
}

/** `width` held inside widthRange; a width that is not a number is the start width. */
export function clampWidth(width: number, viewport: number): number {
  const { min, max } = widthRange(viewport);
  return Number.isFinite(width) ? Math.round(Math.min(max, Math.max(min, width))) : Math.min(max, WIDTH.start);
}

/** Where the note really sits on a screen `viewport` wide: the chosen side where it docks, else the bottom. */
export const sideOn = (side: DockSide, viewport: number): DockSide => (canDock(viewport) ? side : 'bottom');

/**
 * The width after the panel's inner edge is dragged `dx` pixels to the right (negative: left). The edge of a
 * panel on the left moves away from the screen edge going right, so it widens; the edge of one on the right
 * widens going left.
 */
export function draggedWidth(side: 'left' | 'right', start: number, dx: number, viewport: number): number {
  return clampWidth(side === 'left' ? start + dx : start - dx, viewport);
}

/** What was saved: anything that is not a recognisable choice is the default, never an error. */
export function parseDock(raw: string | null | undefined): Dock {
  try {
    const saved: unknown = raw ? JSON.parse(raw) : null;
    if (saved === null || typeof saved !== 'object') return DEFAULT_DOCK;
    const { side, width } = saved as Record<string, unknown>;
    return {
      side: typeof side === 'string' && SIDES.includes(side) ? (side as DockSide) : DEFAULT_DOCK.side,
      // Held to the widest any screen allows; each screen then holds it to its own (clampWidth).
      width: typeof width === 'number' && Number.isFinite(width) ? Math.min(WIDTH.max, Math.max(WIDTH.min, Math.round(width))) : DEFAULT_DOCK.width,
    };
  } catch {
    return DEFAULT_DOCK;
  }
}

export const serializeDock = (dock: Dock): string => JSON.stringify({ side: dock.side, width: dock.width });
