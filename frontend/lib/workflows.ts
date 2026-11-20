/**
 * Workflows: routes through a graph's existing links, stored in the canvas document's top-level
 * `workflows` list, and what following one step by step shows. Pure functions only (no React, no
 * DOM), so every rule runs under `node --test` (lib/workflows.test.ts).
 *
 * A workflow is `{id, name, description?, start, steps: [{link, from}], after?}`:
 * - `start` is the card the route begins at (null once that card is deleted: it asks for a new one);
 * - each step names a link by id and the card it is walked from (`from`), so the step goes from that
 *   card to the link's other end, whichever way the link's arrow is later drawn;
 * - `after` lists the workflows that come before this one; the list's order is the workflows' order;
 * - the ends are worked out, never stored: the cards on the route with no next step.
 *
 * One step of Follow is one depth level of the route (longest-path levels from the start), so a card
 * comes after every card leading into it, and a split shows all of its branches at once. A link that
 * skips levels makes a card "next" before the step it is current at; those are marked (`near: false`).
 *
 * References are lenient: a step whose link is gone, a start that was deleted, a prerequisite that no
 * longer exists, a step walked against its arrow, or one that cannot be reached from the start is a
 * warning, never an error, and Follow leaves it out. Loops are not supported yet (issue 46): a route
 * that loops back is flagged, cannot be followed, and nothing here ever walks one for ever.
 */
import type { CanvasDoc, CanvasEdge, CanvasNode, Patch } from './canvas.ts';

export type Step = { link: string; from: string; [key: string]: unknown };
export type Workflow = {
  id: string;
  name: string;
  description?: string;
  start: string | null;
  steps: Step[];
  after?: string[];
  [key: string]: unknown;
};

/** Why a step is left out of the route Follow walks; 'ok' steps are walked. */
export type StepState = 'ok' | 'gone' | 'not-on-link' | 'against-arrow' | 'unreachable' | 'loop';
export type RouteStep = { index: number; link: string; from: string; to: string | null; state: StepState };

export type WarningKind = 'no-start' | 'start-gone' | 'gone' | 'not-on-link' | 'against-arrow' | 'unreachable' | 'loop' | 'after-gone';
export type Warning = { kind: WarningKind; steps: number[]; text: string };

export type Route = {
  workflow: Workflow;
  /** The start card, when it is set and still on the canvas. */
  start: string | null;
  steps: RouteStep[];
  /** Cards per Follow step, each in reading order (top to bottom, then left to right). */
  levels: string[][];
  levelOf: Map<string, number>;
  /** Over the walked steps only (no loop steps): the cards each card leads to / is reached from. */
  kids: Map<string, string[]>;
  parents: Map<string, string[]>;
  /** Walked steps by `from>to`, with their links (two links between the same cards are one hop). */
  hops: Map<string, string[]>;
  ends: string[];
  warnings: Warning[];
  /** It has a start and no loop: Follow can walk it. */
  followable: boolean;
};

/** A card lit at a step, with the step it is current at; `near` when that is the step just before or after. */
export type LitCard = { card: string; level: number; near: boolean };
export type LitLink = { link: string; near: boolean };
export type StepView = {
  index: number;
  count: number;
  current: string[];
  from: LitCard[];
  next: LitCard[];
  linksIn: LitLink[];
  linksOut: LitLink[];
  /** Current cards nothing follows: the route ends there. */
  ends: string[];
};

const isStr = (v: unknown): v is string => typeof v === 'string';

/** The document's workflows, leniently: entries without a string id are skipped, missing parts read as empty. */
export function workflowsOf(doc: CanvasDoc | null | undefined): Workflow[] {
  const raw = doc?.workflows;
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((w): Workflow[] => {
    if (!w || typeof w !== 'object' || !isStr((w as Workflow).id)) return [];
    const wf = w as Record<string, unknown>;
    const steps = Array.isArray(wf.steps) ? (wf.steps as unknown[]).filter((s): s is Step => !!s && typeof s === 'object' && isStr((s as Step).link) && isStr((s as Step).from)) : [];
    return [{
      ...wf,
      id: wf.id as string,
      name: isStr(wf.name) ? wf.name : '',
      start: isStr(wf.start) ? wf.start : null,
      steps,
      after: Array.isArray(wf.after) ? (wf.after as unknown[]).filter(isStr) : [],
    } as Workflow];
  });
}

