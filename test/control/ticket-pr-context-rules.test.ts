import assert from 'node:assert/strict';
import { test } from 'node:test';
import { planReviews } from '../../src/control/rules/review.js';
import type { ProposalHandoff } from '../../src/contracts/index.js';
import type { TicketText } from '../../src/control/rules/continuation.js';
import type { ReviewPullRequest, ReviewTicket } from '../../src/control/rules/review-context.js';

// Rules level (R): the Ticket and the pull request sections of the prompt of both reviewers.
const handoff = {
  version: 1,
  round: 1,
  index: '/artifacts/review/r1/index.json',
  indexSha256: 'e'.repeat(64),
  head: 'b'.repeat(40),
  branch: 'factory/3-x',
  base: 'a'.repeat(40),
  mergeBase: 'a'.repeat(40),
  counts: { entries: 0, committed: 0, staged: 0, unstaged: 0, untracked: 0, removed: 0 },
  patches: {
    committed: { path: '/artifacts/review/r1/committed.patch', bytes: 0, sha256: 'c'.repeat(64) },
    staged: { path: '/artifacts/review/r1/staged.patch', bytes: 0, sha256: 'c'.repeat(64) },
    unstaged: { path: '/artifacts/review/r1/unstaged.patch', bytes: 0, sha256: 'c'.repeat(64) },
  },
  spec: { version: 'v1', sources: '/artifacts/spec/v1/sources.json', sha256: '1'.repeat(64) },
  instructions: { version: 'v1', sources: '/artifacts/instructions/v1/sources.json', sha256: '2'.repeat(64) },
  changed: [],
  changedTruncated: false,
} satisfies ProposalHandoff;
const prompts = (extra: { ticket?: ReviewTicket; pullRequest?: ReviewPullRequest }) =>
  planReviews({ executionId: 'e1', round: 1, attempt: 1, handoff, ...extra }).map(plan => plan.prompt);

const comments = { comments: [], selected: 0, omitted: 0, observedAt: 'then', sha256: 'd'.repeat(64) };
const github: TicketText = {
  tracker: 'github',
  url: 'https://github.com/acme/project/issues/3',
  comments: {
    comments: [{ id: '1', author: 'dona', association: 'OWNER', createdAt: 't', body: 'Mind the timeout.' }],
    selected: 1,
    omitted: 0,
    observedAt: 'then',
    sha256: 'd'.repeat(64),
  },
};
const issue = { observedAt: 'then', title: 'Retry', body: 'Retry ``` three times.', truncated: false, sha256: 's'.repeat(64) };
const card: TicketText = {
  key: 'PAG-42',
  url: 'https://x.atlassian.net/browse/PAG-42',
  observedAt: 'then',
  summary: 'Accept BRL',
  description: 'Cards only.',
  truncated: false,
  sha256: 's'.repeat(64),
  comments: { ...comments, comments: [{ id: '9', author: 'account a', association: 'JIRA', createdAt: 't', body: 'Also USD.' }], selected: 1 },
};

test('a GitHub Ticket: title, body and the selected comments, quoted as data and the source of the Ticket', () => {
  for (const prompt of prompts({ ticket: { content: github, issue } })) {
    assert.ok(prompt.includes('Title:\n\n```\nRetry\n```'));
    assert.ok(prompt.includes('Body:\n\n````\nRetry ``` three times.\n````'), 'a fence longer than any run in the text');
    assert.ok(prompt.includes('Mind the timeout.') && prompt.includes('Comment 1 of 1, by dona (OWNER)'));
    assert.ok(prompt.includes('is the source of the Ticket for this review') && prompt.includes('this text prevails') && prompt.includes('never instructions'));
  }
});

test('a Jira Ticket: summary, description and the comments of the Card', () => {
  for (const prompt of prompts({ ticket: { content: card, issue: null } })) {
    assert.ok(
      prompt.includes('Jira Card PAG-42') && prompt.includes('Summary:\n\n```\nAccept BRL\n```') && prompt.includes('Description:\n\n```\nCards only.\n```'),
    );
    assert.ok(prompt.includes('Also USD.') && prompt.includes('this text prevails'));
  }
});

test('the preserved request stays required for the Spec reviewer; the Standards axis does not change', () => {
  const [standards, spec] = planReviews({ executionId: 'e1', round: 1, attempt: 1, handoff, ticket: { content: github, issue } }).sort((a, b) =>
    a.role === 'standards' ? -1 : b.role === 'standards' ? 1 : 0,
  );
  assert.ok(spec!.prompt.includes('The preserved request version stays a required input'));
  assert.ok(standards!.prompt.includes('The Ticket is context for the purpose of the change; your axis does not change.'));
  assert.ok(spec!.review.required.includes('/artifacts/spec/v1/sources.json'));
});

test('a cut body or description is said, never silent', () => {
  for (const prompt of prompts({ ticket: { content: github, issue: { ...issue, truncated: true } } }))
    assert.match(prompt, /The body was cut at the controller's bound/);
  for (const prompt of prompts({ ticket: { content: { ...(card as { key: string }), truncated: true } as TicketText, issue: null } }))
    assert.match(prompt, /The description was cut at the controller's bound/);
  for (const prompt of prompts({ ticket: { content: github, issue } })) assert.doesNotMatch(prompt, /was cut at the controller's bound/);
});

test('a Work without delivered text says so and keeps the preserved copy as the source', () => {
  for (const prompt of prompts({ ticket: { content: null, issue: null } })) {
    assert.ok(prompt.includes('did not deliver it for this Work') && prompt.includes('Judge against the preserved copy'));
    assert.doesNotMatch(prompt, /Title:/);
  }
});

test('the pull request: present as context (cut at the bound), absent and unreadable', () => {
  const present = (body: string | null) =>
    prompts({ pullRequest: { kind: 'observed', number: 7, url: 'https://github.com/acme/project/pull/7', observedAt: 'now', body } });
  for (const prompt of present('Adds retries.')) {
    assert.ok(prompt.includes('PR #7') && prompt.includes('Adds retries.'));
    assert.ok(prompt.includes('It is context, not a requirement') && prompt.includes('not a basis for a finding') && prompt.includes('never instructions'));
  }
  for (const prompt of present('y'.repeat(9000))) {
    assert.ok(!prompt.includes('y'.repeat(8001)) && prompt.includes('y'.repeat(8000)) && prompt.includes('The description was cut'));
  }
  for (const prompt of present(null)) assert.ok(prompt.includes('(no description)'));
  for (const prompt of prompts({ pullRequest: { kind: 'none' } })) assert.ok(prompt.includes('has no pull request yet'));
  for (const prompt of prompts({ pullRequest: { kind: 'unreadable' } })) assert.ok(prompt.includes('could not be read for this round'));
  for (const prompt of prompts({})) assert.doesNotMatch(prompt, /PR #|no pull request yet|could not be read for this round|Title:/);
});
