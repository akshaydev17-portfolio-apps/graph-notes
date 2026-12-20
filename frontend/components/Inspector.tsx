'use client';

/**
 * Edits the selected card or edge: its text, clusters and style, written back in
 * Advanced Canvas's own vocabulary so Obsidian draws what this app drew. A value
 * the controls do not offer (say a "diamond" shape) is shown as it is and kept
 * unless that control is changed.
 *
 * A note's pictures are listed under its text (Images · in this note): Remove from note
 * is an ordinary, undoable text edit that keeps the image in the graph's library;
 * Delete image… is the library's irreversible delete. ＋ Upload… (and a file pasted into
 * the text) adds a picture at the caret; text pasted from another graph has its pictures
 * copied into this graph first (`images.onPasteText`).
 *
 * Under Clusters, a card has its own Workflow tags field (stored as `workflowTags`, never a cluster or
 * a `#tag`), and a read-only line saying which workflows the card, or a selected link, is part of.
 */
import { useRef, useState, type ClipboardEvent, type ReactNode } from 'react';

import { NoteMarkdown } from '@/components/ImageViewer';
import { PickImages, UploadLine, type UploadRow } from '@/components/Panels';
import { roleLabel, WorkflowTagInput, type CardInWorkflow } from '@/components/Workflows';
import { cleanTags, joinTags, splitTags, stylePatch, workflowTagsOf, workflowTagsPatch, type CanvasDoc, type CanvasEdge, type CanvasNode, type Patch } from '@/lib/canvas';
import type { Workflow } from '@/lib/workflows';
import { canvasColor } from '@/lib/graph';
import { API_BASE } from '@/lib/graphData';
import { describeImage, foreignImages, imagesIn, ownImageUrl, withoutPictures, type LibraryImage } from '@/lib/images';

import type { Selection } from './GraphView';

/** The selected note's pictures and what can be done with them (the page owns the library and uploads). */
export type NoteImages = {
  slug: string;
  /** The library by file, or null while it has not loaded. */
  library: Map<string, LibraryImage> | null;
  uploads: UploadRow[];
  onUpload: (files: File[], caret: number | null) => void;
  onChoose: () => void;
  onDelete: (image: LibraryImage) => void;
  /** Why Delete image is not offered right now (unsaved changes), or null. */
  deleteBlocked: string | null;
  onCancel: (id: string) => void;
  onDismiss: (id: string) => void;
  /** Text pasted from another graph, with its pictures copied here and paths rewritten; null pastes nothing. */
  onPasteText: (text: string) => Promise<string | null>;
};

/** Which workflows each card is in and each link is a step of; a name opens that workflow's editor. */
export type InspectorWorkflows = { cards: Map<string, CardInWorkflow[]>; links: Map<string, Workflow[]>; onOpen: (id: string) => void };

type Choice = [value: string, label: string];

const NODE_KIND: Record<CanvasNode['type'], string> = { text: 'Note', group: 'Group', link: 'Link', file: 'File' };
const PRESETS: Choice[] = [['1', 'Red'], ['2', 'Orange'], ['3', 'Yellow'], ['4', 'Green'], ['5', 'Cyan'], ['6', 'Purple']];
const BORDERS: Choice[] = [['solid', 'Solid'], ['dashed', 'Dashed'], ['dotted', 'Dotted'], ['invisible', 'None']];
const SHAPES: Choice[] = [['rectangle', 'Rectangle'], ['pill', 'Pill'], ['circle', 'Circle'], ['database', 'Database']];
const ALIGNS: Choice[] = [['left', 'Left'], ['center', 'Center'], ['right', 'Right']];
const LINES: Choice[] = [['solid', 'Solid'], ['long-dashed', 'Dashed'], ['short-dashed', 'Short dashes'], ['dotted', 'Dotted']];
const PATHS: Choice[] = [['bezier', 'Curved'], ['direct', 'Straight'], ['square', 'Right angles']];
const ARROWS: Choice[] = [['to', 'Forward →'], ['both', 'Both ↔'], ['from', 'Back ←'], ['none', 'None']];

type Props = {
  doc: CanvasDoc;
  selection: Selection;
  /** `key` groups a run of typing into one undo step. */
  onNode: (id: string, patch: Patch, key?: string) => void;
  onEdge: (id: string, patch: Patch, key?: string) => void;
  onDelete: () => void;
  onClose: () => void;
  images?: NoteImages;
  workflows?: InspectorWorkflows;
};

