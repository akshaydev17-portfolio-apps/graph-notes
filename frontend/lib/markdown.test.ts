// Run: node --experimental-strip-types --test lib/*.test.ts   (npm run test:lib)
//
// What a note's Markdown may become: the plugin list the card and the note view share. It renders a string
// with react-markdown exactly as the app does (MARKDOWN_OPTIONS: remark-gfm, remark-math and the rehype plugins) and reads the HTML back.
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import Markdown from 'react-markdown';
import { test } from 'node:test';

import { KATEX_OPTIONS, MARKDOWN_OPTIONS, MAX_FORMULA_LENGTH } from './markdown.ts';

const render = (text: string) => renderToStaticMarkup(createElement(Markdown, { ...MARKDOWN_OPTIONS, children: text }));

test('details, summary and open become real elements', () => {
  const html = render('## Q\n\n<details open><summary>Hint:</summary>\nThink in ASCII and bits.\n</details>');
  assert.match(html, /<details open=""><summary>Hint:<\/summary>/);
  assert.match(html, /Think in ASCII and bits\./);
  assert.match(html, /<\/details>/);
  assert.doesNotMatch(html, /&lt;details/);
});

test('a details split across blank lines around a fenced block nests correctly', () => {
  const html = render('<details><summary>Show</summary>\n\nSome prose\n\n```c\nint x = 1;\n```\n\n</details>');
  assert.match(html, /^<details><summary>Show<\/summary>/);
  assert.match(html, /<pre><code class="hljs language-c">[\s\S]*<\/code><\/pre>\s*<\/details>$/);
});

test('script, iframe, form, style, meta and link never reach the page', () => {
  const probes: Record<string, string> = {
    script: '<script>document.title = "x"</script>',
    iframe: '<iframe src="https://example.com/"></iframe>',
    form: '<form action="https://evil.invalid/"><input name="pw"><button>Sign in</button></form>',
    style: '<style>.note { outline: 4px solid red }</style>',
    meta: '<meta http-equiv="refresh" content="0;url=https://evil.invalid/">',
    link: '<link rel="stylesheet" href="https://evil.invalid/x.css">',
  };
  for (const [tag, probe] of Object.entries(probes)) {
    const html = render(`before\n\n${probe}\n\nafter`);
    assert.doesNotMatch(html, new RegExp(`<${tag}[\\s>/]`, 'i'), `<${tag}> survived: ${html}`);
    assert.match(html, /before/);
    assert.match(html, /after/);
  }
});

test('more of what must not survive: srcdoc, event handlers, script URLs, svg, object, embed', () => {
  const html = render(
    [
      '<iframe srcdoc="<script>alert(1)</script>"></iframe>',
      '<img src="x" onerror="alert(1)">',
      '<a href="javascript:alert(1)">js</a>',
      '<details open ontoggle="alert(1)"><summary onclick="alert(1)">s</summary>t</details>',
      '<svg onload="alert(1)"><circle r="1"/></svg>',
      '<object data="x"></object><embed src="x">',
    ].join('\n\n'),
  );
  assert.doesNotMatch(html, /<(iframe|svg|object|embed|script)/i);
  assert.doesNotMatch(html, /\son[a-z]+=/i);
  assert.doesNotMatch(html, /javascript:/i);
  assert.doesNotMatch(html, /srcdoc/i);
});

test('fenced code with a language is coloured; one without, or with an unknown language, stays plain', () => {
  const tagged = render('```c\n// note\nint main(void) { return 0; }\n```');
  assert.match(tagged, /<code class="hljs language-c">/);
  assert.match(tagged, /<span class="hljs-comment">\/\/ note<\/span>/);
  assert.match(tagged, /<span class="hljs-keyword">return<\/span>/);
  const plain = render('```\nint x;\n```');
  assert.doesNotMatch(plain, /hljs-/);
  const unknown = render('```pseudo\nfor each x do y\n```');
  assert.doesNotMatch(unknown, /hljs-/);
  assert.match(unknown, /for each x do y/);
});

