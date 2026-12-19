'use client';

/**
 * Workflows in the page: the Workflows chip and panel, the directions you follow one step at a time
 * (a right panel on a desktop, a bottom sheet on a phone), the editor that builds a route in Edit
 * mode, and the note sheet's Workflow tags and In-workflows rows. Signed in and signed out alike
 * (app/page.tsx, components/PublicGallery.tsx); only the owner, editing, sees Edit, New and warnings.
 *
 * The route rules are lib/workflows.ts; what the canvas and the directions show at a step is
 * lib/follow.ts. Which workflow and step are open lives in the URL (`w`, `step`): opening the
 * directions pushes one history entry, so Back closes them; each step replaces it. It is never saved
 * or undone. Minimized, the directions shrink to ‹ step › at the end of the status line (FollowArrows):
 * that is page state only, never in the URL or history, and Follow opens in full again each time.
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';

import { directionsText, followIn, shortCard, stepKind, withFollow, type FollowState } from '@/lib/follow';
import { afterWarning, stepOf, type Route, type Workflow } from '@/lib/workflows';
import type { Patch } from '@/lib/canvas';

const ENTRY = 'graphNotesFollow';
const typingInField = (e: KeyboardEvent) => (e.target as Element | null)?.closest?.('input, textarea, select, [contenteditable]');

/** True on a phone-width screen (the same 640px the stylesheet's sheets use). */
export function usePhone(): boolean {
  const [phone, setPhone] = useState(false);
  useEffect(() => {
    const query = window.matchMedia('(max-width: 640px)');
    const update = () => setPhone(query.matches);
    update();
    query.addEventListener('change', update);
    return () => query.removeEventListener('change', update);
  }, []);
  return phone;
}

/** This page's address for graph `slug` (its `g`, when it has one), with `follow` set or (null) taken out. */
function addressOf(slug: string | null, follow: FollowState | null): string {
  const url = new URL(window.location.href);
  if (slug && url.searchParams.has('g')) url.searchParams.set('g', slug);
  return withFollow(url.href, follow);
}

/** The directions' own history entry: the graph and workflow it was opened for, and the page load that pushed it. */
type FollowEntry = { slug: string | null; workflow: string; page: string };
const PAGE = Math.random().toString(36).slice(2);
const entryNow = () => ((window.history.state as Record<string, unknown> | null)?.[ENTRY] as FollowEntry | undefined) ?? null;
function stateWith(entry: FollowEntry | null): Record<string, unknown> {
  const rest = Object.fromEntries(Object.entries((window.history.state as Record<string, unknown> | null) ?? {}).filter(([key]) => key !== ENTRY));
  return entry ? { ...rest, [ENTRY]: entry } : rest;
}

/**
 * Which workflow is followed, and at which step, read from the URL whenever its `g` is the graph on
 * screen. A shared link (`?g=…&w=…&step=…`) opens the directions as soon as the graph on screen can
 * follow that workflow (`followable`, its ids), with an entry of its own so Back closes them and stays on
 * the graph; a reload reuses that entry. Anything else is decided only by the graph's settled copy: its
 * `w` and `step` go once that copy cannot follow the workflow, and a workflow the reader follows meanwhile
 * wins over it.
 */
