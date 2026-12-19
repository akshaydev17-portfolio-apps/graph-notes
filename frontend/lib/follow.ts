/**
 * Following a workflow, as plain data: how the canvas marks each card and link at a step, where the
 * view goes to show the step, what the directions say, and the follow state in the URL. Pure
 * functions only (lib/follow.test.ts); components/Workflows.tsx and GraphView.tsx draw them.
 *
 * The canvas reuses the link-click look (GraphView.tsx): the step's links thicker and coloured, the
 * other links faded, the lit cards glowing, but in fixed colours rather than each card's own:
 * - the current card(s) in the app's accent, "you are here";
 * - the card(s) the step came from in orange, "from" (and the links in);
 * - the next card(s) in pink, "next" (and the links out).
 * One step is one depth level, so a link can skip levels: a next card that is current only at a later
 * step is drawn weaker and dashed, "later · step N", and a card come from several steps back likewise,
 * "from · step N". Cards off the route and group boxes fade; route cards carry their step number.
 */
import type { Rect } from './graph.ts';
import { routeOf, type Route, type StepView, type Workflow } from './workflows.ts';
import type { CanvasDoc } from './canvas.ts';

export type CardRole = 'current' | 'from' | 'from-far' | 'next' | 'next-far' | 'route' | 'off';
export type LinkRole = 'in' | 'in-far' | 'out' | 'out-far' | 'route' | 'off';
export type CardLook = { role: CardRole; step: number | null; pill: string | null };
export type FollowLook = { cards: Map<string, CardLook>; links: Map<string, LinkRole>; groupsFade: true };

/** Every card and link as the canvas draws it at `view` (1-based step numbers in the pills). */
export function followLook(route: Route, view: StepView, doc: CanvasDoc): FollowLook {
  const cards = new Map<string, CardLook>();
  for (const n of doc.nodes ?? []) {
    if (n.type === 'group') continue;
    const level = route.levelOf.get(n.id);
    cards.set(n.id, level === undefined ? { role: 'off', step: null, pill: null } : { role: 'route', step: level + 1, pill: null });
  }
  for (const id of view.current) cards.set(id, { role: 'current', step: view.index + 1, pill: 'you are here' });
  for (const c of view.from) cards.set(c.card, { role: c.near ? 'from' : 'from-far', step: c.level + 1, pill: c.near ? 'from' : `from · step ${c.level + 1}` });
  for (const c of view.next) cards.set(c.card, { role: c.near ? 'next' : 'next-far', step: c.level + 1, pill: c.near ? 'next' : `later · step ${c.level + 1}` });
  const links = new Map<string, LinkRole>();
  const onRoute = new Set([...route.hops.values()].flat());
  for (const e of doc.edges ?? []) links.set(e.id, onRoute.has(e.id) ? 'route' : 'off');
  for (const l of view.linksIn) links.set(l.link, l.near ? 'in' : 'in-far');
  for (const l of view.linksOut) links.set(l.link, l.near ? 'out' : 'out-far');
  return { cards, links, groupsFade: true };
}

export type RouteCardRole = 'start' | 'route' | 'off';
export type RouteLinkRole = 'step' | 'candidate' | 'problem' | 'off';
export type RouteLook = { cards: Map<string, RouteCardRole>; links: Map<string, RouteLinkRole>; picking: boolean };

/** The canvas while a workflow is being built: its steps solid, the links that could be added dashed, the rest faded. */
export function routeLook(route: Route, offered: Map<string, string>, doc: CanvasDoc, picking: boolean): RouteLook {
  const cards = new Map<string, RouteCardRole>();
  const touched = new Set<string>();
  for (const s of route.steps) {
    if (s.to) {
      touched.add(s.from);
      touched.add(s.to);
    }
  }
  for (const n of doc.nodes ?? []) {
    if (n.type === 'group') continue;
    cards.set(n.id, n.id === route.start ? 'start' : route.levelOf.has(n.id) || touched.has(n.id) ? 'route' : 'off');
  }
  const links = new Map<string, RouteLinkRole>();
  const state = new Map(route.steps.map((s) => [s.link, s.state]));
  for (const e of doc.edges ?? []) {
    const s = state.get(e.id);
    links.set(e.id, s === 'ok' ? 'step' : s ? 'problem' : offered.has(e.id) ? 'candidate' : 'off');
  }
  return { cards, links, picking };
}