test('highlighting stays inside what the sanitizer allows: no widening of the HTML it lets through', () => {
  // A highlighter class written by hand in a note is not kept: only language-* is allowed on code, and nothing on span.
  const html = render('<span class="hljs-keyword" style="color:red">kw</span> <code class="evil">c</code>');
  assert.doesNotMatch(html, /hljs-keyword/);
  assert.doesNotMatch(html, /style=/);
  assert.doesNotMatch(html, /class="evil"/);
});

test('the Markdown a note already used keeps working', () => {
  const html = render(
    [
      '# Title',
      '',
      '| a | b |',
      '|---|:-:|',
      '| 1 | 2 |',
      '',
      '- [x] done',
      '- [ ] todo',
      '',
      '~~gone~~ [site](https://example.com/) ![pic](attachments/my-graph/p.png)',
      '',
      'Footnote[^1].',
      '',
      '[^1]: The note.',
    ].join('\n'),
  );
  assert.match(html, /<h1>Title<\/h1>/);
  assert.match(html, /<table>/);
  assert.match(html, /<del>gone<\/del>/);
  assert.match(html, /<input type="checkbox" disabled="" checked=""/);
  assert.match(html, /<a href="https:\/\/example\.com\/">site<\/a>/);
  assert.match(html, /<img src="attachments\/my-graph\/p\.png" alt="pic"/);
  // The footnote's link and its target still meet.
  const ref = /href="#([^"]+)"/.exec(html)?.[1];
  assert.ok(ref, html);
  assert.match(html, new RegExp(`id="${ref}"`));
});

