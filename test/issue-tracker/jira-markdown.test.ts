import { test } from 'node:test';
import assert from 'node:assert/strict';
import { jiraCommentBody, jiraCommentLimit, jiraCommentText } from '../../src/issue-tracker/jira-markdown.js';

// The ADF a Card comment carries: the agent's Markdown converted into the Jira document format, and the text a later read of that
// comment shows. Both are pure functions of the comment: no Jira site is reached, so what the Card stores is decided here.
const doc = (...content: unknown[]) => ({ type: 'doc', version: 1, content });
const p = (...content: unknown[]) => (content.length ? { type: 'paragraph', content } : { type: 'paragraph' });
const text = (value: string, marks?: unknown[]) => ({ type: 'text', text: value, ...(marks ? { marks } : {}) });
const strong = { type: 'strong' };
const em = { type: 'em' };
const code = { type: 'code' };
const strike = { type: 'strike' };
const link = (href: string) => ({ type: 'link', attrs: { href } });

test('a comment without Markdown keeps the ADF it has always had: one paragraph per line, an empty line as an empty paragraph', () => {
  assert.deepEqual(
    jiraCommentBody({ lines: ['[Software Factory · Impedimento I-1]', 'O Work não começou.', '', '- não é lista'] }),
    doc(p(text('[Software Factory · Impedimento I-1]')), p(text('O Work não começou.')), p(), p(text('- não é lista'))),
  );
  assert.deepEqual(jiraCommentBody({ lines: [] }), doc());
  assert.deepEqual(jiraCommentText({ lines: ['a', '', 'b'] }), 'a\n\nb');
});

test('the first line of a Markdown comment stays literal and the rest is converted', () => {
  assert.deepEqual(
    jiraCommentBody({ lines: ['<!-- software-factory:triage:abc -->', '## Parecer: ready-for-agent', '', '**Outcome:** `ready-for-agent`.'], markdown: true }),
    doc(
      p(text('<!-- software-factory:triage:abc -->')),
      { type: 'heading', attrs: { level: 2 }, content: [text('Parecer: ready-for-agent')] },
      p(text('Outcome:', [strong]), text(' '), text('ready-for-agent', [code]), text('.')),
    ),
  );
});

test('bold, italic, strikethrough, inline code and a hard break become the marks of the paragraph', () => {
  assert.deepEqual(
    jiraCommentBody({ lines: ['m', 'Texto **forte**, *ênfase*, ~~riscado~~, `código`  ', 'depois.'], markdown: true }),
    doc(
      p(text('m')),
      p(
        text('Texto '),
        text('forte', [strong]),
        text(', '),
        text('ênfase', [em]),
        text(', '),
        text('riscado', [strike]),
        text(', '),
        text('código', [code]),
        { type: 'hardBreak' },
        text('depois.'),
      ),
    ),
  );
});

test('a link becomes the link mark only with an http, https or mailto scheme; anything else stays literal text', () => {
  const body = jiraCommentBody({
    lines: [
      'm',
      '[PR](https://github.com/acme/project/pull/7) e [mail](mailto:dev@example.org) e [site](HTTP://example.org) [ruim](javascript:alert(1)) [rel](docs/guia.md)',
    ],
    markdown: true,
  });
  assert.deepEqual(
    body,
    doc(
      p(text('m')),
      p(
        text('PR', [link('https://github.com/acme/project/pull/7')]),
        text(' e '),
        text('mail', [link('mailto:dev@example.org')]),
        text(' e '),
        text('site', [link('HTTP://example.org')]),
        text(' '),
        text('[ruim](javascript:alert(1))'),
        text(' '),
        text('[rel](docs/guia.md)'),
      ),
    ),
  );
  assert.deepEqual(jiraCommentText({ lines: ['m', '[PR](https://github.com/acme/project/pull/7)', '', 'fim'], markdown: true }), 'm\nPR\nfim');
});

test('bullet and numbered lists become lists, nested ones included, and a number that does not start at one keeps its start', () => {
  const item = (...content: unknown[]) => ({ type: 'listItem', content });
  assert.deepEqual(
    jiraCommentBody({ lines: ['m', '- um', '  - dentro', '- dois'], markdown: true }),
    doc(p(text('m')), {
      type: 'bulletList',
      content: [item(p(text('um')), { type: 'bulletList', content: [item(p(text('dentro')))] }), item(p(text('dois')))],
    }),
  );
  assert.deepEqual(
    jiraCommentBody({ lines: ['m', '3. três', '4. quatro'], markdown: true }),
    doc(p(text('m')), { type: 'orderedList', attrs: { order: 3 }, content: [item(p(text('três'))), item(p(text('quatro')))] }),
  );
  assert.deepEqual(jiraCommentBody({ lines: ['m', '1. um'], markdown: true }), doc(p(text('m')), { type: 'orderedList', content: [item(p(text('um')))] }));
});

test('a task item shows the state of its box at the start of its text', () => {
  const item = (...content: unknown[]) => ({ type: 'listItem', content });
  assert.deepEqual(
    jiraCommentBody({ lines: ['m', '- [ ] aberto', '- [x] feito'], markdown: true }),
    doc(p(text('m')), { type: 'bulletList', content: [item(p(text('[ ] '), text('aberto'))), item(p(text('[x] '), text('feito')))] }),
  );
});