export function Inspector({ doc, selection, onNode, onEdge, onDelete, onClose, images, workflows }: Props) {
  const count = selection.nodes.length + selection.edges.length;
  const node = selection.nodes.length === 1 && count === 1 ? doc.nodes?.find((n) => n.id === selection.nodes[0]) : undefined;
  const edge = selection.edges.length === 1 && count === 1 ? doc.edges?.find((e) => e.id === selection.edges[0]) : undefined;
  const title = node ? NODE_KIND[node.type] ?? 'Card' : edge ? 'Edge' : `${count} selected`;
  // Expand: the panel opens to a larger, full-height editor (the note's Raw/Preview/Both toggle gains Both then).
  const [expanded, setExpanded] = useState(false);
  return (
    <aside className={`panel inspector${expanded ? ' expanded' : ''}`} aria-label="Edit selection">
      <header className="panel-head">
        <h2>{title}</h2>
        <span className="panel-head-actions">
          <button className="icon-button" onClick={() => setExpanded((on) => !on)} aria-label={expanded ? 'Restore the editor' : 'Expand the editor'} title={expanded ? 'Restore the editor' : 'Expand the editor'}>
            {expanded ? '⤡' : '⤢'}
          </button>
          <button className="icon-button" onClick={onClose} aria-label="Close">×</button>
        </span>
      </header>
      {node && <NodeFields key={node.id} node={node} images={images} workflows={workflows} expanded={expanded} onChange={(p, k) => onNode(node.id, p, k)} />}
      {edge && <EdgeFields key={edge.id} edge={edge} onChange={(p, k) => onEdge(edge.id, p, k)} />}
      {edge && workflows && (workflows.links.get(edge.id) ?? []).length > 0 && (
        <div className="field" role="group" aria-label="Workflows">
          <span className="field-label">Workflows <span className="field-hint">· this link is a step of</span></span>
          <span className="wf-in-list">
            {(workflows.links.get(edge.id) ?? []).map((w) => (
              <button key={w.id} className="wf-in-chip" onClick={() => workflows.onOpen(w.id)}>{w.name || 'Untitled workflow'}</button>
            ))}
          </span>
          <span className="small-print muted">Deleting the link takes it out of {(workflows.links.get(edge.id) ?? []).length === 1 ? 'it' : 'them'}; ⌘Z brings both back.</span>
        </div>
      )}
      {!node && !edge && (
        <p className="muted">
          {selection.nodes.length} card{selection.nodes.length === 1 ? '' : 's'} and {selection.edges.length} edge
          {selection.edges.length === 1 ? '' : 's'}. Drag to move them together.
        </p>
      )}
      <button className="danger-button" onClick={onDelete}>
        Delete{count > 1 ? ` ${count} items` : ''}
      </button>
    </aside>
  );
}

