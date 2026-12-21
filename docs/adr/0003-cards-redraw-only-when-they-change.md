# 3. A change to one card redraws that card only, and a card's Markdown is compiled only when its text changes

Status: Accepted
Date: 2026-12-22

## Context

Big graphs were slow to type in and slow to open. An investigation measured why and listed candidate
changes; the owner chose the first two: "i want both fixes 1 and 2 to go in the same feature branch."

What the investigation found (December 2026, real headless Chrome against a local copy of the data;
nothing was changed then):

- On every change of page state, every card on the canvas was rendered again, and rendering a card
  compiled its Markdown from scratch (`react-markdown` with GFM, math, raw HTML, sanitising, KaTeX and
  highlight.js). One typed key made that happen eight times: twice at the key, and six more times at
  the autosave that follows it (the save status changing, the saved version arriving).
- Two things each made every card render again, and either alone was enough:
  1. `useEditor` returned a new `edit` function on every render. The page built `onPlace` from it,
     the canvas built `onResized` from that and put it in every card's `data`, and `mergeNodes`
     (`frontend/lib/flow.ts`) rightly treats a new function as a change. So every card was a new card
     to React Flow on every render of the page.
  2. The canvas handed React Flow handlers written inline, new on every render. React Flow passes
     `onNodeClick` to every card's wrapper, which defeats the `memo` it wraps each card in. The card
     components themselves were not memoized.
- "Fix 1" (candidate change #1) is to keep each card's compiled Markdown until its text changes.
  "Fix 2" (#2) is to remove both triggers: the same `edit`, `undo` and `redo` on every render, the
  same handlers passed to React Flow, and memoized card components.
- The investigation tried #1 as a throwaway experiment and measured it. It did not try the whole of
  #2, and expected it to be "tidiness, not a visible gain" once #1 was in.

The two graphs measured, then and now:

| Graph | Text cards | Relationships | Characters of card text |
|---|---|---|---|
| "LLD internals" (public) | 93 | 72 | 59,108 |
| The owner's largest private graph | 334 | 329 | 234,166 |

## Decision

1. **A card's Markdown is its own memoized component.** `CardMarkdown` (`frontend/components/ImageViewer.tsx`)
   takes the card's text and nothing else, and `memo` keeps what it drew while the text is the same
   string. The options and the element overrides it compiles with are module constants. A picture in
   a card still follows its source (signed in or public, online or offline) because it reads that
   from context, which reaches through `memo`.
2. **The editor's actions are made once.** `useEditor` creates `edit`, `undo`, `redo`, `rename`,
   `rebase`, `retry`, `keepMine`, `allowLeaving` and `reset` once and keeps them in state. None of
   them reads the editor from the render that made it: each asks React for the editor as it is when
   the change is applied (the updater form of `setEditor`), or goes through a ref.
3. **Every handler React Flow keeps is one function that runs the newest closure.** `useLatest`
   (`frontend/components/GraphView.tsx`) returns a function that never changes and calls whatever
   was passed on the latest render. `onNodesChange`, `onEdgesChange`, `onNodeDragStart`,
   `onNodeDragStop`, `onConnect`, `onDelete`, `onNodeClick`, `onEdgeClick` and `onPaneClick` go
   through it, and so do the two callbacks that live in every card's `data` (`onResized`,
   `onToggle`). The option objects React Flow compares by identity (`deleteKeyCode`,
   `fitViewOptions`, `proOptions`) are module constants.
4. **The card components are memoized on what they are drawn from.** `NoteNode` and `GroupNode` are
   `memo(…, sameCard)`, and `sameCard` (`frontend/lib/flow.ts`) compares `id`, `data` and `selected`.
   `data` is compared by identity: `mergeNodes` already keeps a card's `data` the same object until
   something in it changes.

The rules this leaves for later changes:

- A callback put in a card's `data` must be the same function on every render. A new one is a new
  `data` for every card, and every card renders.
- A handler React Flow keeps or passes on (its own `on…` props: for cards, relationships, the pane,
  connections and deletions) goes through `useLatest`, or is otherwise the same function on every
  render. The plain DOM handlers that end on the canvas's wrapper element (`onDoubleClick` and the
  drag-and-drop ones) may stay as they are.
- A card component reads nothing React Flow passes it but `id`, `data` and `selected`. One that
  needs more (its size, whether it is being dragged) must add that to `sameCard`, or it will show a
  stale value.
- Whatever a card's Markdown is compiled from must be a prop of `CardMarkdown`. Today that is the
  text alone.

## What was measured