export function useFollow(slug: string | null, followable: string[] | null, settled: boolean) {
  const [at, setAt] = useState<{ search: string } | null>(null);
  const opening = useRef<{ slug: string | null; follow: FollowState } | null>(null);
  const returnTo = useRef<string | null>(null);
  const slugNow = useRef(slug);
  slugNow.current = slug;
  const shownOnce = useRef(false);

  const write = useCallback((href: string, entry: FollowEntry | null, push: boolean) => {
    if (push) window.history.pushState(stateWith(entry), '', href);
    else window.history.replaceState(stateWith(entry), '', href);
    setAt({ search: window.location.search });
  }, []);

  useEffect(() => {
    const wanted = followIn(window.location.search);
    if (wanted) opening.current = { slug: new URLSearchParams(window.location.search).get('g'), follow: wanted };
    setAt({ search: window.location.search });
    const back = () => {
      if (returnTo.current !== null) {
        window.history.replaceState(window.history.state, '', returnTo.current);
        returnTo.current = null;
      }
      opening.current = null;
      setAt({ search: window.location.search });
    };
    window.addEventListener('popstate', back);
    return () => window.removeEventListener('popstate', back);
  }, []);

  // The address the page opened with, once its graph and workflows are there.
  useEffect(() => {
    const want = opening.current;
    if (!want || !slug || !followable) return;
    const there = (want.slug ?? slug) === slug && followable.includes(want.follow.workflow);
    if (!there && !settled) return;
    opening.current = null;
    const entry = entryNow();
    if (!there) write(addressOf(slug, null), null, false);
    else if (entry?.slug !== slug || entry.workflow !== want.follow.workflow) {
      write(addressOf(slug, null), null, false);
      write(addressOf(slug, want.follow), { slug, workflow: want.follow.workflow, page: PAGE }, true);
    } else setAt({ search: window.location.search });
  }, [slug, followable, settled, write]);

  const open = useCallback((state: FollowState) => {
    const entry = entryNow();
    if (opening.current && entry === null) write(addressOf(slugNow.current, null), null, false);
    opening.current = null;
    write(addressOf(slugNow.current, state), { slug: slugNow.current, workflow: state.workflow, page: entry?.page ?? PAGE }, entry === null);
  }, [write]);

  const close = useCallback(() => {
    if (returnTo.current !== null) return;
    const href = addressOf(slugNow.current, null);
    const entry = entryNow();
    if (entry?.page === PAGE) {
      returnTo.current = href;
      setAt({ search: new URL(href, window.location.href).search });
      window.history.back();
    } else if (entry || followIn(window.location.search)) write(href, null, false);
  }, [write]);

  // Directions of another graph (the graph changed, or Back or Forward reached another graph's entry), or of a graph that went away, close.
  useEffect(() => {
    const entry = entryNow();
    if (slug ? entry && entry.slug !== slug : shownOnce.current) close();
    if (slug) shownOnce.current = true;
  }, [slug, at, close]);

  const search = at?.search ?? null;
  const wanted = useMemo(() => (search === null ? null : followIn(search)), [search]);
  const named = search === null ? null : new URLSearchParams(search).get('g');
  const follow = wanted && slug && !opening.current && (named ?? slug) === slug && entryNow()?.slug === slug ? wanted : null;
  return { follow, open, close };
}

/** The workflows mark: a route between two stops. */
export function WorkflowsIcon() {
  return (
    <svg className="wf-icon" width="15" height="15" viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round">
      <circle cx="3.5" cy="3.5" r="2" />
      <circle cx="12.5" cy="12.5" r="2" />
      <path d="M5.5 3.5h4.5a2.5 2.5 0 0 1 0 5H6a2.5 2.5 0 0 0 0 5h4.5" />
    </svg>
  );
}

/** "Workflows (n)" beside Clusters; on a phone, its icon and count. */
export function WorkflowsChip({ count, open, onClick }: { count: number; open: boolean; onClick: () => void }) {
  return (
    <button className={`chip wf-chip${open ? ' on' : ''}`} onClick={onClick} aria-pressed={open} aria-label={`Workflows (${count})`}>
      <WorkflowsIcon />
      <span className="chip-word">Workflows</span>
      <span className="wf-count"> ({count})</span>
      <span className="wf-count-phone">{count}</span>
    </button>
  );
}

function PanelHead({ title, onClose, back, onMinimize }: { title: ReactNode; onClose: () => void; back?: { label: string; onClick: () => void } | null; onMinimize?: () => void }) {
  return (
    <>
      {back && (
        <button className="link wf-back" onClick={back.onClick}>
          ‹ {back.label}
        </button>
      )}
      <header className="panel-head">
        <h2>{title}</h2>
        <span className="panel-head-actions">
          {onMinimize && (
            <button className="icon-button wf-minimize" onClick={onMinimize} aria-label="Minimize directions" title="Minimize: keep only ‹ › at the top right">
              <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
                <path d="M2.5 10.5h9" />
              </svg>
            </button>
          )}
          <button className="icon-button" onClick={onClose} aria-label="Close">×</button>
        </span>
      </header>
    </>
  );
}

const nameOfWorkflow = (all: Workflow[], id: string) => all.find((w) => w.id === id)?.name || 'Untitled workflow';

/** Why a workflow cannot be followed, or null. */
export function cannotFollow(route: Route | undefined): string | null {
  if (!route) return 'Not found';
  if (!route.workflow.start) return 'Needs a start card';
  if (!route.start) return 'Its start card was deleted';
  if (!route.followable) return 'Loops back: not supported yet';
  return null;
}

