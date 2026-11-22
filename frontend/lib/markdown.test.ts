// Run: node --experimental-strip-types --test lib/*.test.ts   (npm run test:lib)
//
// What a note's Markdown may become: the plugin list the card and the note view share. It renders a string
// with react-markdown exactly as the app does (MARKDOWN_OPTIONS: remark-gfm and the rehype plugins) and reads the HTML back.
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import Markdown from 'react-markdown';
import { test } from 'node:test';

import { MARKDOWN_OPTIONS } from './markdown.ts';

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
