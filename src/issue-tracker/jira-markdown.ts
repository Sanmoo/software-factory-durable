// The Markdown of an agent's comment as the Jira document format, and the text a later read of that comment shows. The lexer is the
// one of a Markdown library (GFM on); the mapping to ADF and the projection back to text are ours, pure, and never touch a site.
import { marked, type Tokens } from 'marked';
import type { JiraFactoryComment } from './jira-types.js';

/** One ADF node as this module builds it: its text, its block nesting, its attributes and the marks of its text. */
export type AdfNode = {
  type: string;
  text?: string | undefined;
  attrs?: Record<string, unknown> | undefined;
  marks?: AdfMark[] | undefined;
  content?: AdfNode[] | undefined;
};
export type AdfMark = { type: string; attrs?: Record<string, unknown> | undefined };
export type AdfDocument = { type: 'doc'; version: 1; content: AdfNode[] };

/**
 * Characters of a serialized document Jira Cloud holds in one comment: a conversion that would exceed it is sent as plain text, as before
 * the conversion. The publishers of the Control state the characters of the text itself on their own — a different quantity, which they
 * reach through the adapter's contract and never by importing a value of this module: this one is measured on what the Card stores, and
 * is the one to adjust if the Jira check shows another figure.
 */
export const jiraCommentLimit = 32767;
/** Levels of list nesting a converted comment keeps; a deeper list sends the whole comment as plain text. */
const maxListDepth = 4;
/** The only schemes a link or an image may carry; anything else, a relative path included, stays literal text. */
const linkSchemes = new Set(['http:', 'https:', 'mailto:']);

/**
 * What a conversion keeps while it maps: whether a heading and the top-level-only blocks (a quote, a table, a rule) are admitted here,
 * the list depth, and the pathological flag.
 */
type Context = { headings: boolean; topBlocks: boolean; depth: number; state: { tooDeep: boolean } };

/**
 * The ADF a comment to send carries. Without `markdown` it is the plain body of the lines, one paragraph per line (an empty line an
 * empty paragraph). With it, the first line stays a literal paragraph and the rest is converted; a list nested deeper than a comment
 * reads well, or a document above Jira's bound, sends the whole comment as plain text instead.
 */
export function jiraCommentBody(comment: JiraFactoryComment): AdfDocument {
  const plain = plainDocument(comment.lines);
  return comment.markdown && comment.lines.length ? (convertedDocument(comment.lines) ?? plain) : plain;
}

/** The text a re-read of this comment shows, which is what the Control compares the Card's answer with. */
export function jiraCommentText(comment: JiraFactoryComment): string {
  return adfProjection(jiraCommentBody(comment));
}

function plainDocument(lines: readonly string[]): AdfDocument {
  return { type: 'doc', version: 1, content: lines.map(text => (text ? { type: 'paragraph', content: [{ type: 'text', text }] } : { type: 'paragraph' })) };
}

function convertedDocument(lines: readonly string[]): AdfDocument | null {
  const [head = '', ...rest] = lines;
  const state = { tooDeep: false };
  const content = blocks(marked.lexer(rest.join('\n'), { gfm: true }), { headings: true, topBlocks: true, depth: 0, state });
  if (state.tooDeep) return null;
  const literal: AdfNode = head ? { type: 'paragraph', content: [{ type: 'text', text: head }] } : { type: 'paragraph' };
  const document: AdfDocument = { type: 'doc', version: 1, content: [literal, ...content] };
  return JSON.stringify(document).length > jiraCommentLimit ? null : document;
}

function blocks(tokens: readonly Tokens.Generic[], context: Context): AdfNode[] {
  return tokens.flatMap(token => blockNode(token, context));
}

function blockNode(token: Tokens.Generic, context: Context): AdfNode[] {
  return (blockRenderers.get(token.type) ?? literalBlock)({ token, context });
}

function paragraphNode(content: AdfNode[]): AdfNode {
  return content.length ? { type: 'paragraph', content } : { type: 'paragraph' };
}
function literalBlock({ token }: BlockRendering): AdfNode[] {
  return [paragraphNode(textNodes(token.raw ?? token.text ?? '', []))];
}
/**
 * A heading is admitted at the top of the document only, and it needs text to hold: inside a quote or a list item it keeps the text, in
 * bold, and a heading with no text keeps an empty paragraph.
 */