export function WorkflowsPanel(props: {
  workflows: Workflow[];
  routes: Map<string, Route>;
  nameOf: (id: string) => string;
  /** The owner, editing: New, Edit, ↑ ↓ and each workflow's warnings. */
  editing: boolean;
  onFollow: (id: string) => void;
  onEdit?: (id: string) => void;
  onNew?: () => void;
  onMove?: (id: string, by: -1 | 1) => void;
  onClose: () => void;
}) {
  const { workflows, routes, editing } = props;
  return (
    <aside className="panel wf-panel" aria-label="Workflows">
      <PanelHead title={<>Workflows <span className="muted">· {workflows.length}</span></>} onClose={props.onClose} />
      <p className="muted small-print wf-intro">Routes through this graph&rsquo;s links. Follow one step by step.</p>
      {editing && props.onNew && (
        <button className="button primary wf-new" onClick={props.onNew}>
          ＋ New workflow
        </button>
      )}
      {workflows.length === 0 && <p className="muted">{editing ? 'No workflows yet.' : 'No workflows in this graph.'}</p>}
      <ul className="wf-list">
        {workflows.map((w, i) => {
          const route = routes.get(w.id);
          const why = cannotFollow(route);
          const warnings = [...(route?.warnings ?? []), afterWarning(w, workflows)].filter(Boolean);
          const cards = route?.levelOf.size ?? 0;
          const after = (w.after ?? []).filter((a) => workflows.some((o) => o.id === a));
          return (
            <li key={w.id} className="wf-row">
              <div className="wf-row-what">
                <strong className="wf-name">{w.name || 'Untitled workflow'}</strong>
                {w.description && <span className="wf-question">{w.description}</span>}
                {route?.start && <span className="small-print muted wf-from-line">From {props.nameOf(route.start)}</span>}
                <span className="small-print muted">
                  {cards} card{cards === 1 ? '' : 's'} · {route?.levels.length ?? 0} step{route?.levels.length === 1 ? '' : 's'}
                  {route && route.ends.length > 0 ? ` · ${route.ends.length} end${route.ends.length === 1 ? '' : 's'}` : ''}
                  {after.length > 0 ? ` · after ${after.map((a) => nameOfWorkflow(workflows, a)).join(', ')}` : ''}
                </span>
                {editing && warnings.length > 0 && (
                  <span className="small-print wf-warn">⚠ {warnings.length === 1 ? warnings[0]!.text : `${warnings.length} things to fix`}</span>
                )}
              </div>
              <div className="wf-row-actions">
                <button className="button primary wf-follow" onClick={() => props.onFollow(w.id)} disabled={why !== null} title={why ?? undefined}>
                  <WorkflowsIcon /> Follow
                </button>
                {editing && props.onEdit && (
                  <span className="wf-edit-actions">
                    <button className="button" onClick={() => props.onEdit!(w.id)}>Edit</button>
                    <button className="icon-text" aria-label={`Move ${w.name} up`} disabled={i === 0} onClick={() => props.onMove?.(w.id, -1)}>↑</button>
                    <button className="icon-text" aria-label={`Move ${w.name} down`} disabled={i === workflows.length - 1} onClick={() => props.onMove?.(w.id, 1)}>↓</button>
                  </span>
                )}
              </div>
            </li>
          );
        })}
      </ul>
    </aside>
  );
}

/** A clickable card name in the directions: jumps to that card's step. */
function CardPill({ id, kind, far, step, nameOf, onClick }: { id: string; kind: 'from' | 'next'; far: boolean; step: number; nameOf: (id: string) => string; onClick: () => void }) {
  return (
    <button className={`wf-card-pill ${kind}${far ? ' far' : ''}`} onClick={onClick} title={`${nameOf(id)} · step ${step}`}>
      <span className="wf-card-pill-name">{nameOf(id)}</span>
      {far && <span className="wf-card-pill-step">{kind === 'next' ? 'later · ' : ''}step {step}</span>}
    </button>
  );
}

