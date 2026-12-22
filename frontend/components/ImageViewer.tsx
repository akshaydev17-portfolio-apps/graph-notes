'use client';

/**
 * A note's pictures, full size. A picture in a note's Markdown, as the note sheet shows it
 * (NoteMarkdown), opens on a click or a tap, or Enter, in a dark overlay over the whole
 * screen: the picture whole and centred, its shape kept, never enlarged past its own size
 * (lib/imageView.ts). Pinch or the wheel (a trackpad pinch or scroll) zooms, a drag moves it.
 * The x button, a click or tap beside the picture, Esc, or Back closes it. A picture inside a
 * link is left as it was: it follows its link.
 *
 * It opens whatever the rendered <img> shows (its currentSrc), so a picture from any
 * address opens the same way, the app's own included. Opening adds one history entry
 * (same address) so that Back on a phone closes the overlay instead of leaving the
 * graph; every other way of closing goes back through that entry, so history never grows.
 * useFullView is the one way in: anything that holds a picture element can open it.
 *
 * A picture from the graph's own library (`attachments/<slug>/<file>`, lib/images.ts) is fetched
 * through the API, from the graph named by ImageSource: the owner's route on your own graph, the
 * public route on anyone else's. Where it cannot be drawn it says why in a quiet box, never the
 * browser's broken-picture icon: "Image removed" (deleted from the library), "Not saved for offline
 * yet" (offline, and not in the pictures' offline copy, which the service worker answers from), or
 * "Not in this graph's images" (a path naming another graph). The card on the canvas draws its
 * pictures the same way (CardMarkdown).
 */
