'use client';

/**
 * Edits the selected card or edge: its text, clusters and style, written back in
 * Advanced Canvas's own vocabulary so Obsidian draws what this app drew. A value
 * the controls do not offer (say a "diamond" shape) is shown as it is and kept
 * unless that control is changed.
 */
import { useState, type ReactNode } from 'react';

import { cleanTags, joinTags, splitTags, stylePatch, type CanvasDoc, type CanvasEdge, type CanvasNode, type Patch } from '@/lib/canvas';
import { canvasColor } from '@/lib/graph';

import type { Selection } from './GraphView';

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
};

export function Inspector({ doc, selection, onNode, onEdge, onDelete, onClose }: Props) {
  const count = selection.nodes.length + selection.edges.length;
  const node = selection.nodes.length === 1 && count === 1 ? doc.nodes?.find((n) => n.id === selection.nodes[0]) : undefined;
  const edge = selection.edges.length === 1 && count === 1 ? doc.edges?.find((e) => e.id === selection.edges[0]) : undefined;
  const title = node ? NODE_KIND[node.type] ?? 'Card' : edge ? 'Edge' : `${count} selected`;
  return (
    <aside className="panel inspector" aria-label="Edit selection">
      <header className="panel-head">
        <h2>{title}</h2>
        <button className="icon-button" onClick={onClose} aria-label="Close">×</button>
      </header>
      {node && <NodeFields key={node.id} node={node} onChange={(p, k) => onNode(node.id, p, k)} />}
      {edge && <EdgeFields key={edge.id} edge={edge} onChange={(p, k) => onEdge(edge.id, p, k)} />}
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

function NodeFields({ node, onChange }: { node: CanvasNode; onChange: (patch: Patch, key?: string) => void }) {
  const style = (node.styleAttributes ?? {}) as Record<string, unknown>;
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
  return (
    <>
      {node.type === 'text' && (
        <>
          <Field label="Note" hint="Markdown">
            <textarea
              className="input"
              rows={8}
              value={current.body}
              autoFocus={!current.body}
              onChange={(e) => write({ body: e.target.value, tags: current.tags }, `text:${node.id}`)}
            />
          </Field>
          <Field label="Clusters" group>
            <TagInput tags={current.tags} onChange={(tags) => write({ body: current.body, tags })} />
          </Field>
        </>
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