function headingNode(token: Tokens.Heading, context: Context): AdfNode {
  const content = inline(token.tokens, context.headings ? [] : [{ type: 'strong' }]);
  if (!context.headings || !content.length) return paragraphNode(content);
  const level = Math.min(Math.max(token.depth, 1), 6);
  return { type: 'heading', attrs: { level }, content };
}
function codeNode(token: Tokens.Code): AdfNode {
  const language = token.lang?.trim().split(/\s+/)[0] ?? '';
  const content: AdfNode[] = token.text ? [{ type: 'text', text: token.text }] : [];
  return { type: 'codeBlock', ...(language ? { attrs: { language } } : {}), ...(content.length ? { content } : {}) };
}
function listNode(token: Tokens.List, context: Context): AdfNode {
  const depth = context.depth + 1;
  if (depth > maxListDepth) context.state.tooDeep = true;
  const content = token.items.map(item => listItemNode(item, { ...context, depth }));
  const start = typeof token.start === 'number' ? token.start : 1;
  if (!token.ordered) return { type: 'bulletList', content };
  return { type: 'orderedList', ...(start !== 1 ? { attrs: { order: start } } : {}), content };
}
function listItemNode(item: Tokens.ListItem, context: Context): AdfNode {
  const content = blocks(item.tokens, { ...context, headings: false, topBlocks: false });
  const check = item.tokens.find(token => token.type === 'checkbox') as Tokens.Checkbox | undefined;
  const kept = check ? taskItem(content, check.checked) : content;
  // An item holds at least one block: without any text, it keeps its line as an empty paragraph.
  return { type: 'listItem', content: kept.length ? kept : [{ type: 'paragraph' }] };
}
/** A task item shows the state of its box at the start of its text: `[ ]` or `[x]`. */
function taskItem(content: AdfNode[], checked: boolean | undefined): AdfNode[] {
  const [first, ...rest] = content;
  const paragraph = first?.type === 'paragraph';
  const inlineText = paragraph ? (first.content ?? []) : [];
  return [{ type: 'paragraph', content: [{ type: 'text', text: checked ? '[x] ' : '[ ] ' }, ...inlineText] }, ...(paragraph ? rest : content)];
}
function tableRow(cells: readonly Tokens.TableCell[], type: 'tableHeader' | 'tableCell'): AdfNode {
  return { type: 'tableRow', content: cells.map(cell => ({ type, content: [paragraphNode(inline(cell.tokens, []))] })) };
}
/** A row's cells as one line of text, for a place where no table is admitted. */
function rowText(cells: readonly Tokens.TableCell[]): AdfNode[] {
  return cells.flatMap((cell, index) => [...(index ? textNodes(' | ', []) : []), ...inline(cell.tokens, [])]);
}
function tableNode(token: Tokens.Table, context: Context): AdfNode[] {
  if (context.topBlocks) return [{ type: 'table', content: [tableRow(token.header, 'tableHeader'), ...token.rows.map(cells => tableRow(cells, 'tableCell'))] }];
  // No place for a table here: each row keeps its cells' text, in a paragraph of its own.
  return [token.header, ...token.rows].map(cells => paragraphNode(rowText(cells)));
}
function blockquoteNode(token: Tokens.Blockquote, context: Context): AdfNode[] {
  const content = blocks(token.tokens, { ...context, headings: false, topBlocks: false });
  const kept = content.length ? content : [{ type: 'paragraph' }];
  // No place for a quote here (a quote holds no quote): its blocks keep their own text, without the quote.
  return context.topBlocks ? [{ type: 'blockquote', content: kept }] : kept;
}
function ruleNode(token: Tokens.Generic, context: Context): AdfNode[] {
  return context.topBlocks ? [{ type: 'rule' }] : [paragraphNode(textNodes(token.raw ?? '---', []))];
}

type BlockRendering = { token: Tokens.Generic; context: Context };
const blockRenderers = new Map<string, (rendering: BlockRendering) => AdfNode[]>([
  ['space', () => []],
  ['checkbox', () => []],
  ['heading', ({ token, context }) => [headingNode(token as Tokens.Heading, context)]],
  ['paragraph', ({ token }) => [paragraphNode(inline((token as Tokens.Paragraph).tokens, []))]],
  ['text', ({ token }) => [paragraphNode(inline([token], []))]],
  ['code', ({ token }) => [codeNode(token as Tokens.Code)]],
  ['hr', ({ token, context }) => ruleNode(token, context)],
  ['blockquote', ({ token, context }) => blockquoteNode(token as Tokens.Blockquote, context)],
  ['list', ({ token, context }) => [listNode(token as Tokens.List, context)]],
  ['table', ({ token, context }) => tableNode(token as Tokens.Table, context)],
]);