import { createContext, memo, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ComponentProps, type KeyboardEvent, type PointerEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import Markdown, { type Components } from 'react-markdown';

import { API_BASE } from '@/lib/graphData';
import { resolveImage } from '@/lib/images';
import { MARKDOWN_OPTIONS } from '@/lib/markdown';
import { forgetOfflineImage } from '@/lib/offlineImages';
import { fittedView, panBy, pinch, wheelFactor, zoomAt, type Point, type Size, type View } from '@/lib/imageView';

/**
 * The graph whose notes are drawn, so a library path finds its picture; null outside a graph. `at` is set
 * on a history preview; `removed` holds the pictures deleted in this tab, which the browser may still hold
 * in memory and would otherwise draw.
 */
export const ImageSource = createContext<{ slug: string; mine: boolean; at?: number; removed?: ReadonlySet<string> } | null>(null);

/** The picture on show, and the element it was opened from (focus goes back to it). */
type Picture = { src: string; alt: string; from: HTMLElement; size: Size | null };

/** Marks the history entry the overlay added. */
const ENTRY = 'graphNotesFullView';
/** Space kept clear around the fitted picture, in CSS pixels: 16 at the sides, and above and
 *  below enough for the close button (44px, 8px from the top), so it never sits on the picture. */
const MARGIN = { x: 16, y: 60 };
/** How far a pointer moves before a press counts as a drag rather than a tap. */
const TAP_SLOP = 6;

const ownEntry = () => (window.history.state as Record<string, unknown> | null)?.[ENTRY] === true;

/**
 * Opens pictures full size: `show(img)` opens what that element shows; render `viewer`
 * once anywhere (it draws over the whole screen). Unmounted while open, it closes too,
 * taking its history entry back.
 */
export function useFullView(): { show: (img: HTMLImageElement) => void; viewer: ReactNode } {
  const [shown, setShown] = useState<Picture | null>(null);
  const closing = useRef(false);
  const open = useRef(false);
  open.current = shown !== null;

  const show = useCallback((img: HTMLImageElement) => {
    const src = img.currentSrc || img.src;
    if (!src || open.current) return;
    closing.current = false;
    window.history.pushState({ ...((window.history.state as object | null) ?? {}), [ENTRY]: true }, '');
    const size = img.complete && img.naturalWidth > 0 ? { w: img.naturalWidth, h: img.naturalHeight } : null;
    setShown({ src, alt: img.alt, from: img, size });
  }, []);

  const close = useCallback(() => {
    if (closing.current) return;
    closing.current = true;
    if (ownEntry()) window.history.back(); // its popstate closes the overlay
    else setShown(null);
  }, []);

  useEffect(() => {
    if (!shown) return;
    const back = () => setShown(null);
    window.addEventListener('popstate', back);
    return () => window.removeEventListener('popstate', back);
  }, [shown]);

  useEffect(
    () => () => {
      if (open.current && ownEntry()) window.history.back();
    },
    [],
  );

  return { show, viewer: shown && <ImageViewer key={shown.src} picture={shown} onClose={close} /> };
}

/** A note's Markdown, as the note sheet shows it, with each picture opening full size. */
export const NoteMarkdown = memo(function NoteMarkdown({ text }: { text: string }) {
  const { show, viewer } = useFullView();
  // One stable component, so a re-render never reloads the pictures.
  const components = useMemo<Components>(
    () => ({
      a: ({ node: _node, ...props }: ComponentProps<'a'> & { node?: unknown }) => (
        <InLink.Provider value={true}>
          <a {...props} />
        </InLink.Provider>
      ),
      img: ({ node: _node, ...props }: ComponentProps<'img'> & { node?: unknown }) => <NotePicture {...props} show={show} />,
    }),
    [show],
  );
  return (
    <>
      <Markdown {...MARKDOWN_OPTIONS} components={components}>
        {text}
      </Markdown>
      {viewer}
    </>
  );
});

/** Whether what is drawn sits inside a link in the note. */
const InLink = createContext(false);

/** A quiet box where a picture cannot be drawn, saying why. */
export function ImageBox({ title, detail }: { title: string; detail?: string }) {
  return (
    <span className="image-box" role="img" aria-label={detail ? `${title}: ${detail}` : title}>
      <span className="image-box-title">{title}</span>
      {detail && <span className="image-box-detail">{detail}</span>}
    </span>
  );
}

type Trouble = 'removed' | 'offline' | 'failed' | null;

/**
 * A note's picture, its library path resolved (ImageSource). When a library picture fails to load,
 * it asks once why: offline, or a 404 from a reachable server (deleted from the library).
 */
function Picture({ src, alt, onOpen, ...props }: ComponentProps<'img'> & { onOpen?: (img: HTMLImageElement) => void }) {
  const where = useContext(ImageSource);
  const resolved = resolveImage(typeof src === 'string' ? src : undefined, where, API_BASE);
  const url = resolved.kind === 'foreign' ? null : resolved.url;
  const [trouble, setTrouble] = useState<{ url: string | null; why: Trouble }>({ url, why: null });
  const why = trouble.url === url ? trouble.why : null;
  const name = alt || 'This image';

  if (resolved.kind === 'foreign') return <ImageBox title="Not in this graph's images" detail={`${name} is in the images of “${resolved.slug}”`} />;
  if (why === 'removed' || (resolved.kind === 'library' && where?.removed?.has(resolved.file))) return <ImageBox title="Image removed" detail={`${name} was deleted from this graph's images`} />;
  if (why === 'offline') return <ImageBox title="Not saved for offline yet" detail={alt || undefined} />;
  if (why === 'failed') return <ImageBox title="Image not loaded" detail={`${name} could not be fetched; try again later`} />;
  const failed = async () => {
    if (resolved.kind !== 'library') return; // a web picture fails as it always did
    if (!navigator.onLine) return setTrouble({ url, why: 'offline' });
    try {
      const res = await fetch(resolved.url, { method: 'HEAD', credentials: 'same-origin', cache: 'no-store' });
      // Gone from the library: this device's offline copy of it goes too.
      if (res.status === 404) void forgetOfflineImage(resolved.url);
      setTrouble({ url, why: res.status === 404 ? 'removed' : 'failed' });
    } catch {
      setTrouble({ url, why: 'offline' });
    }
  };
  if (!onOpen) return <img {...props} src={resolved.url} alt={alt} onError={failed} />;
  return (
    <img
      {...props}
      src={resolved.url}
      alt={alt}
      onError={failed}
      role="button"
      tabIndex={0}
      aria-label={alt ? `${alt} (open full size)` : 'Open picture full size'}
      onClick={(e) => onOpen(e.currentTarget)}
      onKeyDown={(e: KeyboardEvent<HTMLImageElement>) => {
        if (e.key !== 'Enter' && e.key !== ' ') return;
        e.preventDefault();
        onOpen(e.currentTarget);
      }}
    />
  );
}

/** A picture in the note: one inside a link is drawn as it is, any other opens full size. */
function NotePicture({ show, ...props }: ComponentProps<'img'> & { show: (img: HTMLImageElement) => void }) {
  const inLink = useContext(InLink);
  return <Picture {...props} onOpen={inLink ? undefined : show} />;
}

/** How a card on the canvas draws its note's pictures (it opens nothing: a tap opens the note). */
const CARD_MARKDOWN: Components = {
  img: ({ node: _node, ...props }: ComponentProps<'img'> & { node?: unknown }) => <Picture {...props} />,
};

/**
 * A note's Markdown, as its card on the canvas shows it. It is compiled when the card's text changes and
 * at no other time: `memo` keeps what was drawn for as long as `text` is the same string, however often
 * the card, the canvas or the page is drawn again. Compiling is by far the most expensive part of drawing
 * a card, and a canvas holds hundreds of cards (docs/adr/0003-cards-redraw-only-when-they-change.md).
 *
 * `text` is all that goes into the compile: the options and CARD_MARKDOWN are constants. So nothing else
 * may be read here. A picture does depend on more (the graph, a history preview, a picture deleted in this
 * tab), and reads it from ImageSource itself (Picture), which reaches it through `memo`.
 */
export const CardMarkdown = memo(function CardMarkdown({ text }: { text: string }) {
  return (
    <Markdown {...MARKDOWN_OPTIONS} components={CARD_MARKDOWN}>
      {text}
    </Markdown>
  );
});

/** Where a pointer is, from the centre of `el`. */
function fromCentre(el: HTMLElement, e: { clientX: number; clientY: number }): Point {
  const r = el.getBoundingClientRect();
  return { x: e.clientX - (r.left + r.width / 2), y: e.clientY - (r.top + r.height / 2) };
}

/** The room the overlay leaves for the picture. */
const roomIn = (el: HTMLElement): Size => ({ w: Math.max(1, el.clientWidth - 2 * MARGIN.x), h: Math.max(1, el.clientHeight - 2 * MARGIN.y) });

function ImageViewer({ picture, onClose }: { picture: Picture; onClose: () => void }) {
  const overlay = useRef<HTMLDivElement>(null);
  const image = useRef<HTMLImageElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const [size, setSize] = useState<Size | null>(picture.size);
  const [screen, setScreen] = useState<Size | null>(null);
  const [view, setView] = useState<View | null>(null);
  const [failed, setFailed] = useState(false);
  // Pointers down on the overlay, and what the press they make up has done so far.
  const pointers = useRef(new Map<number, Point>());
  const press = useRef({ start: { x: 0, y: 0 }, onPicture: false, moved: false, pinched: false });

  // The room it has, before the first paint, and again whenever the screen turns or resizes.
  useLayoutEffect(() => {
    const el = overlay.current!;
    const measure = () => setScreen((was) => {
      const now = roomIn(el);
      return was && was.w === now.w && was.h === now.h ? was : now;
    });
    measure();
    const watch = new ResizeObserver(measure);
    watch.observe(el);
    return () => watch.disconnect();
  }, []);

  // Fitted afresh once both sizes are known, and whenever the room changes.
  useLayoutEffect(() => {
    if (size && screen) setView(fittedView(size, screen));
  }, [size, screen]);

  // Focus moves into the overlay, and back to the picture it came from once it closes.
  useEffect(() => {
    closeButton.current?.focus();
    const from = picture.from;
    return () => {
      if (from.isConnected) from.focus({ preventScroll: true });
    };
  }, [picture.from]);

  // Esc closes; Tab stays on the close button, the overlay's one control.
  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      } else if (e.key === 'Tab') {
        e.preventDefault();
        closeButton.current?.focus();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [onClose]);

  // The wheel zooms around the pointer; React's wheel listener is passive, so this one is the page's own.
  useEffect(() => {
    const el = overlay.current!;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      if (!size || !screen) return;
      const at = fromCentre(el, e);
      setView((v) => v && zoomAt(v, wheelFactor(e.deltaY, e.deltaMode, e.ctrlKey), at, size, screen));
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [size, screen]);

  const onPointerDown = (e: PointerEvent<HTMLDivElement>) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    const at = fromCentre(e.currentTarget, e);
    e.currentTarget.setPointerCapture(e.pointerId);
    if (pointers.current.size === 0) press.current = { start: at, onPicture: e.target === image.current, moved: false, pinched: false };
    pointers.current.set(e.pointerId, at);
    if (pointers.current.size > 1) press.current.pinched = true;
  };

  const onPointerMove = (e: PointerEvent<HTMLDivElement>) => {
    const was = pointers.current.get(e.pointerId);
    if (!was) return;
    const now = fromCentre(e.currentTarget, e);
    const other = [...pointers.current].find(([id]) => id !== e.pointerId)?.[1];
    pointers.current.set(e.pointerId, now);
    const { start } = press.current;
    if (Math.hypot(now.x - start.x, now.y - start.y) > TAP_SLOP) press.current.moved = true;
    if (!size || !screen) return;
    setView((v) => v && (other ? pinch(v, [was, other], [now, other], size, screen) : panBy(v, { x: now.x - was.x, y: now.y - was.y }, size, screen)));
  };

  const onPointerEnd = (e: PointerEvent<HTMLDivElement>) => {
    if (!pointers.current.delete(e.pointerId) || pointers.current.size > 0) return;
    const { onPicture, moved, pinched } = press.current;
    // A tap or click beside the picture closes it; a drag, a pinch or a tap on the picture does not.
    if (e.type === 'pointerup' && !onPicture && !moved && !pinched) onClose();
  };

  const placed = size && view;
  const larger = placed && screen && (size.w * view.scale > screen.w + 0.5 || size.h * view.scale > screen.h + 0.5);
  return createPortal(
    <div
      ref={overlay}
      className="full-view"
      role="dialog"
      aria-modal="true"
      aria-label={picture.alt ? `Picture: ${picture.alt}` : 'Picture'}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerEnd}
      onPointerCancel={onPointerEnd}
    >
      {failed ? (
        <p className="full-view-error">The picture could not be loaded.</p>
      ) : (
        <img
          ref={image}
          className={`full-view-picture${larger ? ' can-drag' : ''}`}
          src={picture.src}
          alt={picture.alt}
          draggable={false}
          style={
            placed
              ? { width: size.w * view.scale, height: size.h * view.scale, transform: `translate(-50%, -50%) translate(${view.x}px, ${view.y}px)` }
              : { maxWidth: `calc(100% - ${2 * MARGIN.x}px)`, maxHeight: `calc(100% - ${2 * MARGIN.y}px)`, transform: 'translate(-50%, -50%)' }
          }
          onLoad={(e) => {
            const img = e.currentTarget;
            if (!size && img.naturalWidth > 0) setSize({ w: img.naturalWidth, h: img.naturalHeight });
          }}
          onError={() => setFailed(true)}
        />
      )}
      <button
        ref={closeButton}
        className="full-view-close"
        aria-label="Close picture"
        onPointerDown={(e) => e.stopPropagation()}
        onClick={onClose}
      >
        ×
      </button>
    </div>,
    document.body,
  );
}
