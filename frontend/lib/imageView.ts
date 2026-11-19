/**
 * The full view of a note's picture: where it sits and how large, as plain numbers.
 *
 * A view is the picture's scale (1 is its own size in CSS pixels) and the offset of its
 * centre from the centre of the screen. It opens fitted: the whole picture on screen, its
 * shape kept, and never larger than its own size (a small picture opens at its own size,
 * centred). From there it zooms in up to MAX_ZOOM times the fit, and at least to twice
 * its own size, and never out past the fit. However it is zoomed or dragged, a picture
 * smaller than the screen in a direction stays centred in it, and one larger than the
 * screen always covers it, so it can never be lost off screen.
 */

export type Size = { w: number; h: number };
export type Point = { x: number; y: number };
export type View = { scale: number; x: number; y: number };

/** How far in the view zooms, as a multiple of the fitted scale. */
export const MAX_ZOOM = 4;

/** The scale that shows all of `picture` within `screen`, never above its own size. */
export function fitScale(picture: Size, screen: Size): number {
  if (picture.w <= 0 || picture.h <= 0 || screen.w <= 0 || screen.h <= 0) return 1;
  return Math.min(1, screen.w / picture.w, screen.h / picture.h);
}

/** The largest scale the view zooms to. */
export function maxScale(picture: Size, screen: Size): number {
  return Math.max(2, fitScale(picture, screen) * MAX_ZOOM);
}

/** The view a picture opens at: fitted and centred. */
export function fittedView(picture: Size, screen: Size): View {
  return { scale: fitScale(picture, screen), x: 0, y: 0 };
}

/** The view with its scale within its bounds and the picture kept on screen. */
export function clampView(view: View, picture: Size, screen: Size): View {
  const scale = Math.min(maxScale(picture, screen), Math.max(fitScale(picture, screen), view.scale));
  const room = (drawn: number, side: number) => Math.max(0, (drawn - side) / 2);
  const within = (offset: number, limit: number) => Math.min(limit, Math.max(-limit, offset)) || 0;
  return {
    scale,
    x: within(view.x, room(picture.w * scale, screen.w)),
    y: within(view.y, room(picture.h * scale, screen.h)),
  };
}

/**
 * Zooms by `factor` around `at`, a point given from the centre of the screen: the part of
 * the picture under it stays under it (as far as the picture can stay on screen).
 */
export function zoomAt(view: View, factor: number, at: Point, picture: Size, screen: Size): View {
  const wanted = clampView({ ...view, scale: view.scale * factor }, picture, screen).scale;
  const ratio = wanted / view.scale;
  return clampView({ scale: wanted, x: at.x - (at.x - view.x) * ratio, y: at.y - (at.y - view.y) * ratio }, picture, screen);
}

/** Moves the picture by `by`, as far as it can go and stay on screen. */
export function panBy(view: View, by: Point, picture: Size, screen: Size): View {
  return clampView({ ...view, x: view.x + by.x, y: view.y + by.y }, picture, screen);
}

/**
 * One step of a two-finger pinch, from where the fingers were to where they are: zooms by
 * how much further apart they are, around where they were, then follows their midpoint.
 * Points are given from the centre of the screen.
 */
export function pinch(view: View, was: [Point, Point], now: [Point, Point], picture: Size, screen: Size): View {
  const gap = ([a, b]: [Point, Point]) => Math.hypot(a.x - b.x, a.y - b.y);
  const mid = ([a, b]: [Point, Point]): Point => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
  const [from, to] = [mid(was), mid(now)];
  const zoomed = gap(was) > 0 ? zoomAt(view, gap(now) / gap(was), from, picture, screen) : view;
  return panBy(zoomed, { x: to.x - from.x, y: to.y - from.y }, picture, screen);
}

/**
 * The zoom factor for one wheel event: a trackpad pinch (which the browser reports as a
 * wheel event with ctrlKey) moves in small steps, so it counts for more per unit than a
 * mouse wheel or a two-finger scroll. Scrolling up or pinching out zooms in.
 */
export function wheelFactor(deltaY: number, deltaMode: number, ctrlKey: boolean): number {
  const pixels = deltaMode === 1 ? deltaY * 16 : deltaMode === 2 ? deltaY * 400 : deltaY;
  return Math.exp(-pixels * (ctrlKey ? 0.01 : 0.002));
}