export function Directions(props: {
  route: Route;
  step: number;
  workflows: Workflow[];
  routes: Map<string, Route>;
  nameOf: (id: string) => string;
  onStep: (index: number) => void;
  /** Steps one along, by Next/Previous or the arrow keys; the page may also reopen the next note this way. Defaults to onStep. */
  onNav?: (index: number) => void;
  onFollow: (id: string, step?: number) => void;
  /** Opens a card's note sheet; left out in Edit mode, where the sheet does not show. */
  onOpenNote?: (id: string) => void;
  back: { label: string; onClick: () => void } | null;
  onClose: () => void;
  /** Minimized, the panel stays mounted but hidden (its ← → keys and step list kept) while FollowArrows shows. */
  minimized?: boolean;
  onMinimize?: () => void;
}) {
  const { route, workflows, nameOf } = props;
  const view = stepOf(route, props.step);
  const w = route.workflow;
  const phone = usePhone();
  const [listOpen, setListOpen] = useState<boolean | null>(null);
  const showList = listOpen ?? !phone;
  const { onStep } = props;
  const nav = props.onNav ?? onStep;
  const at = view.index;
  const count = view.count;

  useEffect(() => {
    const keys = (e: KeyboardEvent) => {
      if (typingInField(e) || e.metaKey || e.ctrlKey || e.altKey || document.querySelector('dialog[open], .full-view')) return;
      if (e.key === 'ArrowRight' && at < count - 1) {
        e.preventDefault();
        nav(at + 1);
      } else if (e.key === 'ArrowLeft' && at > 0) {
        e.preventDefault();
        nav(at - 1);
      }
    };
    window.addEventListener('keydown', keys);
    return () => window.removeEventListener('keydown', keys);
  }, [at, count, nav]);

  const hint = (i: number) => {
    const cards = route.levels[i] ?? [];
    return cards.length ? `Step ${i + 1}: ${cards.slice(0, 3).map((c) => shortCard(nameOf(c))).join(', ')}${cards.length > 3 ? ` +${cards.length - 3}` : ''}` : '';
  };
  const starts = view.current.flatMap((card) =>
    workflows.filter((o) => o.id !== w.id && props.routes.get(o.id)?.start === card && props.routes.get(o.id)?.followable).map((o) => ({ card, workflow: o })),
  );
  const comesAfter = workflows.filter((o) => (o.after ?? []).includes(w.id) && props.routes.get(o.id)?.followable);
  const before = (w.after ?? []).filter((a) => workflows.some((o) => o.id === a));
  const kind = stepKind(view);
  const fromNear = view.from.filter((c) => c.near);
  const nextNear = view.next.filter((c) => c.near);

  return (
    <aside className="panel wf-directions" aria-label={`Directions: ${w.name}`} hidden={props.minimized}>
      <PanelHead title={w.name || 'Untitled workflow'} onClose={props.onClose} back={props.back} onMinimize={props.onMinimize} />
      {(w.description || before.length > 0) && (
        <p className="wf-question-line">
          {w.description}
          {before.length > 0 && (
            <span className="wf-after">
              {w.description ? ' · ' : ''}after{' '}
              {before.map((a, i) => (
                <span key={a}>
                  {i > 0 && ', '}
                  {props.routes.get(a)?.followable ? (
                    <button className="link" onClick={() => props.onFollow(a)}>{nameOfWorkflow(workflows, a)}</button>
                  ) : (
                    nameOfWorkflow(workflows, a)
                  )}
                </span>
              ))}
            </span>
          )}
        </p>
      )}
      <div className="wf-scroll">
        <p className="wf-step-head">
          <span className="wf-step-count">Step {at + 1} of {count}</span>
          {kind && <span className="muted">{kind}</span>}
        </p>
        <ul className="wf-here" aria-label="You are here">
          {view.current.map((card) => (
            <li key={card}>
              <span className="wf-here-name">{nameOf(card)}</span>
              {props.onOpenNote && <button className="link" onClick={() => props.onOpenNote!(card)}>Open note</button>}
            </li>
          ))}
        </ul>
        <ul className="wf-says">
          {directionsText(view, nameOf, w.name || 'this workflow').map((line) => (
            <li key={line}>{line}</li>
          ))}
        </ul>
        <div className="wf-lit">
          <span className="wf-lit-label from"><i aria-hidden="true" />Came from</span>
          <span className="wf-lit-cards">
            {view.from.length === 0 ? <span className="muted">{at === 0 ? 'the start' : '—'}</span>
              : view.from.map((c) => <CardPill key={c.card} id={c.card} kind="from" far={!c.near} step={c.level + 1} nameOf={nameOf} onClick={() => onStep(c.level)} />)}
          </span>
          <span className="wf-lit-label next"><i aria-hidden="true" />Next</span>
          <span className="wf-lit-cards">
            {view.next.length === 0 ? <span className="muted">nothing: an end</span>
              : view.next.map((c) => <CardPill key={c.card} id={c.card} kind="next" far={!c.near} step={c.level + 1} nameOf={nameOf} onClick={() => onStep(c.level)} />)}
          </span>
        </div>
        {(fromNear.length < view.from.length || nextNear.length < view.next.length) && (
          <p className="small-print muted wf-far-note">Dashed: a link that skips steps. That card is current at the step it names.</p>
        )}
        {starts.map(({ card, workflow }) => (
          <p key={`${card}-${workflow.id}`} className="wf-offer">
            {nameOf(card)} starts {workflow.name}.{' '}
            <button className="link" onClick={() => props.onFollow(workflow.id)}>Follow {workflow.name} ›</button>
          </p>
        ))}
        {at === count - 1 && (
          <p className="wf-offer done">
            Done with {w.name || 'this workflow'}.
            {comesAfter.length > 0 && (
              <>
                {' '}After it:{' '}
                {comesAfter.map((o, i) => (
                  <span key={o.id}>
                    {i > 0 && ' '}
                    <button className="wf-after-chip" onClick={() => props.onFollow(o.id)}>{o.name}</button>
                  </span>
                ))}
              </>
            )}
          </p>
        )}
        <div className="wf-steps">
          <button className="wf-steps-toggle" aria-expanded={showList} onClick={() => setListOpen(!showList)}>
            {showList ? '▾' : '▸'} All {count} steps
          </button>
          {showList && (
            <ol className="wf-step-list">
              {route.levels.map((cards, i) => (
                <li key={i} className={i === at ? 'current' : undefined}>
                  <button onClick={() => onStep(i)} aria-current={i === at ? 'step' : undefined}>
                    <span className="wf-step-n">{i + 1}</span>
                    <span className="wf-step-cards">
                      {cards.map((c) => (
                        <span key={c} className="wf-step-card">{nameOf(c)}</span>
                      ))}
                    </span>
                  </button>
                </li>
              ))}
            </ol>
          )}
        </div>
      </div>
      <div className="wf-nav">
        <button className="button wf-nav-prev" onClick={() => nav(at - 1)} disabled={at === 0}>
          <span>‹ Previous</span>
          {at > 0 && <span className="wf-nav-hint">{hint(at - 1)}</span>}
        </button>
        <button className="button primary wf-nav-next" onClick={() => nav(at + 1)} disabled={at === count - 1}>
          <span>Next ›</span>
          {at < count - 1 && <span className="wf-nav-hint">{hint(at + 1)}</span>}
        </button>
      </div>
    </aside>
  );
}