test('code blocks keep their language and their lines, a fence left open included; a quote is a quote and a rule a rule', () => {
  assert.deepEqual(
    jiraCommentBody({ lines: ['m', '```ts', 'const x = 1;', '```'], markdown: true }),
    doc(p(text('m')), { type: 'codeBlock', attrs: { language: 'ts' }, content: [text('const x = 1;')] }),
  );
  assert.deepEqual(
    jiraCommentBody({ lines: ['m', '```', 'sem fechamento', 'mais'], markdown: true }),
    doc(p(text('m')), { type: 'codeBlock', content: [text('sem fechamento\nmais')] }),
  );
  assert.deepEqual(
    jiraCommentBody({ lines: ['m', '> citado', '', '---'], markdown: true }),
    doc(p(text('m')), { type: 'blockquote', content: [p(text('citado'))] }, { type: 'rule' }),
  );
});

test('a table keeps its rows, the first one as a header, and every cell holds a paragraph', () => {
  const cell = (type: string, value: string) => ({ type, content: [{ type: 'paragraph', content: [text(value)] }] });
  assert.deepEqual(
    jiraCommentBody({ lines: ['m', '| a | b |', '| --- | --- |', '| 1 | 2 |'], markdown: true }),
    doc(p(text('m')), {
      type: 'table',
      content: [
        { type: 'tableRow', content: [cell('tableHeader', 'a'), cell('tableHeader', 'b')] },
        { type: 'tableRow', content: [cell('tableCell', '1'), cell('tableCell', '2')] },
      ],
    }),
  );
});

test('a heading keeps its level at the top of the document and becomes a bold paragraph where the Card admits no heading', () => {
  assert.deepEqual(
    jiraCommentBody({ lines: ['m', '### Observado', '', '> ## dentro da citação', '', '- # dentro do item'], markdown: true }),
    doc(
      p(text('m')),
      { type: 'heading', attrs: { level: 3 }, content: [text('Observado')] },
      { type: 'blockquote', content: [p(text('dentro da citação', [strong]))] },
      { type: 'bulletList', content: [{ type: 'listItem', content: [p(text('dentro do item', [strong]))] }] },
    ),
  );
});

test('raw HTML keeps its characters as text, never as markup, and a link definition keeps its line', () => {
  assert.deepEqual(
    jiraCommentBody({ lines: ['m', '<div>cru</div>', '', 'texto <b>negrito</b>', '', '[id]: https://example.org'], markdown: true }),
    doc(p(text('m')), p(text('<div>cru</div>')), p(text('texto '), text('<b>'), text('negrito'), text('</b>')), p(text('[id]: https://example.org'))),
  );
});

test('an image becomes a link named by its alternative text, or by its URL when it has none; an unsafe scheme stays literal', () => {
  assert.deepEqual(
    jiraCommentBody({ lines: ['m', '![Diagrama](https://example.org/d.png) e ![](https://example.org/e.png)'], markdown: true }),
    doc(
      p(text('m')),
      p(text('Diagrama', [link('https://example.org/d.png')]), text(' e '), text('https://example.org/e.png', [link('https://example.org/e.png')])),
    ),
  );
  assert.deepEqual(jiraCommentBody({ lines: ['m', '![x](javascript:alert(1))'], markdown: true }), doc(p(text('m')), p(text('![x](javascript:alert(1))'))));
});

test('a list nested deeper than four levels sends the whole comment as plain text, one paragraph per line as before', () => {
  const deep = '- a\n  - b\n    - c\n      - d\n        - e';
  const lines = ['m', deep];
  assert.deepEqual(jiraCommentBody({ lines, markdown: true }), jiraCommentBody({ lines }));
  // Four levels still convert.
  assert.notDeepEqual(
    jiraCommentBody({ lines: ['m', '- a\n  - b\n    - c\n      - d'], markdown: true }),
    jiraCommentBody({ lines: ['m', '- a\n  - b\n    - c\n      - d'] }),
  );
});

test('a converted document above the characters of a Jira comment sends the comment as plain text, and a plain text above them is still sent', () => {
  const line = (index: number) => `- **linha** \`${index}\` [link](https://example.org/${index})`;
  const big = ['m', ...Array.from({ length: 400 }, (_, index) => line(index))];
  assert.deepEqual(jiraCommentBody({ lines: big, markdown: true }), jiraCommentBody({ lines: big }));
  // The same text short enough still converts: the fallback is the bound, never the flag.
  const small = ['m', ...Array.from({ length: 40 }, (_, index) => line(index))];
  assert.notDeepEqual(jiraCommentBody({ lines: small, markdown: true }), jiraCommentBody({ lines: small }));
  // A text whose plain body already passes the bound keeps the behaviour it has always had.
  const huge = ['m', ...Array.from({ length: 2000 }, (_, index) => `- linha ${index}`)];
  assert.deepEqual(jiraCommentBody({ lines: huge, markdown: true }), jiraCommentBody({ lines: huge }));
  assert.ok(JSON.stringify(jiraCommentBody({ lines: huge })).length > jiraCommentLimit);
});

test('the projection puts every nested block on a line of its own, so a converted comment reads as it was written', () => {
  assert.deepEqual(
    jiraCommentText({ lines: ['m', '- a', '  - b', '', '> q', '', '| h |', '| --- |', '| c |', '', '```ts', 'const x = 1;', '```'], markdown: true }),
    'm\na\nb\nq\nh\nc\nconst x = 1;',
  );
});

test('the projection of a document of top-level paragraphs is the text published before the conversion, and it is never silent about a bound', () => {
  const lines = ['[Software Factory · Aviso R-2]', 'Primeira linha.', '', 'Terceira `linha` com [texto](https://example.org).'];
  assert.deepEqual(jiraCommentText({ lines }), lines.join('\n'));
  assert.deepEqual(jiraCommentText({ lines: ['m', 'linha longa  ', 'com quebra'], markdown: true }), 'm\nlinha longa\ncom quebra');
  assert.deepEqual(jiraCommentText({ lines: [] }), '');
  assert.deepEqual(jiraCommentLimit, 32767);
});
