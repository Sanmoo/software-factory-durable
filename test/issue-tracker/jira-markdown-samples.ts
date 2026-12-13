// The Markdown samples of the converter's tests, each with the ADF the Card must receive. The converter's test file asserts them one by
// one, and the validity test walks every one of them against the nodes and marks the Jira document format admits: one sample, one place.
import type { AdfDocument, AdfNode } from '../../src/issue-tracker/jira-markdown.js';

export type MarkdownSample = { name: string; lines: readonly string[]; expected: AdfDocument };

export const doc = (...content: AdfNode[]): AdfDocument => ({ type: 'doc', version: 1, content });
export const p = (...content: AdfNode[]): AdfNode => (content.length ? { type: 'paragraph', content } : { type: 'paragraph' });
export const text = (value: string, marks?: AdfNode['marks']): AdfNode => ({ type: 'text', text: value, ...(marks ? { marks } : {}) });
export const strong = [{ type: 'strong' }];
export const em = [{ type: 'em' }];
export const code = [{ type: 'code' }];
export const strike = [{ type: 'strike' }];
export const link = (href: string) => [{ type: 'link', attrs: { href } }];
export const item = (...content: AdfNode[]): AdfNode => ({ type: 'listItem', content });
export const heading = (level: number, ...content: AdfNode[]): AdfNode => ({ type: 'heading', attrs: { level }, content });

/** An inline markdown sample: the first line is the literal header and the rest is what the conversion reads. */
const inline = (name: string, markdown: string, ...expected: AdfNode[]): MarkdownSample => ({
  name,
  lines: ['m', markdown],
  expected: doc(p(text('m')), ...expected),
});
/** A block markdown sample, several lines long. */
const block = (name: string, lines: readonly string[], ...expected: AdfNode[]): MarkdownSample => ({
  name,
  lines: ['m', ...lines],
  expected: doc(p(text('m')), ...expected),
});

export const textSamples: readonly MarkdownSample[] = [
  block('a heading keeps its level', ['### Observado'], heading(3, text('Observado'))),
  block(
    'bold, italic, strikethrough, inline code and a hard break',
    ['Texto **forte**, *ênfase*, ~~riscado~~, `código`  ', 'depois.'],
    p(
      text('Texto '),
      text('forte', strong),
      text(', '),
      text('ênfase', em),
      text(', '),
      text('riscado', strike),
      text(', '),
      text('código', code),
      { type: 'hardBreak' },
      text('depois.'),
    ),
  ),
  // The code mark combines with the link mark only: the emphasis written around an inline code never reaches it.
  inline(
    'an inline code inside bold, italic and strikethrough',
    '**`needs-info`** e *`x`* e ~~`y`~~',
    p(text('needs-info', code), text(' e '), text('x', code), text(' e '), text('y', code)),
  ),
  inline(
    'an inline code inside a link',
    '[`src/jira.ts`](https://example.org/x)',
    p(text('src/jira.ts', [...link('https://example.org/x'), { type: 'code' }])),
  ),
  inline(
    'links with an admitted scheme, and links that stay literal',
    '[PR](https://github.com/acme/project/pull/7) e [mail](mailto:dev@example.org) e [site](HTTP://example.org) [ruim](javascript:alert(1)) [rel](docs/guia.md)',
    p(
      text('PR', link('https://github.com/acme/project/pull/7')),
      text(' e '),
      text('mail', link('mailto:dev@example.org')),
      text(' e '),
      text('site', link('HTTP://example.org')),
      text(' '),
      text('[ruim](javascript:alert(1))'),
      text(' '),
      text('[rel](docs/guia.md)'),
    ),
  ),
  inline(
    'an image becomes a link named by its alternative text or by its URL',
    '![Diagrama](https://example.org/d.png) e ![](https://example.org/e.png)',
    p(text('Diagrama', link('https://example.org/d.png')), text(' e '), text('https://example.org/e.png', link('https://example.org/e.png'))),
  ),
  inline('an image with an unsafe scheme stays literal', '![x](javascript:alert(1))', p(text('![x](javascript:alert(1))'))),
  block(
    'raw HTML and a link definition keep their characters',
    ['<div>cru</div>', '', 'texto <b>negrito</b>', '', '[id]: https://example.org'],
    p(text('<div>cru</div>')),
    p(text('texto '), text('<b>'), text('negrito'), text('</b>')),
    p(text('[id]: https://example.org')),
  ),
];