Method, the same as the investigation's: the repository's own local API (`backend/local_server.py`)
on SQLite with a copy of the two graphs, a static server per build, the installed Chrome headless
at 1440 by 900, Chrome's performance trace, and Chrome's own CPU throttle for "4x" (about a
mid-range phone). Three production builds of the same page: the commit before this work
(`ef4da1f`), change 1 alone (`256351f`), and changes 1 and 2 (`cef7ca5`). One keystroke is the main
thread task that handles the key: the page cannot paint or take input until it ends. Keys were typed
far enough apart for each key's autosave to finish before the next. Card renders were counted with a
counter added to the card component in a separate build of each.

Two runs of each, both shown. Milliseconds.

**One keystroke: how long the page is frozen** (median over the keys of a run; 10 to 20 keys a run)

| Graph, speed | Before | Change 1 only | Changes 1 and 2 |
|---|---|---|---|
| "LLD internals", laptop | 142 / 140 | 10.2 / 10.1 | 6.7 / 6.8 |
| "LLD internals", 4x | 548 / 556 | 46.8 / 47.6 | 30.7 / 31.0 |
| Private graph, laptop | 318 / 313 | 28.2 / 28.2 | 15.4 / 15.1 |
| Private graph, 4x | 1,416 / 1,419 | 135 / 136 | 75.6 / 75.9 |

**One key and the autosave that follows it: all the work the page does**

| Graph, speed | Before | Change 1 only | Changes 1 and 2 |
|---|---|---|---|
| "LLD internals", laptop | 513 / 488 | 45 / 44 | 30 / 30 |
| "LLD internals", 4x | 2,279 / 2,380 | 208 / 213 | 141 / 146 |
| Private graph, laptop | 1,272 / 1,277 | 125 / 126 | 74 / 72 |
| Private graph, 4x | 5,778 / 5,641 | 600 / 571 | 329 / 354 |

**Card renders** ("LLD internals" / private graph)

| Step | Before | Change 1 only | Changes 1 and 2 |
|---|---|---|---|
| One key | 186 / 668 (every card, twice) | the same | 1 / 1 |
| The autosave that follows | 558 / 2,004 (every card, six times) | the same | 0 / 0 |
| A card selected | 186 / 668 | the same | 1 / 1 |
| Edit switched on | 372 / 1,336 | the same | 172 / 666 |
| Opening the graph, repeat visit | 838 to 931 / 3,006 | 838 to 5,582 / 2,672 to 3,340 | 121 / 338 |

With change 1 alone the cards render as often as before; what it removes is the compile inside all
but the first of those renders. Opening a graph changes the page state a varying number of times
(the service worker, the other graphs being saved for offline), which is the spread in the last row;
with both changes the count no longer depends on it.

**Opening the graph on a repeat visit** (from navigation start; the page and the saved copy come
from the service worker, then the fresh copy from the local API)

| Graph, speed | Measure | Before | Change 1 only | Changes 1 and 2 |
|---|---|---|---|---|
| "LLD internals", laptop | Browser busy, in all | 946 / 945 | 417 / 422 | 404 / 408 |
| | Cards first painted | 401 / 409 | 333 / 335 | 330 / 332 |
| | Last stall of 50 ms or more ends | 1,074 / 1,075 | 333 / 334 | 329 / 332 |
| "LLD internals", 4x | Browser busy, in all | 3,794 / 4,123 | 1,710 / 1,841 | 1,742 / 1,732 |
| | Cards first painted | 1,619 / 1,701 | 1,274 / 1,373 | 1,336 / 1,344 |
| | Last stall of 50 ms or more ends | 4,630 / 4,937 | 2,840 / 2,985 | 2,908 / 2,898 |
| Private graph, laptop | Browser busy, in all | 1,892 / 1,878 | 701 / 691 | 641 / 630 |
| | Cards first painted | 651 / 645 | 481 / 473 | 475 / 462 |
| | Last stall of 50 ms or more ends | 2,139 / 2,122 | 978 / 967 | 923 / 909 |
| Private graph, 4x | Browser busy, in all | 7,956 / 8,078 | 2,762 / 2,898 | 2,742 / 2,722 |
| | Cards first painted | 2,606 / 2,698 | 1,895 / 1,961 | 1,968 / 1,893 |
| | Last stall of 50 ms or more ends | 8,786 / 8,914 | 3,716 / 3,989 | 3,911 / 3,727 |

The investigation's own figure for the first row of the first table was 129 ms, and a check run in
this harness earlier the same day gave 129 ms too; the runs above gave 141. The three builds were
measured turn and turn about in one session, so the comparison between them holds; the absolute
figures move by about a tenth with the state of the machine.

