import { test } from 'node:test';
import assert from 'node:assert/strict';
import { jiraCommentBody, jiraCommentLimit, jiraCommentText } from '../../src/issue-tracker/jira-markdown.js';
import { doc, markdownSamples, p, sample, text } from './jira-markdown-samples.js';

// The ADF a Card comment carries: the agent's Markdown converted into the Jira document format, and the text a later read of that
// comment shows. Both are pure functions of the comment: no Jira site is reached, so what the Card stores is decided here. Every sample
// of this file lives in jira-markdown-samples, which is also what the validity test walks against the format's own rules.
for (const item of markdownSamples)
  test(`the Markdown of the agent becomes the ADF of the Card: ${item.name}`, () => {
    assert.deepEqual(jiraCommentBody({ lines: [...item.lines], markdown: true }), item.expected);
  });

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
    jiraCommentBody({ lines: ['<!-- software-factory:triage:abc -->', '## Parecer: ready-for-agent'], markdown: true }),
    doc(p(text('<!-- software-factory:triage:abc -->')), { type: 'heading', attrs: { level: 2 }, content: [text('Parecer: ready-for-agent')] }),
  );
  assert.deepEqual(
    jiraCommentText({ lines: ['<!-- marcador -->', '**Outcome:** `ready-for-agent`.'], markdown: true }),
    '<!-- marcador -->\nOutcome: ready-for-agent.',
  );
});

test('a list nested deeper than four levels sends the whole comment as plain text, one paragraph per line as before', () => {
  const deep = '- a\n  - b\n    - c\n      - d\n        - e';
  const lines = ['m', deep];
  assert.deepEqual(jiraCommentBody({ lines, markdown: true }), jiraCommentBody({ lines }));
  // Four levels still convert: the fallback is the depth, never the flag.
  const four = ['m', '- a\n  - b\n    - c\n      - d'];
  assert.notDeepEqual(jiraCommentBody({ lines: four, markdown: true }), jiraCommentBody({ lines: four }));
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
  const cases: [string, string][] = [
    ['- a\n  - b\n\n> q', 'm\na\nb\nq'],
    ['| h |\n| --- |\n| c |', 'm\nh\nc'],
    ['```ts\nconst x = 1;\n```', 'm\nconst x = 1;'],
    // A block the Card admits in no such place keeps its text where it is, and the projection shows it there.
    [sample('a table inside an item keeps one line per row').lines.slice(1).join('\n'), 'm\nitem\na | b\n1 | 2'],
    [sample('a quote inside a quote keeps its text as paragraphs').lines.slice(1).join('\n'), 'm\nfora\ndentro'],
    [sample('a rule inside a quote stays a paragraph with its line').lines.slice(1).join('\n'), 'm\nantes\n---'],
    [sample('an item without content keeps an empty paragraph').lines.slice(1).join('\n'), 'm\n'],
  ];
  for (const [markdown, projected] of cases) assert.deepEqual(jiraCommentText({ lines: ['m', markdown], markdown: true }), projected);
});

test('the projection of a document of top-level paragraphs is the text published before the conversion, and the bound is explicit', () => {
  const lines = ['[Software Factory · Aviso R-2]', 'Primeira linha.', '', 'Terceira `linha` com [texto](https://example.org).'];
  assert.deepEqual(jiraCommentText({ lines }), lines.join('\n'));
  assert.deepEqual(jiraCommentText({ lines: ['m', 'linha longa  ', 'com quebra'], markdown: true }), 'm\nlinha longa\ncom quebra');
  assert.deepEqual(jiraCommentText({ lines: [] }), '');
  assert.deepEqual(jiraCommentLimit, 32767);
});