test("a note's own ids are prefixed so they cannot clobber the page, and its #links follow", () => {
  const html = render('[jump](#sec)\n\n<h2 id="sec">Section</h2>\n\n<a id="__next_f">x</a>');
  assert.match(html, /<a href="#user-content-sec">jump<\/a>/);
  assert.match(html, /<h2 id="user-content-sec">/);
  assert.match(html, /id="user-content-__next_f"/);
  assert.doesNotMatch(html, /\sid="(?!user-content-)/);
});

// ── math: remark-math, then rehype-katex after the sanitizer ───────────────────────────────────────────────

/** The TeX source of each formula drawn, as KaTeX records it in its MathML annotation. */
const formulas = (html: string) =>
  [...html.matchAll(/<annotation encoding="application\/x-tex">([\s\S]*?)<\/annotation>/g)].map((m) =>
    m[1].replaceAll('&amp;', '&').replaceAll('&lt;', '<').replaceAll('&gt;', '>'),
  );

test('$...$ is drawn inline and $$...$$ as a display block, by KaTeX', () => {
  const inline = render('Energy is $E = mc^2$ here.');
  assert.match(inline, /^<p>Energy is <span class="katex"><span class="katex-mathml">/);
  assert.match(inline, /<span class="katex-html" aria-hidden="true">/);
  assert.match(inline, / here\.<\/p>$/);
  assert.doesNotMatch(inline, /katex-display/);
  assert.deepEqual(formulas(inline), ['E = mc^2']);

  const display = render('$$\n\\int_0^1 x\\,dx\n$$');
  assert.match(display, /^<span class="katex-display"><span class="katex">/);
  assert.doesNotMatch(display, /<pre|<code|\$\$/);
  assert.deepEqual(formulas(display), ['\\int_0^1 x\\,dx']);
});

test('a $$ block may span several lines', () => {
  const html = render('before\n\n$$\n\\begin{aligned}\na &= b \\\\\nc &= d\n\\end{aligned}\n$$\n\nafter');
  assert.match(html, /<span class="katex-display">/);
  assert.match(html, /<mtable/);
  assert.match(html, /^<p>before<\/p>/);
  assert.match(html, /<p>after<\/p>$/);
});

test('underscores, asterisks, double backslashes and \\{ \\} reach KaTeX as written, not as Markdown', () => {
  const src = 'a_b * c_d + \\{x\\} \\\\ \\alpha_i^*';
  const html = render(`$${src}$\n\n$$\n${src}\n$$`);
  assert.deepEqual(formulas(html), [src, src]);
  assert.doesNotMatch(html, /<em>|<strong>/);
});

test('an escaped dollar stays a dollar; unescaped, two amounts on a line read as math between them', () => {
  assert.equal(render('cost \\$5 and \\$10'), '<p>cost $5 and $10</p>');
  assert.equal(render('a lone $ sign'), '<p>a lone $ sign</p>');
  const money = render('I paid $5 and $10 today');
  assert.deepEqual(formulas(money), ['5 and ']);
  assert.match(money, /^<p>I paid <span class="katex">/);
  assert.match(money, /10 today<\/p>$/);
});

test('math works inside a list item, a table cell and a details block', () => {
  const list = render('- item $z_1$\n- two\n\n  $$q^2$$');
  assert.match(list, /<li>\s*<p>item <span class="katex">/);
  assert.deepEqual(formulas(list), ['z_1', 'q^2']);
  const table = render('| a | b |\n|---|---|\n| $x_1$ | $\\{y\\}$ |');
  assert.match(table, /<td><span class="katex">/);
  assert.deepEqual(formulas(table), ['x_1', '\\{y\\}']);
  const details = render('<details open><summary>Hint</summary>\n\n$n!$\n\n$$\\sum_k k$$\n\n</details>');
  assert.match(details, /^<details open=""><summary>Hint<\/summary>\s*<p><span class="katex">/);
  assert.deepEqual(formulas(details), ['n!', '\\sum_k k']);
});

test('a formula KaTeX cannot read is shown as its source, in the danger colour, and never throws', () => {
  const unknown = render('$\\nosuchcommand{x}$');
  assert.match(unknown, /style="color:var\(--danger\)"/);
  assert.match(unknown, /\\nosuchcommand/);
  const broken = render('$\\frac{1$');
  assert.match(broken, /^<p><span class="katex-error" title="ParseError: [^"]*" style="color:var\(--danger\)">\\frac\{1<\/span><\/p>$/);
  assert.doesNotThrow(() => render('$$\n\\begin{aligned} a &= \n$$ and $\\left( x$ and $}{$'));
  // The rest of the note is untouched by a bad formula.
  assert.match(render('# T\n\n$\\frac{1$\n\n**bold**'), /<h1>T<\/h1>[\s\S]*<strong>bold<\/strong>/);
});

test('an empty $$ $$ draws nothing and does not throw', () => {
  assert.doesNotThrow(() => render('$$ $$'));
  assert.deepEqual(formulas(render('$$ $$')), [' ']);
  assert.deepEqual(formulas(render('$$\n$$')), ['']);
});

test('KaTeX output sets no colour of its own: it inherits, so it follows the theme', () => {
  const html = render('$x_1 + \\frac{a}{b}$ and $$\\sqrt{x}$$');
  assert.doesNotMatch(html, /color:/);
  assert.equal(KATEX_OPTIONS.errorColor, 'var(--danger)');
});

test('trust is off: \\href, \\url, \\includegraphics and \\html* draw no link, image or attribute', () => {
  for (const tex of [
    '\\href{https://evil.invalid/}{click}',
    '\\href{javascript:alert(1)}{click}',
    '\\url{https://evil.invalid/}',
    '\\includegraphics{https://evil.invalid/x.png}',
    '\\htmlClass{evil}{x}',
    '\\htmlStyle{color:red}{x}',
    '\\htmlId{evil}{x}',
    '\\htmlData{k=v}{x}',
  ]) {
    // Without the MathML annotation, which holds the formula's own text, `\href{javascript:…}` included.
    const html = render(`$${tex}$ and $$${tex}$$`).replace(/<annotation[\s\S]*?<\/annotation>/g, '');
    assert.doesNotMatch(html, /<a[\s>]|<img|href=|src=|javascript:/i, tex);
    assert.doesNotMatch(html, /class="[^"]*evil|id="evil|data-k|style="color:red/, tex);
  }
});