/** The part of the canvas a panel leaves visible, in pane pixels. */
export type Visible = { left: number; top: number; right: number; bottom: number };
export type Viewport = { x: number; y: number; zoom: number };

/**
 * The part of a `width` x `height` canvas a step is framed into: the part the directions leave visible.
 * They cover the right 344px of a desktop's (at most half of it) and the bottom 60% of a phone's.
 */
export function visibleArea(width: number, height: number, phone: boolean): Visible {
  if (phone) return { left: 0, top: 0, right: width, bottom: height * 0.4 };
  return { left: 0, top: 0, right: Math.max(width - 344, width / 2), bottom: height };
}

/** Below this zoom a card's text is too small to read; the view shows fewer cards rather than go below it. */
export const READABLE_ZOOM = 0.5;
const PAD = 32;

const zoomFor = (box: Rect, view: Visible) =>
  Math.min((view.right - view.left - 2 * PAD) / Math.max(box.width, 1), (view.bottom - view.top - 2 * PAD) / Math.max(box.height, 1));

function bounds(rects: Rect[]): Rect {
  const x0 = Math.min(...rects.map((r) => r.x));
  const y0 = Math.min(...rects.map((r) => r.y));
  return { x: x0, y: y0, width: Math.max(...rects.map((r) => r.x + r.width)) - x0, height: Math.max(...rects.map((r) => r.y + r.height)) - y0 };
}

/** What a step's view is made of: its current cards, and the other lit cards in the order they are worth showing. */
export type StepFit = { current: Rect[]; others: Rect[] };

/**
 * Where the view goes for a step: every current card, always (the step is about them), with as many of
 * the other lit cards as still fit at a readable zoom, nearest first (those a step away before those a
 * link reaches further). When the current cards alone need a smaller zoom, others are added only while
 * they hardly shrink it. Never enlarged past `maxZoom`.
 */
export function stepViewport(fit: StepFit, view: Visible, maxZoom = 1): Viewport | null {
  if (!fit.current.length) return null;
  let shown = [...fit.current];
  let box = bounds(shown);
  const middle = (r: Rect) => ({ x: r.x + r.width / 2, y: r.y + r.height / 2 });
  const at = middle(box);
  const distance = (r: Rect) => Math.hypot(middle(r).x - at.x, middle(r).y - at.y);
  const floor = Math.min(READABLE_ZOOM, zoomFor(box, view) * 0.9);
  for (const r of fit.others.map((r, i) => ({ r, i })).sort((a, b) => distance(a.r) - distance(b.r) || a.i - b.i).map((x) => x.r)) {
    const wider = bounds([...shown, r]);
    if (zoomFor(wider, view) < floor) continue;
    shown = [...shown, r];
    box = wider;
  }
  const zoom = Math.min(zoomFor(box, view), maxZoom);
  const c = middle(box);
  return { x: (view.left + view.right) / 2 - c.x * zoom, y: (view.top + view.bottom) / 2 - c.y * zoom, zoom };
}

/** A step's fit: the current cards, then the cards a step away, then those further. */
export function stepFits(view: StepView, rectOf: (id: string) => Rect | null): StepFit {
  const rects = (ids: string[]) => ids.map(rectOf).filter((r): r is Rect => r !== null);
  const lit = [...view.from, ...view.next];
  return { current: rects(view.current), others: rects([...lit.filter((c) => c.near), ...lit.filter((c) => !c.near)].map((c) => c.card)) };
}