function NodeFields({ node, images, workflows, expanded, onChange }: { node: CanvasNode; images?: NoteImages; workflows?: InspectorWorkflows; expanded: boolean; onChange: (patch: Patch, key?: string) => void }) {
  const style = (node.styleAttributes ?? {}) as Record<string, unknown>;
  // The note text: Raw (the textarea), Preview (its compiled Markdown), or Both (side by side, once expanded).
  const [view, setView] = useState<'raw' | 'preview' | 'both'>('raw');
  const mode = view === 'both' && !expanded ? 'raw' : view;
  const setStyle = (key: string, value: string, fallback: string) => onChange(stylePatch(node, { [key]: value === fallback ? undefined : value }));
  const text = typeof node.text === 'string' ? node.text : '';
  // The note and its clusters as typed. They are written back as one text with the
  // clusters' tag line last; split again only when the text changes from outside
  // (undo, another card), so typing a trailing newline or a #word is never undone.
  const [parts, setParts] = useState(() => ({ text, ...splitTags(text) }));
  if (parts.text !== text) setParts({ text, ...splitTags(text) }); // changed elsewhere: once per change
  const current = parts.text === text ? parts : { text, ...splitTags(text) };
  const write = (next: { body: string; tags: string[] }, key?: string) => {
    const tags = cleanTags(next.tags);
    const written = joinTags(next.body, tags);
    setParts({ text: written, body: next.body, tags });
    onChange({ text: written }, key);
  };
  const textarea = useRef<HTMLTextAreaElement>(null);
  const latest = useRef(current);
  latest.current = current;
  // Where the caret was last in the text, if it has been there: ＋ Upload… adds the picture there.
  const lastCaret = useRef<number | null>(null);
  const caret = () => lastCaret.current;
  const onPaste = async (e: ClipboardEvent<HTMLTextAreaElement>) => {
    if (!images) return;
    const files = [...e.clipboardData.files].filter((f) => f.type.startsWith('image/') || !f.type);
    if (files.length) {
      e.preventDefault();
      images.onUpload(files, e.currentTarget.selectionStart);
      return;
    }
    const text = e.clipboardData.getData('text/plain');
    if (!text || Object.keys(foreignImages(text, images.slug)).length === 0) return;
    e.preventDefault();
    const [start, end] = [e.currentTarget.selectionStart, e.currentTarget.selectionEnd];
    const pasted = await images.onPasteText(text);
    if (pasted === null) return;
    const body = latest.current.body;
    write({ body: body.slice(0, start) + pasted + body.slice(Math.min(end, body.length)), tags: latest.current.tags });
  };
  return (
    <>
      {node.type === 'text' && (
        <>
          <div className="field">
            <div className="field-head">
              <span className="field-label">Note <span className="field-hint"> · Markdown</span></span>
              <span className="seg" role="group" aria-label="Note view">
                <button type="button" aria-pressed={mode === 'raw'} onClick={() => setView('raw')}>Raw</button>
                <button type="button" aria-pressed={mode === 'preview'} onClick={() => setView('preview')}>Preview</button>
                {expanded && <button type="button" aria-pressed={mode === 'both'} onClick={() => setView('both')}>Both</button>}
              </span>
            </div>
            <div className={`note-editor${mode === 'both' ? ' both' : ''}`}>
              {mode !== 'preview' && (
                <textarea
                  ref={textarea}
                  className="input"
                  rows={8}
                  value={current.body}
                  autoFocus={!current.body}
                  onPaste={onPaste}
                  onSelect={(e) => (lastCaret.current = e.currentTarget.selectionStart)}
                  onChange={(e) => write({ body: e.target.value, tags: current.tags }, `text:${node.id}`)}
                />
              )}
              {mode !== 'raw' && <div className="note-preview"><NoteMarkdown text={current.body} /></div>}
            </div>
          </div>
          {images && (
            <NoteImagesField
              body={current.body}
              images={images}
              onRemove={(slug, file) => write({ body: withoutPictures(latest.current.body, slug, file), tags: latest.current.tags })}
              caret={caret}
            />
          )}
          <Field label="Clusters" group>
            <TagInput tags={current.tags} onChange={(tags) => write({ body: current.body, tags })} />
          </Field>
        </>
      )}
      {node.type !== 'group' && (
        <Field label="Workflow tags" hint="your own labels; not clusters" group>
          <WorkflowTagInput tags={workflowTagsOf(node)} onChange={(tags) => onChange(workflowTagsPatch(tags))} />
        </Field>
      )}
      {node.type !== 'group' && workflows && (workflows.cards.get(node.id) ?? []).length > 0 && (
        <div className="field" role="group" aria-label="Workflows">
          <span className="field-label">Workflows <span className="field-hint">· this card is in</span></span>
          <span className="wf-in-list">
            {(workflows.cards.get(node.id) ?? []).map((entry) => (
              <button key={entry.workflow.id} className="wf-in-chip" onClick={() => workflows.onOpen(entry.workflow.id)}>{roleLabel(entry)}</button>
            ))}
          </span>
        </div>
      )}
      {node.type === 'group' && (
        <>
          <Field label="Label" hint="also a cluster of the cards inside">
            <input className="input" value={String(node.label ?? '')} onChange={(e) => onChange({ label: e.target.value || undefined }, `label:${node.id}`)} />
          </Field>
          <label className="check">
            <input type="checkbox" checked={node.collapsed === true} onChange={(e) => onChange({ collapsed: e.target.checked || undefined })} />
            Starts collapsed
          </label>
        </>
      )}
      {node.type === 'link' && (
        <Field label="Link">
          <input
            className="input"
            type="url"
            value={String(node.url ?? '')}
            autoFocus={node.url === 'https://'}
            onChange={(e) => onChange({ url: e.target.value }, `url:${node.id}`)}
          />
        </Field>
      )}
      {node.type === 'file' && (
        <Field label="File" hint="a path in the Obsidian vault">
          <input className="input" value={String(node.file ?? '')} onChange={(e) => onChange({ file: e.target.value }, `file:${node.id}`)} />
        </Field>
      )}
      <Field label="Colour" group>
        <ColorPicker value={typeof node.color === 'string' ? node.color : null} onChange={(color) => onChange({ color: color ?? undefined })} />
      </Field>
      {node.type !== 'group' && (
        <>
          <Field label="Border">
            <Options choices={BORDERS} value={str(style.border, 'solid')} onChange={(v) => setStyle('border', v, 'solid')} />
          </Field>
          <Field label="Shape">
            <Options choices={SHAPES} value={str(style.shape, 'rectangle')} onChange={(v) => setStyle('shape', v, 'rectangle')} />
          </Field>
          <Field label="Text">
            <Options choices={ALIGNS} value={str(style.textAlign, 'left')} onChange={(v) => setStyle('textAlign', v, 'left')} />
          </Field>
        </>
      )}
    </>
  );
}