/**
 * Whether the directions of `workflow` (null: none followed) are minimized. Page state only: never in
 * the URL or history, so minimizing and expanding change neither `w`, `step` nor Back. Stepping keeps
 * it; closing Follow, or following another workflow, opens the full directions again.
 */
export function useMinimized(workflow: string | null) {
  const [minimizedFor, setMinimizedFor] = useState<string | null>(null);
  useEffect(() => {
    if (minimizedFor !== null && minimizedFor !== workflow) setMinimizedFor(null);
  }, [workflow, minimizedFor]);
  const minimize = useCallback(() => setMinimizedFor(workflow), [workflow]);
  const expand = useCallback(() => setMinimizedFor(null), []);
  return { minimized: workflow !== null && minimizedFor === workflow, minimize, expand };
}

function Chevron({ to }: { to: 'left' | 'right' }) {
  return (
    <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d={to === 'left' ? 'M7.5 2.5 4 6l3.5 3.5' : 'M4.5 2.5 8 6 4.5 9.5'} />
    </svg>
  );
}

function Cross() {
  return (
    <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
      <path d="M2.5 2.5l7 7M9.5 2.5l-7 7" />
    </svg>
  );
}

/** The space kept between the minimized arrows and a badge or the edit toolbar, as between two badges. */
const ARROWS_GAP = 6;

/**
 * Places the minimized arrows, which sit out of flow in the canvas, so that neither the status line nor the
 * canvas changes size and the view never moves: level with the status line's last row, at its right end,
 * when the line is just above the canvas and that row leaves them room; otherwise at the canvas's top right,
 * just below the status line (or below the edit toolbar where that reaches under them). Their tap targets
 * (44px on a phone) never cover a badge or the toolbar.
 */
