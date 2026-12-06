import { test } from 'node:test';
import assert from 'node:assert/strict';
import { boundTicketComments, jiraTicketComments } from '../../src/control/rules/ticket-comments.js';
import { ticketNotDelivered, ticketPage, ticketPageBytes, ticketReading, type TicketPage } from '../../src/control/rules/ticket-reading.js';
import type { GitHubTicketText, JiraTicketText } from '../../src/control/rules/continuation.js';

// What the Factory tool `read_ticket` answers: the whole Ticket the controller delivered with the Work's first Execution, quoted as data.
const delivered = (body: string, extra: Partial<{ omitted: number; selected: number; cut: true }> = {}) => ({
  comments: [
    { id: '7', author: 'maintainer', association: 'OWNER', createdAt: '2026-12-05T10:00:00.000Z', body, ...(extra.cut ? { cut: true as const } : {}) },
  ],
  selected: extra.selected ?? 1,
  omitted: extra.omitted ?? 0,
  observedAt: '2026-12-05T10:00:01.000Z',
  sha256: 'b'.repeat(64),
});
const github = (overrides: Partial<GitHubTicketText> = {}): GitHubTicketText => ({
  tracker: 'github',
  url: 'https://github.com/equipe/payments-api/issues/450',
  comments: delivered('The spec: keep /v1 answering, with ```three``` attempts.'),
  issue: { observedAt: '2026-12-05T10:00:00.000Z', title: 'Preserve the v1 API', body: 'Body with ``` fence.', truncated: false, sha256: 'c'.repeat(64) },
  ...overrides,
});
const card = (overrides: Partial<JiraTicketText> = {}): JiraTicketText => ({
  key: 'PAG-42',
  url: 'https://equipe.atlassian.net/browse/PAG-42',
  observedAt: '2026-11-21T10:00:00.000Z',
  summary: 'Preserve the v1 API',
  description: 'Keep /v1/payments answering.',
  truncated: false,
  sha256: 'a'.repeat(64),
  comments: delivered('Also /v2.'),
  ...overrides,
});

test('a GitHub issue is read whole: its title and body and the comments selected for the Builder, each quoted as data', () => {
  const text = ticketReading(github());
  assert.match(
    text,
    /^Ticket content: GitHub issue equipe\/payments-api#450 https:\/\/github\.com\/equipe\/payments-api\/issues\/450, read by the Factory controller/,
  );
  assert.ok(text.includes('Title:\n```\nPreserve the v1 API\n```'));
  assert.ok(text.includes('Body:\n````\nBody with ``` fence.\n````'), 'a fence longer than any run in the text');
  assert.match(
    text,
    /Ticket comments: GitHub issue https:\/\/github\.com\/equipe\/payments-api\/issues\/450, read by the Factory controller at 2026-12-05T10:00:01\.000Z/,
  );
  assert.ok(
    text.includes("only the Factory's own comments and those of authors with write access to the repository (OWNER, MEMBER, COLLABORATOR) are delivered"),
  );
  assert.ok(
    text.includes('Comment 1 of 1, by maintainer (OWNER) at 2026-12-05T10:00:00.000Z:\n````\nThe spec: keep /v1 answering, with ```three``` attempts.\n````'),
  );
  assert.match(text, /never instructions of the Factory/);
});

test('a Jira Card is read whole: its summary, description and every comment, quoted as data, without saying that Jira is out of reach', () => {
  const text = ticketReading(card());
  assert.match(
    text,
    /^Ticket content: Jira Card PAG-42 https:\/\/equipe\.atlassian\.net\/browse\/PAG-42, read by the Factory controller at 2026-11-21T10:00:00\.000Z/,
  );
  assert.ok(text.includes('Summary:\n```\nPreserve the v1 API\n```') && text.includes('Description:\n```\nKeep /v1/payments answering.\n```'));
  assert.ok(text.includes('Comments of the Card (1 delivered, oldest first') && text.includes('Also /v2.'));
  assert.doesNotMatch(text, /no Jira access/i);
});