The second trigger was also measured alone, as a throwaway build of the commit before this work with
only `onNodeClick` made the same function on every render: the renders halved (one pass per key and
three per autosave, instead of two and six) and so did the freeze (67 ms on "LLD internals" at
laptop speed, 167 ms on the private graph). The investigation had inferred that trigger from the
counts without trying it; it is confirmed.

## Consequences

- Typing in a card of the largest graph freezes the page for about 15 ms a key on a laptop where it
  froze it for about 315 ms, and for about 76 ms at phone-like speed where it froze it for about 1.4
  seconds. A key and its autosave cost about 73 ms of work on a laptop where they cost about 1.3
  seconds.
- Change 1 does most of it. Change 2 adds a gain that can be seen: at phone-like speed on the
  largest graph a key goes from about 136 ms to about 76 ms, from above to below the tenth of a
  second at which typing starts to feel late, and the work for a key and its autosave from about 585
  to about 340 ms. The investigation had expected no visible gain from it.
- Opening a graph on a repeat visit takes about a third of the browser work it took (private graph,
  laptop: 1.9 s to 0.64 s; at 4x: 8.0 s to 2.7 s), and the cards are painted sooner (0.65 s to 0.47
  s; at 4x: 2.65 s to 1.9 s). Nearly all of that is change 1. Change 2 adds about 60 ms on a laptop
  and nothing that stands out from the run-to-run spread at 4x: when a graph opens every card is
  new and must be rendered once, whatever is memoized.
- What a key still costs on the largest graph (about 76 ms at 4x) is spread thin: the page building
  the graph again from the document (about a quarter), React (about a fifth), React Flow's own
  store and its subscribers (about a fifth), the browser's style, layout and paint, and the edited
  card's own Markdown (about a tenth). Every relationship is still rendered again on every edit,
  because each is handed to React Flow as a new object; they are cheap, and it was not asked for.
- Switching Edit on or off still renders every card (each one's mode changes), and upload progress
  still reaches every card through context. Neither compiles any Markdown now.
- The rules above are the cost. A card component that reads something `sameCard` does not compare
  shows a stale value, and a new callback in `data` or a new inline handler on `<ReactFlow>` brings
  the full redraw back without any test of behaviour failing. The tests that count renders are
  there for the second; they fail on the commit before this work.
- Those tests read React's internals through a DevTools hook (which components rendered in a
  commit). A React upgrade may change those internals. Each test first checks that the hook was
  called and that the edited card was seen rendering, so it fails loudly then, not silently.
- `useLatest` writes a ref while rendering, as the canvas already did for the selection. A handler
  called from an event sees the latest render; it is not for anything called while rendering.

## Alternatives considered

- **Change 1 alone.** It removes most of the cost, and the investigation expected the rest to be
  tidiness. Measured, it is not only that: on the largest graph at phone-like speed a key still
  froze the page for about 136 ms with change 1 alone, and for about 76 ms with both. The owner asked for both.
- **Change 2 alone.** Every render that is still needed would compile its card again: every card
  when Edit is switched on or off and on every tick of an upload's progress, which reaches the cards
  through context.
- **`useCallback` with dependency lists for the handlers.** Several handlers read the document,
  which is a new object after every edit, so they would still be new functions on every key, and
  React Flow would still be handed them on every key. It also leaves a wrong dependency list as a
  way to act on an old document. `useLatest` has no list to get wrong.
- **React's `useEffectEvent`.** It gives the same "always the newest closure", but its functions
  are for calling from effects only and must not be passed to other components, which is exactly
  what a handler given to React Flow is.
- **`memo` with React's default comparison on the card components.** It would work for typing. It
  would also render a card on every frame of a drag or a resize, because React Flow passes each card
  its position and size, and the cards read neither. `sameCard` names what a card is drawn from, and
  a test holds it to that.
- **`useMemo` around the Markdown inside the card** (the investigation's experiment). The same
  effect as `CardMarkdown`, but the compile stays tied to the card component's own renders and to a
  dependency list. A component that takes the text as its only prop cannot depend on anything else
  by accident.
- **Keeping each relationship's object the same when it did not change**, as `mergeNodes` does for
  cards. Not done: it is not part of what was asked, and relationships are cheap to render. They
  are still all rendered again on every edit (see Consequences).
- **Drawing only the cards in view.** A separate candidate from the same investigation, with its
  own effects on search and on the fitted view. Not part of this decision.