function placeArrows(group: HTMLElement) {
  const canvas = group.closest('.canvas');
  if (!canvas) return;
  const before = canvas.closest('.workspace')?.previousElementSibling; // the status line sits above the row of canvas and note
  const status = before?.classList.contains('status') ? before : null;
  const frame = canvas.getBoundingClientRect();
  const { width, height } = group.getBoundingClientRect();
  const reach = Math.max(height, ...[...group.children].map((b) => b.getBoundingClientRect().height));
  const end = Math.min(frame.right - 16, status ? status.getBoundingClientRect().right - parseFloat(getComputedStyle(status).paddingRight) : Infinity);
  const toolbar = canvas.querySelector('.edit-toolbar')?.getBoundingClientRect();
  const taken = [...(status?.children ?? [])].map((b) => b.getBoundingClientRect()).concat(toolbar ?? []);
  const clearAt = (mid: number) =>
    taken.every((r) => r.right + ARROWS_GAP <= end - width || r.left >= end || r.bottom + ARROWS_GAP <= mid - reach / 2 || r.top >= mid + reach / 2);
  const last = status?.lastElementChild?.getBoundingClientRect();
  const levels = [last && last.top + last.height / 2, frame.top + 12 + height / 2, toolbar && toolbar.bottom + ARROWS_GAP + reach / 2];
  const mid = levels.find((m) => m !== undefined && clearAt(m)) ?? frame.top + 12 + height / 2;
  group.style.top = `${mid - height / 2 - frame.top}px`;
  group.style.right = `${frame.right - end}px`;
}

/**
 * The minimized directions: ‹ and › pills over the top right of the canvas, in the look of Public and
 * Offline ready, stepping as Previous and Next do; the step between them ("2/5") opens the full directions
 * again; the × after them closes the directions as the panel's × does. The hidden Directions panel keeps
 * the ← → keys. Each pill is a 44px target on a phone, drawn badge-sized.
 */
export function FollowArrows({ name, step, count, onStep, onExpand, onClose }: { name: string; step: number; count: number; onStep: (index: number) => void; onExpand: () => void; onClose: () => void }) {
  const group = useRef<HTMLSpanElement>(null);
  const expandButton = useRef<HTMLButtonElement>(null);
  // Minimizing hides the button that had the focus: the focus moves here rather than to the page.
  useEffect(() => expandButton.current?.focus({ preventScroll: true }), []);
  // After every render of the page, which draws the status line's badges and the edit toolbar, and on a resize.
  useLayoutEffect(() => {
    const place = () => group.current && placeArrows(group.current);
    place();
    window.addEventListener('resize', place);
    return () => window.removeEventListener('resize', place);
  });
  return (
    <span ref={group} className="wf-mini" role="group" aria-label={`Following ${name}`}>
      <button className="wf-mini-button" onClick={() => onStep(step - 1)} disabled={step === 0} aria-label="Previous step">
        <span className="badge wf-mini-pill arrow"><Chevron to="left" /></span>
      </button>
      <button ref={expandButton} className="wf-mini-button" onClick={onExpand} aria-label="Show directions" title={`Step ${step + 1} of ${count}: show the directions`}>
        <span className="badge wf-mini-pill step"><WorkflowsIcon />{step + 1}/{count}</span>
      </button>
      <button className="wf-mini-button" onClick={() => onStep(step + 1)} disabled={step === count - 1} aria-label="Next step">
        <span className="badge wf-mini-pill arrow"><Chevron to="right" /></span>
      </button>
      <button className="wf-mini-button" onClick={onClose} aria-label="Close directions" title="Close the directions">
        <span className="badge wf-mini-pill arrow"><Cross /></span>
      </button>
    </span>
  );
}

/** A chip input for names (Workflow tags), in its own dashed look: never `#`, never a cluster. */
export function WorkflowTagInput({ tags, onChange }: { tags: string[]; onChange: (tags: string[]) => void }) {
  const [draft, setDraft] = useState('');
  const commit = (text: string) => {
    const names = text.split(',').map((t) => t.trim()).filter(Boolean);
    if (names.length) onChange([...tags, ...names]);
  };
  return (
    <div className="tag-input wtag-input">
      {tags.map((t) => (
        <span key={t} className="wtag">
          {t}
          <button aria-label={`Remove workflow tag ${t}`} onClick={() => onChange(tags.filter((x) => x !== t))}>×</button>
        </span>
      ))}
      <input
        className="tag-draft"
        value={draft}
        placeholder={tags.length ? 'Add…' : 'Add a workflow tag'}
        aria-label="Add a workflow tag"
        onChange={(e) => {
          const pieces = e.target.value.split(',');
          if (pieces.length > 1) commit(pieces.slice(0, -1).join(','));
          setDraft(pieces[pieces.length - 1]);
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            commit(draft);
            setDraft('');
          } else if (e.key === 'Backspace' && !draft && tags.length) onChange(tags.slice(0, -1));
        }}
        onBlur={() => {
          commit(draft);
          setDraft('');
        }}
      />
    </div>
  );
}