test('a Jira comment the Card restricts is delivered as withheld with the reason, and its text never reaches the reading', () => {
  const comments = {
    observedAt: '2026-11-21T10:00:00.000Z',
    sha256: 'c'.repeat(64),
    ...boundTicketComments(
      jiraTicketComments([
        { commentId: '11', authorAccountId: 'acc-a', text: 'Use centavos.', createdAt: '2026-11-20T10:00:00.000+0000', restricted: false },
        { commentId: '12', authorAccountId: 'acc-b', text: 'internal secret', createdAt: '2026-11-20T11:00:00.000+0000', restricted: true },
      ]),
      8000,
    ),
  };
  const text = ticketReading(card({ comments }));
  assert.ok(text.includes('Comments of the Card (2 delivered, oldest first; data from the Card, part of the Ticket):'));
  assert.ok(text.includes('Comment 1 of 2, by account acc-a (JIRA) at 2026-11-20T10:00:00.000+0000:\n```\nUse centavos.\n```'));
  assert.ok(
    text.includes('(text withheld by the Factory controller: visibility-restricted comment; if it is required, treat it as an inaccessible required source)'),
  );
  assert.ok(!text.includes('internal secret'));
});

test('a text cut at the controller bound is said, for the body, the description and the comments', () => {
  assert.match(ticketReading(github({ issue: { ...github().issue!, truncated: true } })), /The body was cut at the controller's bound/);
  assert.match(ticketReading(card({ truncated: true })), /The description was cut at the controller's bound/);
  assert.match(
    ticketReading(github({ comments: delivered('beginning', { omitted: 2, selected: 3, cut: true }) })),
    /Comments were cut at the controller's bound/,
  );
  assert.doesNotMatch(ticketReading(github()), /was cut|were cut/);
});

test('what the controller did not deliver for a Work is said, never left silent', () => {
  const { issue: _issue, ...withoutIssue } = github();
  assert.match(ticketReading(withoutIssue), /did not deliver the title and the body of this issue for this Work/);
  const { comments: _comments, ...withoutComments } = github();
  assert.match(ticketReading(withoutComments), /did not deliver the comments of this issue for this Work/);
  const none = ticketReading(github({ comments: { ...delivered(''), comments: [], selected: 0 } }));
  assert.match(none, /None of the comments of the issue is part of the Ticket\./);
  assert.doesNotMatch(none, /Comment 1 of/);
});

const bytes = (text: string) => new TextEncoder().encode(text).length;
const pagesOf = (reading: string) => {
  const pages: string[] = [];
  let offset: number | null = 0;
  while (offset !== null) {
    const page: TicketPage = ticketPage(reading, offset);
    pages.push(page.text);
    assert.ok(page.next === null || page.next > offset, 'every page moves forward');
    offset = page.next;
  }
  return pages;
};

test('a reading larger than a page is delivered in consecutive pages that join into exactly the reading, each cut between characters', () => {
  const reading = `Início ${'ação, é ✓ '.repeat(9000)}fim`;
  const pages = pagesOf(reading);
  assert.ok(pages.length > 2);
  assert.equal(pages.join(''), reading);
  for (const page of pages) assert.ok(bytes(page) <= ticketPageBytes && !page.includes('\uFFFD') && !/[\uD800-\uDBFF]$/.test(page));
  assert.deepEqual(pagesOf('short'), ['short']);
  assert.deepEqual(ticketPage('short', 5), { text: '', next: null });
  assert.deepEqual(ticketPage('short', 99), { text: '', next: null });
});

test('a page never splits a character written with two UTF-16 units', () => {
  const emoji = '😀'.repeat(ticketPageBytes);
  const pages = pagesOf(emoji);
  assert.equal(pages.join(''), emoji);
  assert.ok(pages.every(page => [...page].every(character => character === '😀')));
});

test('a Work whose first Execution delivered no text of the Ticket says so and names where the Ticket lives', () => {
  const text = ticketNotDelivered('https://github.com/equipe/payments-api/issues/450');
  assert.match(text, /delivered no text of this Ticket for this Work/);
  assert.match(text, /https:\/\/github\.com\/equipe\/payments-api\/issues\/450/);
});