test('a hostile formula is bounded: runaway macros and huge boxes are cut off', () => {
  const loop = render('$\\def\\a{\\a\\a}\\a$');
  assert.match(loop, /katex-error/);
  assert.match(loop, /Too many expansions/);
  const rule = render('$\\rule{1000em}{1000em}$');
  assert.match(rule, /border-top-width:10em/);
  assert.doesNotMatch(rule, /1000em;|:1000em/);
});

test('a formula over MAX_FORMULA_LENGTH is shown as code, not handed to KaTeX, on every way into it', () => {
  const ways: Record<string, (tex: string) => string> = {
    '$ inline': (tex) => `$${tex}$`,
    '$$ block': (tex) => `$$\n${tex}\n$$`,
    'fenced math': (tex) => '```math\n' + tex + '\n```',
    'raw html': (tex) => `<pre><code class="language-math">${tex}</code></pre>`,
  };
  const long = 'x_{1}+'.repeat(MAX_FORMULA_LENGTH / 6 + 10) + 'y';
  const ordinary = long.slice(0, 600) + 'y';
  for (const [way, write] of Object.entries(ways)) {
    const started = Date.now();
    const html = render(write(long));
    assert.ok(Date.now() - started < 1000, `${way}: a long formula took too long`);
    assert.doesNotMatch(html, /katex|language-math/, way);
    assert.match(html, /<code( class="hljs")?>x_\{1\}\+/, way);
    const drawn = formulas(render(write(ordinary))).map((tex) => tex.trim());
    assert.deepEqual(drawn, [ordinary], `${way}: an ordinary formula is still drawn`);
  }
  // Text beside the code inside the <pre> is part of what KaTeX would read, so it counts too.
  assert.doesNotMatch(render(`<pre><code class="language-math">x</code>${long}</pre>`), /katex/);
});

test('many math codes in one <pre> make one formula, measured and drawn once, and the note after it stays', () => {
  const two = render('before\n\n<pre><code class="language-math">a</code><code class="language-math">b</code></pre>\n\nafter');
  assert.deepEqual(formulas(two), ['ab']);
  assert.match(two, /^<p>before<\/p>/);
  assert.match(two, /<p>after<\/p>$/);
  const many = `<pre>${'<code class="language-math"></code>'.repeat(20000)}x</pre>\n\nafter`;
  const started = Date.now();
  const html = render(many);
  assert.ok(Date.now() - started < 1500, 'many codes in one <pre> took too long');
  assert.deepEqual(formulas(html), ['x']);
  assert.match(html, /<p>after<\/p>$/);
});

test('math does not widen the sanitizer: raw HTML around it is still stripped, details and code still work', () => {
  const html = render(
    '<script>alert(1)</script>\n\n$x^2$ <iframe src="https://example.com/"></iframe>\n\n' +
      '<form action="https://evil.invalid/"><button>go</button></form><style>.katex{display:none}</style>\n\n' +
      '<meta http-equiv="refresh" content="0"><link rel="stylesheet" href="x.css">\n\n' +
      '<details open><summary>s</summary>\n\n```c\nint x;\n```\n\n$$y$$\n\n</details>',
  );
  assert.doesNotMatch(html, /<(script|iframe|form|style|meta|link)[\s>/]/i);
  assert.match(html, /<details open=""><summary>s<\/summary>/);
  assert.match(html, /<code class="hljs language-c">/);
  assert.deepEqual(formulas(html), ['x^2', 'y']);
  // HTML inside a formula is only its text.
  const inFormula = render('$<img src=x onerror=alert(1)>$');
  assert.doesNotMatch(inFormula, /<img/);
  assert.doesNotMatch(inFormula.replace(/<annotation[\s\S]*?<\/annotation>/, ''), /onerror/);
});

test('a note without a $ is untouched by the math plugins', () => {
  assert.equal(render('plain *text* with `code`'), '<p>plain <em>text</em> with <code>code</code></p>');
});
