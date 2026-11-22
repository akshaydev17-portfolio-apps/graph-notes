/**
 * What react-markdown does to a note's raw HTML and its fenced code, for the card on the canvas
 * (components/GraphView.tsx) and the note view (components/ImageViewer.tsx NoteMarkdown) alike, so the
 * two cannot drift. Both spread MARKDOWN_OPTIONS (remark-gfm, these rehype plugins, and the id handling below).
 *
 * - rehype-raw turns the HTML in a note into real elements (react-markdown otherwise shows it as text).
 * - rehype-sanitize, with its default (GitHub's) schema, then drops what must never reach the page:
 *   script, iframe, form, style, meta, link and the like, event handlers and unsafe URLs. It keeps
 *   details, summary and `open`, so a note can fold a section away, and the `language-*` class of a
 *   fenced code block.
 * - rehype-highlight, stock (its common set of languages), then colours the code. It comes after the
 *   sanitizer on purpose: the default schema allows only `language-*` classes on code, so before it
 *   the highlighter's `hljs-*` classes would be stripped. The token colours are in globals.css, built
 *   from the shared theme tokens.
 * - remark-math reads Obsidian's math: `$a_b$` inline, `$$ ... $$` (any number of lines) as a block. It is a
 *   remark plugin, so it takes the formula out of the Markdown before the parser can turn its underscores and
 *   asterisks into emphasis or eat its backslashes. It hands on `<code class="language-math">` (a block
 *   inside `<pre>`), a class the sanitizer's default schema already allows on code, so its allow-list is not widened.
 * - A formula over MAX_FORMULA_LENGTH then loses its `language-math` class and stays code, whichever way it came:
 *   `$`, `$$`, a fenced ```math block, or raw `<pre><code class="language-math">` that the sanitizer kept.
 * - rehype-katex then draws each of those with KaTeX. It runs last, after the sanitizer, because KaTeX's own
 *   markup (spans with classes and inline styles, MathML) is not something the sanitizer would let through; what
 *   it draws is made from the formula's text alone, so no HTML from the note reaches it. A formula KaTeX cannot
 *   parse is shown as its source, in the theme's danger colour, with the reason as a tooltip; it never throws.
 *   The CSS and fonts are KaTeX's, imported in app/layout.tsx (only woff2; see next.config.mjs).
 *
 * Like Obsidian, a `$` opens math: two dollar amounts on one line (`$5 and $10`) read as one formula
 * between them. Write `\$5 and \$10` for the money.
 *
 * The sanitizer prefixes every id with `user-content-` (so a note's own ids can never clobber the page's
 * globals), and links to `#id` have to be told: remark-rehype's own prefix is switched off, a footnote's id
 * is then prefixed once, by the sanitizer, and `urlTransform` gives each `#anchor` link the same prefix.
 */
import type { KatexOptions } from 'katex';
import { defaultUrlTransform, type Options } from 'react-markdown';
import rehypeHighlight from 'rehype-highlight';
import rehypeKatex from 'rehype-katex';
import rehypeRaw from 'rehype-raw';
import rehypeSanitize from 'rehype-sanitize';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';

const ID_PREFIX = 'user-content-'; // rehype-sanitize's default clobberPrefix

/**
 * How KaTeX draws a formula. `trust` stays off, so \href, \url, \includegraphics and the \html* commands
 * are errors rather than links, images or attributes. A formula cannot ask for more than `maxSize` em of
 * space (\rule, \kern and the like: it is clamped) or run more than `maxExpand` macro expansions (an error), so a hostile one
 * cannot hang the tab or flood the page (and see MAX_FORMULA_LENGTH). A formula it cannot parse is drawn
 * as its source in `errorColor`, a theme token, so the error reads in the light and the dark themes alike.
 * `strict: 'ignore'` keeps its console warnings (a non-ASCII letter in math, say) out of the console.
 */
export const KATEX_OPTIONS = {
  trust: false,
  maxSize: 10,
  maxExpand: 500,
  strict: 'ignore',
  errorColor: 'var(--danger)',
} satisfies KatexOptions;

/**
 * KaTeX's time and output grow with the formula's length and nothing in its settings bounds that (about 4 s
 * and 17 MB of markup for 120,000 characters), so a formula longer than this is shown as its source, as code,
 * and never handed to KaTeX. Real formulas are a few hundred characters.
 */
export const MAX_FORMULA_LENGTH = 4000;

type HastNode = { type: string; tagName?: string; value?: string; properties?: { className?: unknown }; children?: HastNode[] };

/** The classes rehype-katex draws: `language-math` (all that is left after the sanitizer) and remark-math's two. */
const KATEX_CLASSES = ['language-math', 'math-display', 'math-inline'];

const hasMathClass = (node: HastNode): boolean => {
  const classes = node.properties?.className;
  return Array.isArray(classes) && classes.some((c) => KATEX_CLASSES.includes(c));
};

const dropMathClasses = (node: HastNode): void => {
  const kept = (node.properties!.className as string[]).filter((c) => !KATEX_CLASSES.includes(c));
  if (kept.length > 0) node.properties!.className = kept;
  else delete node.properties!.className;
};

/**
 * Rehype plugin, just before rehype-katex: an element it would draw whose formula is over MAX_FORMULA_LENGTH loses
 * its math classes, so it stays the code it already is. The formula is what rehype-katex reads: the element's text,
 * or the whole `<pre>`'s when it is a code inside one. Every way into KaTeX passes here: `$`, `$$`, a fenced
 * ```math block and raw `<pre><code class="language-math">`. A `<pre>` is one formula, so only its first math code
 * keeps its class (rehype-katex would otherwise draw the `<pre>` again for each, and drop a node after it). One pass,
 * children first, so each subtree's text is counted once.
 */
function showLongFormulaAsCode() {
  const capAndMeasure = (node: HastNode, inPre: boolean): number => {
    if (node.type === 'text') return node.value?.length ?? 0;
    const isPre = node.tagName === 'pre';
    const length = (node.children ?? []).reduce((sum, child) => sum + capAndMeasure(child, isPre), 0);
    if (isPre) {
      const mathCodes = (node.children ?? []).filter((child) => child.tagName === 'code' && hasMathClass(child));
      mathCodes.forEach((code, i) => (i > 0 || length > MAX_FORMULA_LENGTH) && dropMathClasses(code));
    } else if (!(inPre && node.tagName === 'code') && hasMathClass(node) && length > MAX_FORMULA_LENGTH) {
      dropMathClasses(node);
    }
    return length;
  };
  return (tree: HastNode) => void capAndMeasure(tree, false);
}

/** The options both Markdown renderers share: spread them, then add the `components` of that place. */
export const MARKDOWN_OPTIONS = {
  remarkPlugins: [remarkGfm, remarkMath],
  rehypePlugins: [rehypeRaw, rehypeSanitize, rehypeHighlight, showLongFormulaAsCode, [rehypeKatex, KATEX_OPTIONS]],
  remarkRehypeOptions: { clobberPrefix: '' },
  urlTransform: (url) => defaultUrlTransform(url.startsWith('#') ? `#${ID_PREFIX}${url.slice(1)}` : url),
} satisfies Options;