type InlineRendering = { token: Tokens.Generic; marks: readonly AdfMark[] };
const inline = (tokens: readonly Tokens.Generic[] | undefined, marks: readonly AdfMark[]): AdfNode[] =>
  (tokens ?? []).flatMap(token => (inlineRenderers.get(token.type) ?? literalInline)({ token, marks }));

/** The marks one text node may carry: an inline code combines with a link only, so emphasis around it never reaches the code. */
function combinableMarks(marks: readonly AdfMark[]): AdfMark[] {
  return marks.some(mark => mark.type === 'code') ? marks.filter(mark => mark.type === 'code' || mark.type === 'link') : [...marks];
}
function textNodes(value: string | undefined, marks: readonly AdfMark[]): AdfNode[] {
  if (!value) return [];
  const kept = combinableMarks(marks);
  return [{ type: 'text', text: value, ...(kept.length ? { marks: kept } : {}) }];
}
const withMark = (marks: readonly AdfMark[], mark: AdfMark): AdfMark[] => [...marks, mark];
const children = (token: Tokens.Generic): Tokens.Generic[] => (token as Tokens.Generic & { tokens: Tokens.Generic[] }).tokens;
const nested = ({ token, marks }: InlineRendering, mark: AdfMark) => inline(children(token), withMark(marks, mark));
const markedText = ({ token, marks }: InlineRendering, mark: AdfMark) => textNodes(token.text, withMark(marks, mark));
const literalInline = ({ token, marks }: InlineRendering) => textNodes(token.raw ?? token.text ?? '', marks);
/** The text of a text token: its own characters, or the inline tokens it was split into. */
const textInline = ({ token, marks }: InlineRendering) =>
  (token as Tokens.Text).tokens ? inline(children(token), marks) : textNodes((token as Tokens.Text).text, marks);
function linkMark(href: string, title: string | null | undefined): AdfMark {
  return { type: 'link', attrs: { href, ...(title ? { title } : {}) } };
}
function safeHref(href: string | null | undefined): href is string {
  if (!href) return false;
  try {
    return linkSchemes.has(new URL(href).protocol.toLowerCase());
  } catch {
    return false;
  }
}
/** A link with an admitted scheme becomes the link mark; any other link, and a relative path, keeps the text as it was written. */
function linkNode({ token, marks }: InlineRendering): AdfNode[] {
  const link = token as Tokens.Link;
  if (!safeHref(link.href)) return literalInline({ token, marks });
  const linked = withMark(marks, linkMark(link.href, link.title));
  const content = inline(link.tokens, linked);
  return content.length ? content : textNodes(link.text || link.href, linked);
}
/** An image is not embedded: it becomes a link to its URL, named by its alternative text or, without one, by the URL itself. */
function imageNode({ token, marks }: InlineRendering): AdfNode[] {
  const image = token as Tokens.Image;
  if (!safeHref(image.href)) return literalInline({ token, marks });
  return textNodes(image.text || image.href, withMark(marks, linkMark(image.href, image.title)));
}
const inlineRenderers = new Map<string, (rendering: InlineRendering) => AdfNode[]>([
  ['text', textInline],
  ['escape', ({ token, marks }) => textNodes(token.text, marks)],
  ['br', () => [{ type: 'hardBreak' }]],
  ['codespan', rendering => markedText(rendering, { type: 'code' })],
  ['strong', rendering => nested(rendering, { type: 'strong' })],
  ['em', rendering => nested(rendering, { type: 'em' })],
  ['del', rendering => nested(rendering, { type: 'strike' })],
  ['link', linkNode],
  ['image', imageNode],
  // Raw HTML is never interpreted: it keeps its characters, as text.
  ['html', ({ token, marks }) => textNodes(token.text ?? token.raw, marks)],
]);

const inlineNode = (node: AdfNode) => node.type === 'text' || node.type === 'hardBreak';
/**
 * Plain text of an ADF document: every block on a line of its own (a list item, a table row and its cells, a paragraph inside a quote or
 * a cell, a code block with its own lines), inline nodes concatenated, a hard break as a new line. A document of top-level paragraphs
 * reads exactly as one paragraph per line, so the comments published before the conversion are still recognised.
 */
export function adfProjection(document: { content: readonly AdfNode[] }): string {
  const render = (node: AdfNode): string => {
    if (node.type === 'text') return node.text ?? '';
    if (node.type === 'hardBreak') return '\n';
    const nested = node.content ?? [];
    return nested.map(render).join(nested.every(inlineNode) ? '' : '\n');
  };
  return document.content.map(render).join('\n');
}