/** Whether `edge` may be walked from card `from`: along its arrow, or either way when it has arrows at both ends or none. */
export function walks(edge: CanvasEdge, from: string): boolean {
  const toArrow = edge.toEnd !== 'none';
  const fromArrow = edge.fromEnd === 'arrow';
  const plain = !toArrow && !fromArrow;
  if (from === edge.fromNode) return toArrow || plain;
  if (from === edge.toNode) return fromArrow || plain;
  return false;
}

const otherEnd = (edge: CanvasEdge, from: string): string | null =>
  from === edge.fromNode ? edge.toNode : from === edge.toNode ? edge.fromNode : null;

/** Reading order: top to bottom, then left to right, by each card's top-left corner. */
export function readingOrder(nodes: CanvasNode[]): (a: string, b: string) => number {
  const at = new Map(nodes.map((n) => [n.id, n]));
  return (a, b) => {
    const p = at.get(a);
    const q = at.get(b);
    return (p?.y ?? 0) - (q?.y ?? 0) || (p?.x ?? 0) - (q?.x ?? 0) || (a < b ? -1 : a > b ? 1 : 0);
  };
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** The route a workflow walks over `doc`: its steps checked, its levels, its ends, and what is wrong with it. */
export function routeOf(workflow: Workflow, doc: CanvasDoc, titleOf: (id: string) => string = (id) => id): Route {
  const nodes = doc.nodes ?? [];
  const cards = new Set(nodes.map((n) => n.id));
  const edges = new Map((doc.edges ?? []).map((e) => [e.id, e]));
  const order = readingOrder(nodes);
  const start = workflow.start && cards.has(workflow.start) ? workflow.start : null;

  // Each step as stored, checked against the links and cards on the canvas.
  const steps: RouteStep[] = workflow.steps.map((s, index) => {
    const edge = edges.get(s.link);
    if (!edge || !cards.has(edge.fromNode) || !cards.has(edge.toNode)) return { index, link: s.link, from: s.from, to: null, state: 'gone' };
    const to = otherEnd(edge, s.from);
    if (to === null) return { index, link: s.link, from: s.from, to: null, state: 'not-on-link' };
    return { index, link: s.link, from: s.from, to, state: walks(edge, s.from) ? 'ok' : 'against-arrow' };
  });

  // Reached from the start along the steps that can be walked.
  const out = new Map<string, RouteStep[]>();
  for (const s of steps) if (s.state === 'ok') out.set(s.from, [...(out.get(s.from) ?? []), s]);
  const reached = new Set<string>();
  if (start) {
    const queue = [start];
    reached.add(start);
    while (queue.length) {
      for (const s of out.get(queue.shift()!) ?? []) {
        if (!reached.has(s.to!)) {
          reached.add(s.to!);
          queue.push(s.to!);
        }
      }
    }
  }
  for (const s of steps) if (s.state === 'ok' && start && !reached.has(s.from)) s.state = 'unreachable';

  // Loops: a depth-first walk from the start (next cards in reading order) marks each step that leads
  // back to a card still on its path. The rest form a route without loops, whose levels are defined.
  if (start) {
    const onPath = new Set<string>();
    const done = new Set<string>();
    const stack: { card: string; next: RouteStep[] }[] = [];
    const enter = (card: string) => {
      onPath.add(card);
      const next = (out.get(card) ?? []).filter((s) => s.state === 'ok').sort((a, b) => order(a.to!, b.to!));
      stack.push({ card, next });
    };
    enter(start);
    while (stack.length) {
      const top = stack[stack.length - 1];
      const s = top.next.shift();
      if (!s) {
        stack.pop();
        onPath.delete(top.card);
        done.add(top.card);
      } else if (onPath.has(s.to!)) s.state = 'loop';
      else if (!done.has(s.to!)) enter(s.to!);
    }
  }

  const walked = steps.filter((s) => s.state === 'ok');
  const kids = new Map<string, string[]>();
  const parents = new Map<string, string[]>();
  const hops = new Map<string, string[]>();
  for (const s of walked) {
    const key = `${s.from}>${s.to}`;
    if (!hops.has(key)) {
      kids.set(s.from, [...(kids.get(s.from) ?? []), s.to!]);
      parents.set(s.to!, [...(parents.get(s.to!) ?? []), s.from]);
    }
    hops.set(key, [...(hops.get(key) ?? []), s.link]);
  }
  for (const list of [...kids.values(), ...parents.values()]) list.sort(order);

  // Longest-path levels (Kahn's order over the walked steps, which have no loop left).
  const levelOf = new Map<string, number>();
  if (start) {
    const waiting = new Map<string, number>();
    for (const [card, ps] of parents) waiting.set(card, ps.length);
    levelOf.set(start, 0);
    const ready = [start];
    while (ready.length) {
      const card = ready.shift()!;
      for (const kid of kids.get(card) ?? []) {
        levelOf.set(kid, Math.max(levelOf.get(kid) ?? 0, levelOf.get(card)! + 1));
        const left = (waiting.get(kid) ?? 1) - 1;
        waiting.set(kid, left);
        if (left === 0) ready.push(kid);
      }
    }
  }
  const levels: string[][] = [];
  for (const [card, level] of levelOf) (levels[level] ??= []).push(card);
  for (const level of levels) level.sort(order);
  const ends = [...levelOf.keys()].filter((c) => !(kids.get(c) ?? []).length).sort((a, b) => levelOf.get(a)! - levelOf.get(b)! || order(a, b));

  const warnings: Warning[] = [];
  const of = (state: StepState) => steps.filter((s) => s.state === state);
  const named = (list: RouteStep[]) => list.map((s) => (s.to ? `${titleOf(s.from)} → ${titleOf(s.to)}` : titleOf(s.from))).join(', ');
  if (!workflow.start) warnings.push({ kind: 'no-start', steps: [], text: 'Needs a start card: until it has one, it cannot be followed.' });
  else if (!start) warnings.push({ kind: 'start-gone', steps: [], text: 'Its start card was deleted. Choose a new start card: until then it cannot be followed.' });
  const loops = of('loop');
  if (loops.length) {
    warnings.push({ kind: 'loop', steps: loops.map((s) => s.index), text: `Loops back: ${named(loops)}. Loops are not supported yet, so it cannot be followed until ${loops.length === 1 ? 'that step is' : 'those steps are'} taken out.` });
  }
  const gone = of('gone');
  if (gone.length) warnings.push({ kind: 'gone', steps: gone.map((s) => s.index), text: `${plural(gone.length, 'step')} ${gone.length === 1 ? 'has' : 'have'} lost ${gone.length === 1 ? 'its link' : 'their links'}. Take ${gone.length === 1 ? 'it' : 'them'} out.` });
  const off = of('not-on-link');
  if (off.length) warnings.push({ kind: 'not-on-link', steps: off.map((s) => s.index), text: `${plural(off.length, 'step')} ${off.length === 1 ? 'starts' : 'start'} from a card ${off.length === 1 ? 'its link does' : 'their links do'} not join. Take ${off.length === 1 ? 'it' : 'them'} out.` });
  const against = of('against-arrow');
  if (against.length) warnings.push({ kind: 'against-arrow', steps: against.map((s) => s.index), text: `Against the arrow: ${named(against)}. The link's arrow was turned round since; take the step out or turn the arrow back.` });
  const lost = of('unreachable');
  if (lost.length) warnings.push({ kind: 'unreachable', steps: lost.map((s) => s.index), text: `${plural(lost.length, 'step')} can't be reached from the start: ${named(lost)}. Take ${lost.length === 1 ? 'it' : 'them'} out, or add the link that leads to ${lost.length === 1 ? 'it' : 'them'}.` });

  return { workflow, start, steps, levels, levelOf, kids, parents, hops, ends, warnings, followable: start !== null && loops.length === 0 };
}

/** Prerequisites that no longer exist, as a warning (the route itself is fine). */
export function afterWarning(workflow: Workflow, all: Workflow[]): Warning | null {
  const ids = new Set(all.map((w) => w.id));
  const missing = (workflow.after ?? []).filter((id) => !ids.has(id));
  return missing.length ? { kind: 'after-gone', steps: [], text: `${plural(missing.length, 'workflow')} it comes after ${missing.length === 1 ? 'no longer exists' : 'no longer exist'}.` } : null;
}

/** What Follow shows at step `index` (0-based, clamped to the route). */
export function stepOf(route: Route, index: number): StepView {
  const count = route.levels.length;
  const i = Math.max(0, Math.min(index, count - 1));
  const current = route.levels[i] ?? [];
  const here = new Set(current);
  const lit = (cards: Set<string>, near: number) =>
    [...cards].map((card) => ({ card, level: route.levelOf.get(card)!, near: route.levelOf.get(card) === near }))
      .sort((a, b) => Math.abs(a.level - i) - Math.abs(b.level - i) || route.levels[a.level].indexOf(a.card) - route.levels[b.level].indexOf(b.card));
  const from = new Set<string>();
  const next = new Set<string>();
  const linksIn: LitLink[] = [];
  const linksOut: LitLink[] = [];
  for (const card of current) {
    for (const p of route.parents.get(card) ?? []) {
      from.add(p);
      for (const link of route.hops.get(`${p}>${card}`) ?? []) linksIn.push({ link, near: route.levelOf.get(p) === i - 1 });
    }
    for (const k of route.kids.get(card) ?? []) {
      next.add(k);
      for (const link of route.hops.get(`${card}>${k}`) ?? []) linksOut.push({ link, near: route.levelOf.get(k) === i + 1 });
    }
  }
  return {
    index: i,
    count,
    current,
    from: lit(from, i - 1),
    next: lit(next, i + 1),
    linksIn,
    linksOut,
    ends: current.filter((c) => !(route.kids.get(c) ?? []).length && here.has(c)),
  };
}

/** The links leading on from the route along their arrows that are not steps yet: what the editor offers, by link, with the card each is walked from. */
export function candidates(route: Route, doc: CanvasDoc): Map<string, string> {
  const onRoute = [...route.levelOf.keys()].sort((a, b) => route.levelOf.get(a)! - route.levelOf.get(b)! || 0);
  if (route.start && !onRoute.length) onRoute.push(route.start);
  const used = new Set(route.workflow.steps.map((s) => s.link));
  const offered = new Map<string, string>();
  for (const card of onRoute) {
    for (const e of doc.edges ?? []) {
      if (used.has(e.id) || offered.has(e.id) || (e.fromNode !== card && e.toNode !== card) || e.fromNode === e.toNode) continue;
      if (walks(e, card)) offered.set(e.id, card);
    }
  }
  return offered;
}

/** Where a card stands in a workflow, for the inspector and the note sheet: start, end, or the step it is at. */
export function roleIn(route: Route, card: string): { level: number; start: boolean; end: boolean } | null {
  const level = route.levelOf.get(card);
  if (level === undefined) return null;
  return { level, start: card === route.start, end: route.ends.includes(card) };
}

// ── edits: each returns a new document, every other key carried through ──────────────────────────

function withWorkflows(doc: CanvasDoc, change: (all: Record<string, unknown>[]) => Record<string, unknown>[]): CanvasDoc {
  const raw = Array.isArray(doc.workflows) ? (doc.workflows as Record<string, unknown>[]) : [];
  return { ...doc, workflows: change(raw) };
}

function changeWorkflow(doc: CanvasDoc, id: string, change: (w: Record<string, unknown>) => Record<string, unknown>): CanvasDoc {
  return withWorkflows(doc, (all) => all.map((w) => (w && w.id === id ? change(w) : w)));
}

const stepsIn = (w: Record<string, unknown>): Step[] => (Array.isArray(w.steps) ? (w.steps as Step[]) : []);

/** A new, empty workflow at the end of the list. */
export function addWorkflow(doc: CanvasDoc, id: string, name: string): CanvasDoc {
  return withWorkflows(doc, (all) => [...all, { id, name, start: null, steps: [] }]);
}

/** Name, question (`description`) or prerequisites (`after`); `undefined` removes the key. */
export function patchWorkflow(doc: CanvasDoc, id: string, patch: Patch): CanvasDoc {
  return changeWorkflow(doc, id, (w) => {
    const next = { ...w };
    for (const [key, value] of Object.entries(patch)) {
      if (value === undefined) delete next[key];
      else next[key] = value;
    }
    return next;
  });
}

export function setStart(doc: CanvasDoc, id: string, card: string): CanvasDoc {
  return changeWorkflow(doc, id, (w) => ({ ...w, start: card }));
}

export function addStep(doc: CanvasDoc, id: string, link: string, from: string): CanvasDoc {
  return changeWorkflow(doc, id, (w) => ({ ...w, steps: [...stepsIn(w), { link, from }] }));
}

/** Takes every step over `link` out of the workflow. */
export function removeStep(doc: CanvasDoc, id: string, link: string): CanvasDoc {
  return changeWorkflow(doc, id, (w) => ({ ...w, steps: stepsIn(w).filter((s) => s.link !== link) }));
}

/** Takes step number `index` (as stored) out. */
export function removeStepAt(doc: CanvasDoc, id: string, index: number): CanvasDoc {
  return changeWorkflow(doc, id, (w) => ({ ...w, steps: stepsIn(w).filter((_, i) => i !== index) }));
}

/** Deletes a workflow and its place in every other workflow's `after`. */
export function removeWorkflow(doc: CanvasDoc, id: string): CanvasDoc {
  return withWorkflows(doc, (all) =>
    all.filter((w) => w?.id !== id).map((w) => (Array.isArray(w?.after) && (w.after as unknown[]).includes(id) ? { ...w, after: (w.after as unknown[]).filter((a) => a !== id) } : w)),
  );
}

/** Moves a workflow one place up (-1) or down (+1) in the list. */
export function moveWorkflow(doc: CanvasDoc, id: string, by: -1 | 1): CanvasDoc {
  return withWorkflows(doc, (all) => {
    const i = all.findIndex((w) => w?.id === id);
    const j = i + by;
    if (i < 0 || j < 0 || j >= all.length) return all;
    const next = [...all];
    [next[i], next[j]] = [next[j], next[i]];
    return next;
  });
}

/**
 * After cards or links are removed: steps whose link is gone go too, and a start card that is gone
 * becomes null (the workflow stays and asks for a new start). A document without workflows is unchanged.
 */
export function pruneWorkflows(doc: CanvasDoc): CanvasDoc {
  if (!Array.isArray(doc.workflows)) return doc;
  const cards = new Set((doc.nodes ?? []).map((n) => n.id));
  const links = new Set((doc.edges ?? []).map((e) => e.id));
  let changed = false;
  const workflows = (doc.workflows as Record<string, unknown>[]).map((w) => {
    if (!w || typeof w !== 'object') return w;
    const steps = stepsIn(w);
    const kept = steps.filter((s) => !s || typeof s !== 'object' || !isStr(s.link) || links.has(s.link));
    const startGone = isStr(w.start) && !cards.has(w.start);
    if (kept.length === steps.length && !startGone) return w;
    changed = true;
    return { ...w, ...(Array.isArray(w.steps) ? { steps: kept } : {}), ...(startGone ? { start: null } : {}) };
  });
  return changed ? { ...doc, workflows } : doc;
}

/** Every id a new card, link or workflow must not take. */
export function takenIds(doc: CanvasDoc): Set<string> {
  return new Set([...(doc.nodes ?? []), ...(doc.edges ?? []), ...workflowsOf(doc)].map((i) => i.id));
}