export type CardInWorkflow = { workflow: Workflow; step: number; start: boolean; end: boolean };

/** "W1 · start", "W7 · step 10 · end": where a card stands in a workflow. */
export function roleLabel(entry: CardInWorkflow): string {
  const name = entry.workflow.name || 'Untitled workflow';
  if (entry.start) return `${name} · start`;
  return `${name} · step ${entry.step + 1}${entry.end ? ' · end' : ''}`;
}

/** The note sheet's own rows: the card's Workflow tags, then the workflows it is in, each followable from it. */
export function NoteWorkflowRows({ tags, entries, routes, onFollow }: { tags: string[]; entries: CardInWorkflow[]; routes: Map<string, Route>; onFollow: (id: string, step: number) => void }) {
  if (!tags.length && !entries.length) return null;
  return (
    <div className="note-wf">
      {tags.length > 0 && (
        <p className="note-wf-row">
          <span className="note-wf-label">Workflow tags</span>
          {tags.map((t) => (
            <span key={t} className="wtag">{t}</span>
          ))}
        </p>
      )}
      {entries.length > 0 && (
        <div className="note-wf-row">
          <span className="note-wf-label">In workflows</span>
          {entries.map((e) => (
            <button key={e.workflow.id} className="wf-in-chip" disabled={!routes.get(e.workflow.id)?.followable} onClick={() => onFollow(e.workflow.id, e.step)}>
              <WorkflowsIcon /> {roleLabel(e)} · Follow from here
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

const STATE_NOTE: Record<string, string> = {
  gone: 'link deleted',
  'not-on-link': 'not on its link',
  'against-arrow': 'against the arrow',
  unreachable: 'not reachable',
  loop: 'loops back',
};

/** The route editor (Edit mode): name, question, start, prerequisites, the steps in route order, the ends and what is wrong. */
export function WorkflowEditor(props: {
  workflow: Workflow;
  route: Route;
  workflows: Workflow[];
  nameOf: (id: string) => string;
  picking: boolean;
  onPicking: (on: boolean) => void;
  onPatch: (patch: Patch, key?: string) => void;
  onRemoveStepAt: (index: number) => void;
  onTry: () => void;
  onDelete: () => void;
  onDone: () => void;
  isNew: boolean;
}) {
  const { workflow: w, route, workflows, nameOf } = props;
  const phone = usePhone();
  const [compact, setCompact] = useState(!props.isNew);
  const [blankName, setBlankName] = useState<string | null>(null);
  const warnings = [...route.warnings, afterWarning(w, workflows)].filter((x): x is NonNullable<typeof x> => x !== null);
  const steps = [...route.steps].sort(
    (a, b) => (route.levelOf.get(a.from) ?? 999) - (route.levelOf.get(b.from) ?? 999) || a.index - b.index,
  );
  const others = workflows.filter((o) => o.id !== w.id && !(w.after ?? []).includes(o.id));
  const why = cannotFollow(route);
  const howTo = props.picking || !route.start ? 'Click a card on the canvas to start from it.' : 'Click a dashed link (＋) to add it; click a solid one (−) to take it out.';

  if (phone && compact) {
    return (
      <aside className="panel wf-editor compact" aria-label={`Editing ${w.name}`}>
        <p className="wf-bar">
          <strong>{w.name || 'Untitled workflow'}</strong>
          <span className="muted"> · {w.steps.length} step{w.steps.length === 1 ? '' : 's'}</span>
          {warnings.length > 0 && <span className="wf-warn"> · ⚠ {warnings.length}</span>}
        </p>
        <p className="small-print muted wf-bar-hint">{howTo}</p>
        <div className="wf-bar-actions">
          <button className="button" onClick={() => setCompact(false)}>Steps</button>
          <button className="button primary" onClick={props.onDone}>Done</button>
        </div>
      </aside>
    );
  }

  return (
    <aside className="panel wf-editor" aria-label={`Editing ${w.name}`}>
      <PanelHead title={props.isNew ? 'New workflow' : 'Edit workflow'} onClose={props.onDone} back={{ label: 'All workflows', onClick: props.onDone }} />
      <p className="wf-how small-print">{howTo}</p>
      <label className="field">
        <span className="field-label">Name</span>
        <input
          className="input"
          value={blankName ?? w.name}
          autoFocus={props.isNew}
          onFocus={(e) => props.isNew && e.currentTarget.select()}
          onChange={(e) => {
            const name = e.target.value;
            setBlankName(name.trim() ? null : name);
            if (name.trim()) props.onPatch({ name }, `wf-name:${w.id}`);
          }}
          onBlur={() => {
            if (blankName === null) return;
            setBlankName(null);
            props.onPatch({ name: 'Untitled workflow' }, `wf-name:${w.id}`);
          }}
        />
      </label>
      <label className="field">
        <span className="field-label">Question <span className="field-hint">· optional</span></span>
        <input className="input" value={w.description ?? ''} placeholder="What does it answer?" onChange={(e) => props.onPatch({ description: e.target.value || undefined }, `wf-question:${w.id}`)} />
      </label>
      <div className="field" role="group" aria-label="Start">
        <span className="field-label">Start</span>
        <div className="wf-start">
          {route.start ? <span className="wf-start-card">{nameOf(route.start)}</span> : <span className="muted">No start card</span>}
          {props.picking ? (
            <button className="link" onClick={() => props.onPicking(false)} disabled={!route.start}>Cancel</button>
          ) : (
            <button className="link" onClick={() => props.onPicking(true)}>Change</button>
          )}
        </div>
        {(props.picking || !route.start) && <span className="small-print wf-picking">Click a card on the canvas to start from it.</span>}
      </div>
      <div className="field" role="group" aria-label="Comes after">
        <span className="field-label">Comes after</span>
        <div className="wf-after-edit">
          {(w.after ?? []).map((a) => (
            <span key={a} className="tag">
              {nameOfWorkflow(workflows, a)}
              <button aria-label={`Remove ${nameOfWorkflow(workflows, a)}`} onClick={() => props.onPatch({ after: (w.after ?? []).filter((x) => x !== a) })}>×</button>
            </span>
          ))}
          {others.length > 0 && (
            <select className="input wf-after-add" value="" aria-label="Add a workflow it comes after" onChange={(e) => e.target.value && props.onPatch({ after: [...(w.after ?? []), e.target.value] })}>
              <option value="">Add…</option>
              {others.map((o) => (
                <option key={o.id} value={o.id}>{o.name || 'Untitled workflow'}</option>
              ))}
            </select>
          )}
          {others.length === 0 && (w.after ?? []).length === 0 && <span className="muted small-print">No other workflows.</span>}
        </div>
      </div>
      {warnings.map((x) => (
        <p key={x.kind} className="wf-lint" role="note">{x.text}</p>
      ))}
      <div className="field" role="group" aria-label="Steps">
        <span className="field-label">Steps <span className="field-hint">· {w.steps.length}</span></span>
        {steps.length === 0 && <span className="muted small-print">{route.start ? 'None yet: click a dashed link on the canvas.' : 'Choose a start card first.'}</span>}
        <ul className="wf-tree">
          {steps.map((s) => (
            <li key={s.index} className={s.state !== 'ok' ? 'lost' : undefined} style={{ paddingLeft: `${Math.min(route.levelOf.get(s.from) ?? 0, 6) * 10}px` }}>
              <span className="wf-tree-step" title={`${nameOf(s.from)} → ${s.to ? nameOf(s.to) : '?'}`}>
                {shortCard(nameOf(s.from))} → {s.to ? shortCard(nameOf(s.to)) : '?'}
                {s.state !== 'ok' && <span className="wf-tree-state"> · {STATE_NOTE[s.state]}</span>}
              </span>
              <button className="icon-text" aria-label={`Take out ${nameOf(s.from)} → ${s.to ? nameOf(s.to) : 'a deleted link'}`} onClick={() => props.onRemoveStepAt(s.index)}>×</button>
            </li>
          ))}
        </ul>
      </div>
      <div className="field" role="group" aria-label="Ends">
        <span className="field-label">Ends <span className="field-hint">· worked out</span></span>
        <span className="wf-ends">{route.ends.length ? route.ends.map(nameOf).join(', ') : <span className="muted">—</span>}</span>
      </div>
      <div className="wf-editor-actions">
        <button className="button" onClick={props.onTry} disabled={why !== null} title={why ?? undefined}><WorkflowsIcon /> Try it</button>
        {phone && <button className="button" onClick={() => setCompact(true)}>Build on canvas</button>}
        <button className="button primary" onClick={props.onDone}>Done</button>
      </div>
      <button className="danger-button" onClick={props.onDelete}>Delete workflow</button>
      <p className="muted small-print">Delete takes it out at once; ⌘Z brings it back, and so does History. Workflows that came after it lose that prerequisite.</p>
    </aside>
  );
}