const list = (names: string[]) => (names.length <= 1 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`);

/**
 * A card's short form, for the directions' lines and the buttons' hints: its code when its title starts
 * with one ("P13 · PCA = centre…" is P13, "L10: orthogonal maps" is L10), else its first words, up to
 * `max` characters and never cut inside a word (a first word longer than that is kept whole).
 */
export function shortCard(name: string, max = 24): string {
  const code = /^([A-Za-z]{1,3}\d{1,4}[a-z]?)(?=$|\s|[·:.,;)\]–—-])/u.exec(name.trim());
  if (code) return code[1];
  const words = name.trim().split(/\s+/).filter(Boolean);
  let out = words[0] ?? '';
  for (const word of words.slice(1)) {
    if (`${out} ${word}`.length > max) return `${out.replace(/[\s,;:·=–—-]+$/u, '')}…`;
    out = `${out} ${word}`;
  }
  return out;
}

/** Up to six names, then how many more. */
const some = (names: string[]) => (names.length > 6 ? `${names.slice(0, 5).join(', ')} and ${names.length - 5} more` : list(names));

/**
 * The step's directions as short lines, one fact each, with each card in its short form: where it
 * starts or comes from, what comes next, what comes later (and at which step), and what ends here.
 */
export function directionsText(view: StepView, fullName: (id: string) => string, workflowName: string): string[] {
  const nameOf = (id: string) => shortCard(fullName(id));
  const lines: string[] = [];
  if (view.index === 0) lines.push(`Start here: ${some(view.current.map(nameOf))}.`);
  else lines.push(`From ${some(view.from.map((c) => nameOf(c.card)))}.`);
  const near = view.next.filter((c) => c.near).map((c) => nameOf(c.card));
  if (near.length) lines.push(`Next: ${some(near)}.`);
  const later = new Map<number, string[]>();
  for (const c of view.next.filter((c) => !c.near)) later.set(c.level, [...(later.get(c.level) ?? []), nameOf(c.card)]);
  for (const [level, names] of [...later].sort((a, b) => a[0] - b[0])) lines.push(`${some(names)} ${names.length === 1 ? 'comes' : 'come'} at step ${level + 1}.`);
  if (view.index === view.count - 1) lines.push(`The end of ${workflowName}.`);
  else if (view.ends.length) lines.push(`${some(view.ends.map(nameOf))} ${view.ends.length === 1 ? 'is an end' : 'are ends'}.`);
  return lines;
}

/** A short word for the step beside its number. */
export function stepKind(view: StepView): string {
  if (view.index === 0) return 'start';
  if (view.index === view.count - 1) return view.current.length > 1 ? `the end · ${view.current.length} cards` : 'the end';
  return view.current.length > 1 ? `${view.current.length} cards` : view.ends.length ? 'an end' : '';
}

/**
 * The card whose note to open after stepping to `target` (0-based, clamped): the step's only card.
 * A step of more than one card is a split the reader has not chosen a branch of, so nothing is opened.
 */
export function openAfterStep(route: Route, target: number): string | null {
  const cards = route.levels[Math.max(0, Math.min(target, route.levels.length - 1))] ?? [];
  return cards.length === 1 ? cards[0] : null;
}

// ── the follow state in the URL ──────────────────────────────────────────────────────────────────

export type FollowState = { workflow: string; step: number };

/** `w` and `step` (1-based) from a URL's query; a missing or bad step is the first. */
export function followIn(search: string): FollowState | null {
  const params = new URLSearchParams(search);
  const workflow = params.get('w');
  if (!workflow) return null;
  const step = Number.parseInt(params.get('step') ?? '1', 10);
  return { workflow, step: Number.isFinite(step) && step >= 1 ? step - 1 : 0 };
}

/** `href` with the follow state set (or, with null, taken out); every other parameter kept. */
export function withFollow(href: string, follow: FollowState | null): string {
  const url = new URL(href);
  url.searchParams.delete('w');
  url.searchParams.delete('step');
  if (follow) {
    url.searchParams.set('w', follow.workflow);
    url.searchParams.set('step', String(follow.step + 1));
  }
  return url.pathname + url.search + url.hash;
}

/** Every workflow's route over `doc`, by id. */
export function routesOf(workflows: Workflow[], doc: CanvasDoc, nameOf: (id: string) => string): Map<string, Route> {
  return new Map(workflows.map((w) => [w.id, routeOf(w, doc, nameOf)]));
}

/** Which workflows a card is in (with its step) and which use a link, for the inspector and the note sheet. */
export function membership(workflows: Workflow[], routes: Map<string, Route>): {
  cards: Map<string, { workflow: Workflow; step: number; start: boolean; end: boolean }[]>;
  links: Map<string, Workflow[]>;
} {
  const cards = new Map<string, { workflow: Workflow; step: number; start: boolean; end: boolean }[]>();
  const links = new Map<string, Workflow[]>();
  for (const w of workflows) {
    const route = routes.get(w.id);
    if (!route) continue;
    for (const [card, level] of route.levelOf) {
      cards.set(card, [...(cards.get(card) ?? []), { workflow: w, step: level, start: card === route.start, end: route.ends.includes(card) }]);
    }
    for (const link of new Set(w.steps.map((s) => s.link))) links.set(link, [...(links.get(link) ?? []), w]);
  }
  return { cards, links };
}
