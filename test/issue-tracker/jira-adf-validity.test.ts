import assert from 'node:assert/strict';
import { test } from 'node:test';
import { jiraCommentBody, type AdfDocument, type AdfNode } from '../../src/issue-tracker/jira-markdown.js';
import { markdownSamples } from './jira-markdown-samples.js';

// The places of the Jira document format, as the Atlassian reference states them (nodes/paragraph, nodes/heading, nodes/blockquote,
// nodes/listItem, nodes/rule, nodes/table, marks/code): each node names the children it admits, whether it admits inline nodes, whether it
// holds text at all and how many children it needs. No adf-schema is available offline, so the rules the conversion can reach are this
// table, and every sample of the converter's tests is walked through it.
type Admission = { children?: readonly string[]; inline?: readonly string[]; min?: number };
const format: Record<string, Admission> = {
  doc: { children: ['paragraph', 'heading', 'blockquote', 'bulletList', 'orderedList', 'codeBlock', 'rule', 'table'], min: 1 },
  paragraph: { inline: ['text', 'hardBreak'] },
  heading: { inline: ['text', 'hardBreak'], min: 1 },
  blockquote: { children: ['paragraph', 'bulletList', 'orderedList', 'codeBlock'], min: 1 },
  listItem: { children: ['paragraph', 'bulletList', 'orderedList', 'codeBlock'], min: 1 },
  bulletList: { children: ['listItem'], min: 1 },
  orderedList: { children: ['listItem'], min: 1 },
  codeBlock: { inline: ['text'] },
  table: { children: ['tableRow'], min: 1 },
  tableRow: { children: ['tableHeader', 'tableCell'], min: 1 },
  tableHeader: { children: ['paragraph'], min: 1 },
  tableCell: { children: ['paragraph'], min: 1 },
  rule: {},
  text: {},
  hardBreak: {},
};
/** The marks a text node may carry, and the only combination among them: an inline code combines with a link, with nothing else. */
const markTypes = new Set(['strong', 'em', 'strike', 'code', 'link']);
const combinable = (marks: readonly { type: string }[]) =>
  !marks.some(mark => mark.type === 'code') || marks.every(mark => mark.type === 'code' || mark.type === 'link');
/** Marks reach the text of a paragraph or a heading only: a code block holds its characters unmarked. */
const markedPlaces = new Set(['paragraph', 'heading']);

/** What the format refuses in this node, given the place it stands in and the path that names it. */
function nodeProblems(node: AdfNode, place: string, path: string): string[] {
  const admission = format[node.type];
  if (!admission) return [`${path}: ${node.type} is not a node of the document format`];
  const admitted = [...(admission.children ?? []), ...(admission.inline ?? [])];
  const parent = format[place];
  const admittedHere = [...(parent?.children ?? []), ...(parent?.inline ?? [])];
  const problems = admittedHere.includes(node.type) ? [] : [`${path}: ${node.type} is not admitted inside ${place}`];
  if (admitted.length && !parent) problems.push(`${path}: ${node.type} stands inside ${place}, which is no node`);
  if (node.type === 'text' && !node.text) problems.push(`${path}: a text node without characters`);
  if ((node.content?.length ?? 0) < (admission.min ?? 0)) problems.push(`${path}: ${node.type} needs at least ${admission.min} child node(s)`);
  if (admission.children && (node.content ?? []).some(child => !admission.children!.includes(child.type)))
    problems.push(`${path}: ${node.type} holds a node it does not admit`);
  if (admission.inline && (node.content ?? []).some(child => !admission.inline!.includes(child.type)))
    problems.push(`${path}: ${node.type} holds a block where only inline nodes stand`);
  return [...problems, ...markProblems(node, place, path)];
}
/** What the format refuses in the marks of this node. */
function markProblems(node: AdfNode, place: string, path: string): string[] {
  const marks = node.marks ?? [];
  if (!marks.length) return [];
  if (node.type !== 'text') return [`${path}: only a text node carries marks`];
  if (!markedPlaces.has(place)) return [`${path}: ${place} holds its text unmarked`];
  const unknown = marks.filter(mark => !markTypes.has(mark.type)).map(mark => `${path}: unknown mark ${mark.type}`);
  return [...unknown, ...(combinable(marks) ? [] : [`${path}: mark code combines with a link only`])];
}

/** Every problem of one document, in a stable order (an empty list: the document is admitted). */
export function problemsOf(document: AdfDocument): string[] {
  const walk = (node: AdfNode, place: string, path: string): string[] => [
    ...nodeProblems(node, place, path),
    ...(node.content ?? []).flatMap((child, index) => walk(child, node.type, `${path}/${child.type}[${index}]`)),
  ];
  return (document.content ?? []).flatMap((node, index) => walk(node, 'doc', `${node.type}[${index}]`));
}

test('every sample of the converter tests is admitted by the Jira document format: no node stands where it does not belong', () => {
  const problems = markdownSamples.flatMap(item =>
    problemsOf(jiraCommentBody({ lines: [...item.lines], markdown: true })).map(problem => `${item.name}: ${problem}`),
  );
  assert.deepEqual(problems, []);
});

test('the table of the format refuses what it must, so the walk above proves something', () => {
  const text = (value: string, marks?: AdfNode['marks']): AdfNode => ({ type: 'text', text: value, ...(marks ? { marks } : {}) });
  const invalid: AdfDocument = {
    type: 'doc',
    version: 1,
    content: [
      // A code mark with an emphasis, a heading with nothing to hold, a rule inside a quote, a table inside an item, an item with no block.
      { type: 'paragraph', content: [text('x', [{ type: 'code' }, { type: 'strong' }])] },
      { type: 'heading', attrs: { level: 2 } },
      { type: 'blockquote', content: [{ type: 'rule' }] },
      { type: 'bulletList', content: [{ type: 'table', content: [{ type: 'tableRow', content: [{ type: 'tableCell', content: [{ type: 'paragraph' }] }] }] }] },
      { type: 'orderedList', content: [{ type: 'listItem', content: [] }] },
      { type: 'codeBlock', content: [text('y', [{ type: 'strong' }])] },
    ],
  };
  const problems = problemsOf(invalid);
  for (const refused of [
    'mark code combines with a link only',
    'heading needs at least 1 child node(s)',
    'rule is not admitted inside blockquote',
    'table is not admitted inside bulletList',
    'listItem needs at least 1 child node(s)',
    'codeBlock holds its text unmarked',
  ])
    assert.ok(
      problems.some(problem => problem.includes(refused)),
      `${refused}: ${JSON.stringify(problems)}`,
    );
});