function EdgeFields({ edge, onChange }: { edge: CanvasEdge; onChange: (patch: Patch, key?: string) => void }) {
  const style = (edge.styleAttributes ?? {}) as Record<string, unknown>;
  const setStyle = (key: string, value: string, fallback: string) => onChange(stylePatch(edge, { [key]: value === fallback ? undefined : value }));
  const toArrow = edge.toEnd !== 'none';
  const fromArrow = edge.fromEnd === 'arrow';
  const arrows = toArrow && fromArrow ? 'both' : toArrow ? 'to' : fromArrow ? 'from' : 'none';
  const setArrows = (v: string) =>
    onChange({
      toEnd: v === 'to' || v === 'both' ? undefined : 'none',
      fromEnd: v === 'from' || v === 'both' ? 'arrow' : undefined,
    });
  return (
    <>
      <Field label="Label">
        <input className="input" value={String(edge.label ?? '')} onChange={(e) => onChange({ label: e.target.value || undefined }, `label:${edge.id}`)} />
      </Field>
      <Field label="Colour" group>
        <ColorPicker value={typeof edge.color === 'string' ? edge.color : null} onChange={(color) => onChange({ color: color ?? undefined })} />
      </Field>
      <Field label="Line">
        <Options choices={LINES} value={str(style.path, 'solid')} onChange={(v) => setStyle('path', v, 'solid')} />
      </Field>
      <Field label="Arrows">
        <Options choices={ARROWS} value={arrows} onChange={setArrows} />
      </Field>
      <Field label="Path">
        <Options choices={PATHS} value={str(style.pathfindingMethod, 'bezier')} onChange={(v) => setStyle('pathfindingMethod', v, 'bezier')} />
      </Field>
    </>
  );
}

const str = (value: unknown, fallback: string) => (typeof value === 'string' ? value : fallback);

/** Images · in this note: one row per picture the note shows, then its uploads, then the ways to add one. */
function NoteImagesField({ body, images, onRemove, caret }: { body: string; images: NoteImages; onRemove: (slug: string, file: string) => void; caret: () => number | null }) {
  const shown = imagesIn(body);
  return (
    <div className="field" role="group" aria-label="Images in this note">
      <span className="field-label">Images · in this note</span>
      {(shown.length > 0 || images.uploads.length > 0) && (
        <ul className="image-list note-images">
          {shown.map(({ slug, file, alt }) => {
            const entry = slug === images.slug ? images.library?.get(file) : undefined;
            const gone = slug !== images.slug ? 'Not in this graph’s images' : images.library && !entry ? 'Deleted from this graph’s images' : null;
            return (
              <li key={`${slug}/${file}`} className={`image-row${gone ? ' gone' : ''}`}>
                {!gone && <img className="image-thumb" src={ownImageUrl(images.slug, file, API_BASE)} alt="" loading="lazy" />}
                <span className="image-what">
                  <strong className="image-name">{entry?.name ?? (alt || file)}</strong>
                  <span className="small-print muted">{gone ?? (entry ? describeImage(entry) : ' ')}</span>
                  <span className="image-actions">
                    <button className="link" onClick={() => onRemove(slug, file)}>{gone ? 'Remove line' : 'Remove from note'}</button>
                    {entry && (
                      <button className="link danger-link" disabled={images.deleteBlocked !== null} title={images.deleteBlocked ?? undefined} onClick={() => images.onDelete(entry)}>
                        Delete image…
                      </button>
                    )}
                  </span>
                  {!gone && <span className="small-print muted">Removing keeps it in this graph&rsquo;s images</span>}
                </span>
              </li>
            );
          })}
          {images.uploads.map((row) => (
            <UploadLine
              key={row.id}
              row={row}
              onCancel={() => images.onCancel(row.id)}
              onDismiss={() => images.onDismiss(row.id)}
              onRetry={() => {
                images.onDismiss(row.id);
                document.querySelector<HTMLButtonElement>('.note-images-add .upload-pick')?.click();
              }}
            />
          ))}
        </ul>
      )}
      <div className="note-images-add">
        <PickImages label="＋ Upload…" className="button upload-pick" onPick={(files) => images.onUpload(files, caret())} />
        <button className="button" onClick={images.onChoose}>Choose from this graph…</button>
      </div>
      <span className="small-print muted">Uploads go into this graph&rsquo;s images · or drop or paste onto the card</span>
    </div>
  );
}

