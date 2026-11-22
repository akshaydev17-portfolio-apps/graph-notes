/**
 * What react-markdown does to a note's raw HTML and its fenced code, for the card on the canvas
 * (components/GraphView.tsx) and the note view (components/ImageViewer.tsx NoteMarkdown) alike, so the
 * two cannot drift. Each passes this list as `rehypePlugins`, beside remark-gfm.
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
 *
 * The sanitizer prefixes every id with `user-content-` (so a note's own ids can never clobber the page's
 * globals), and links to `#id` have to be told: remark-rehype's own prefix is switched off, a footnote's id
 * is then prefixed once, by the sanitizer, and `urlTransform` gives each `#anchor` link the same prefix.
 */
import { defaultUrlTransform, type Options } from 'react-markdown';
import rehypeHighlight from 'rehype-highlight';
import rehypeRaw from 'rehype-raw';
import rehypeSanitize from 'rehype-sanitize';
import remarkGfm from 'remark-gfm';

export const REHYPE_PLUGINS: NonNullable<Options['rehypePlugins']> = [rehypeRaw, rehypeSanitize, rehypeHighlight];

const ID_PREFIX = 'user-content-'; // rehype-sanitize's default clobberPrefix

/** The options both Markdown renderers share: spread them, then add the `components` of that place. */
export const MARKDOWN_OPTIONS = {
  remarkPlugins: [remarkGfm],
  rehypePlugins: REHYPE_PLUGINS,
  remarkRehypeOptions: { clobberPrefix: '' },
  urlTransform: (url) => defaultUrlTransform(url.startsWith('#') ? `#${ID_PREFIX}${url.slice(1)}` : url),
} satisfies Options;