export const listSamples: readonly MarkdownSample[] = [
  block('a bullet list, nested ones included', ['- um', '  - dentro', '- dois'], {
    type: 'bulletList',
    content: [item(p(text('um')), { type: 'bulletList', content: [item(p(text('dentro')))] }), item(p(text('dois')))],
  }),
  block('a numbered list that does not start at one', ['3. três', '4. quatro'], {
    type: 'orderedList',
    attrs: { order: 3 },
    content: [item(p(text('três'))), item(p(text('quatro')))],
  }),
  block('a numbered list that starts at one', ['1. um'], { type: 'orderedList', content: [item(p(text('um')))] }),
  block('a task list shows the state of each box', ['- [ ] aberto', '- [x] feito'], {
    type: 'bulletList',
    content: [item(p(text('[ ] '), text('aberto'))), item(p(text('[x] '), text('feito')))],
  }),
  block('an item without content keeps an empty paragraph', ['-'], { type: 'bulletList', content: [item(p())] }),
  block('a quote inside an item keeps its text as paragraphs', ['- item', '  > citação dentro do item'], {
    type: 'bulletList',
    content: [item(p(text('item')), p(text('citação dentro do item')))],
  }),
  block('a table inside an item keeps one line per row', ['- item', '  | a | b |', '  | --- | --- |', '  | 1 | 2 |'], {
    type: 'bulletList',
    content: [item(p(text('item')), p(text('a'), text(' | '), text('b')), p(text('1'), text(' | '), text('2')))],
  }),
  block('a rule inside an item stays a paragraph with its line', ['- item', '', '  ***'], {
    type: 'bulletList',
    content: [item(p(text('item')), p(text('***')))],
  }),
  block('a heading inside an item keeps its text in bold', ['- # dentro do item'], { type: 'bulletList', content: [item(p(text('dentro do item', strong)))] }),
];

export const quoteSamples: readonly MarkdownSample[] = [
  block('a quote is a quote', ['> citado'], { type: 'blockquote', content: [p(text('citado'))] }),
  block('a rule is a rule', ['---'], { type: 'rule' }),
  block('a table keeps its rows, the first one as a header', ['| a | b |', '| --- | --- |', '| 1 | 2 |'], {
    type: 'table',
    content: [
      {
        type: 'tableRow',
        content: [
          { type: 'tableHeader', content: [p(text('a'))] },
          { type: 'tableHeader', content: [p(text('b'))] },
        ],
      },
      {
        type: 'tableRow',
        content: [
          { type: 'tableCell', content: [p(text('1'))] },
          { type: 'tableCell', content: [p(text('2'))] },
        ],
      },
    ],
  }),
  block('a heading inside a quote keeps its text in bold', ['> ## dentro da citação'], { type: 'blockquote', content: [p(text('dentro da citação', strong))] }),
  block('a rule inside a quote stays a paragraph with its line', ['> antes', '>', '> ---'], {
    type: 'blockquote',
    content: [p(text('antes')), p(text('---'))],
  }),
  block('a quote inside a quote keeps its text as paragraphs', ['> fora', '>', '> > dentro'], {
    type: 'blockquote',
    content: [p(text('fora')), p(text('dentro'))],
  }),
  block('a table inside a quote keeps one line per row', ['> citação', '>', '> | a |', '> | --- |', '> | 1 |'], {
    type: 'blockquote',
    content: [p(text('citação')), p(text('a')), p(text('1'))],
  }),
  block('an empty quote keeps an empty paragraph', ['>'], { type: 'blockquote', content: [{ type: 'paragraph' }] }),
];

export const codeSamples: readonly MarkdownSample[] = [
  block('a code block keeps its language and its lines', ['```ts', 'const x = 1;', '```'], {
    type: 'codeBlock',
    attrs: { language: 'ts' },
    content: [text('const x = 1;')],
  }),
  block('a code block without a closing fence goes to the end', ['```', 'sem fechamento', 'mais'], {
    type: 'codeBlock',
    content: [text('sem fechamento\nmais')],
  }),
  block('an empty heading keeps an empty paragraph', ['#'], { type: 'paragraph' }),
];

export const markdownSamples: readonly MarkdownSample[] = [...textSamples, ...listSamples, ...quoteSamples, ...codeSamples];

/** One sample by name: a test asserts it on its own, and the validity test walks them all. */
export function sample(name: string): MarkdownSample {
  const found = markdownSamples.find(item => item.name === name);
  if (!found) throw new Error(`unknown sample: ${name}`);
  return found;
}