/** A labelled control; `group` for several controls (swatches, chips), which a <label> must not wrap. */
function Field({ label, hint, group, children }: { label: string; hint?: string; group?: boolean; children: ReactNode }) {
  const caption = (
    <span className="field-label">
      {label}
      {hint && <span className="field-hint"> · {hint}</span>}
    </span>
  );
  return group ? (
    <div className="field" role="group" aria-label={label}>
      {caption}
      {children}
    </div>
  ) : (
    <label className="field">
      {caption}
      {children}
    </label>
  );
}

/** A select over `choices`; a stored value outside them is listed as is, so it is never lost by looking. */
function Options({ choices, value, onChange }: { choices: Choice[]; value: string; onChange: (value: string) => void }) {
  const all = choices.some(([v]) => v === value) ? choices : [...choices, [value, value] as Choice];
  return (
    <select className="input" value={value} onChange={(e) => onChange(e.target.value)}>
      {all.map(([v, label]) => (
        <option key={v} value={v}>
          {label}
        </option>
      ))}
    </select>
  );
}

function ColorPicker({ value, onChange }: { value: string | null; onChange: (color: string | null) => void }) {
  const custom = value && !PRESETS.some(([v]) => v === value) ? value : null;
  return (
    <div className="swatches" role="radiogroup" aria-label="Colour">
      <button role="radio" aria-checked={value === null} className="swatch-button none" title="No colour" onClick={() => onChange(null)} />
      {PRESETS.map(([v, label]) => (
        <button
          key={v}
          role="radio"
          aria-checked={value === v}
          className="swatch-button"
          title={label}
          aria-label={label}
          style={{ background: canvasColor(v, '') }}
          onClick={() => onChange(v)}
        />
      ))}
      <label className="swatch-button custom" title="Any colour" aria-checked={custom !== null} role="radio" style={custom ? { background: custom } : undefined}>
        <input type="color" aria-label="Any colour" value={/^#[0-9a-f]{6}$/i.test(custom ?? '') ? custom! : '#3a4bd8'} onChange={(e) => onChange(e.target.value)} />
      </label>
    </div>
  );
}

/** Clusters as chips: Enter or a comma adds one, × removes it. Spaces become '-' when written. */
function TagInput({ tags, onChange }: { tags: string[]; onChange: (tags: string[]) => void }) {
  const [draft, setDraft] = useState('');
  const commit = (text: string) => {
    const names = text.split(',').map((t) => t.trim()).filter(Boolean);
    if (names.length) onChange([...tags, ...names]);
  };
  const add = () => {
    commit(draft);
    setDraft('');
  };
  return (
    <div className="tag-input">
      {tags.map((t) => (
        <span key={t} className="tag">
          #{t}
          <button aria-label={`Remove ${t}`} onClick={() => onChange(tags.filter((x) => x !== t))}>×</button>
        </span>
      ))}
      <input
        className="tag-draft"
        value={draft}
        placeholder={tags.length ? 'Add…' : 'Add a cluster'}
        aria-label="Add a cluster"
        onChange={(e) => {
          const pieces = e.target.value.split(',');
          if (pieces.length > 1) commit(pieces.slice(0, -1).join(','));
          setDraft(pieces[pieces.length - 1]);
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            add();
          } else if (e.key === 'Backspace' && !draft && tags.length) {
            onChange(tags.slice(0, -1));
          }
        }}
        onBlur={add}
      />
    </div>
  );
}
