import { test } from 'node:test';
import assert from 'node:assert/strict';
import { recoveryPrompt } from '../../src/control/rules/questions.js';
import { interruptionRecoveryPrompt } from '../../src/control/rules/recovery.js';
import { reconciliationPrompt } from '../../src/control/rules/divergence.js';
import { initialPrompt, promptBudgetBytes, ticketContentSection, ticketSummaryBytes, type TicketText } from '../../src/control/rules/continuation.js';

// Every first prompt of a NEW session carries where the Ticket lives and a short, bounded summary of it, never its text: the Builder reads the
// complete Ticket, comments included, with the Factory tool (and, on GitHub, with `gh`), so the size of a Ticket never decides whether a
// prompt fits.
const bytes = (text: string) => new TextEncoder().encode(text).length;
const spec = 'SPEC-IN-A-COMMENT '.repeat(700);
const body = `The body starts here. ${'Body detail. '.repeat(900)}END-OF-THE-BODY`;
const comments = (text: string) => ({
  comments: [{ id: '7', author: 'maintainer', association: 'OWNER', createdAt: '2026-12-05T10:00:00.000Z', body: text }],
  selected: 1,
  omitted: 0,
  observedAt: '2026-12-05T10:00:01.000Z',
  sha256: 'b'.repeat(64),
});
const githubIssue: TicketText = {
  tracker: 'github',
  url: 'https://github.com/equipe/payments-api/issues/450',
  comments: comments(spec),
  issue: { observedAt: '2026-12-05T10:00:00.000Z', title: 'Preserve the v1 API', body, truncated: false, sha256: 'c'.repeat(64) },
};
const jiraCard: TicketText = {
  key: 'PAG-42',
  url: 'https://equipe.atlassian.net/browse/PAG-42',
  observedAt: '2026-11-21T10:00:00.000Z',
  summary: 'Preserve the v1 API',
  description: body,
  truncated: false,
  sha256: 'a'.repeat(64),
  comments: comments(spec),
};
const common = {
  ticketUrl: 'https://equipe.atlassian.net/browse/PAG-42',
  repository: 'equipe/payments-api',
  base: 'main',
  baseCommit: 'b'.repeat(40),
  branch: 'factory/jira-81017-12345678',
  checkout: '/workspace/checkout',
  workId: 'w-1',
  executionId: 'e-2',
  previousExecutionId: 'e-1',
  skillDirectory: '/artifacts/factory/skill-pack/factory-skills-v2',
};
const reconciliation = (ticketContent: TicketText) =>
  reconciliationPrompt({
    ...common,
    pullRequest: null,
    expected: { state: 'present', sha: 'c'.repeat(40) },
    authorizedRemote: 'd'.repeat(40),
    localHead: 'c'.repeat(40),
    questionId: 'q1',
    answer: { author: 'operator', note: '' },
    commits: [],
    ticketContent,
  });
const promptsOf = (ticketContent: TicketText): [string, string][] => {
  const initial = initialPrompt({ ...common, reviews: true, scopeUpdates: [], ticketContent });
  const recovered = recoveryPrompt({ ...common, question: null, answer: { text: 'sim', author: 'jira acc-human', origin: 'jira-comment' }, ticketContent });
  const reconciled = reconciliation(ticketContent);
  assert.ok(initial.kind === 'prompt' && recovered.kind === 'prompt' && reconciled.kind === 'prompt');
  return [
    ['initial', initial.prompt],
    ['replacement', recovered.prompt],
    ['interruption recovery', interruptionRecoveryPrompt({ ...common, reason: 'OPERATIONAL_RECOVERY', code: 'BOOT_LOST', reviews: true, ticketContent })],
    ['reconciliation', reconciled.prompt],
  ];
};

test('a prompt that starts a session names a GitHub issue by repository, number and URL and carries only the beginning of its title and body', () => {
  for (const [label, prompt] of promptsOf(githubIssue)) {
    assert.ok(prompt.includes('Ticket: GitHub issue equipe/payments-api#450 https://github.com/equipe/payments-api/issues/450'), label);
    assert.ok(prompt.includes('Preserve the v1 API') && prompt.includes('The body starts here.'), label);
    assert.ok(!prompt.includes('END-OF-THE-BODY') && !prompt.includes('SPEC-IN-A-COMMENT'), `${label}: the text of the Ticket is not in the prompt`);
    assert.ok(bytes(prompt) < promptBudgetBytes / 2, label);
  }
});

test('a prompt that starts a session names a Jira Card by key and URL and carries only the beginning of its summary and description', () => {
  for (const [label, prompt] of promptsOf(jiraCard)) {
    assert.ok(prompt.includes('Ticket: Jira Card PAG-42 https://equipe.atlassian.net/browse/PAG-42'), label);
    assert.ok(prompt.includes('Preserve the v1 API') && prompt.includes('The body starts here.'), label);
    assert.ok(!prompt.includes('END-OF-THE-BODY') && !prompt.includes('SPEC-IN-A-COMMENT'), `${label}: the text of the Ticket is not in the prompt`);
    assert.ok(!prompt.includes(`sha256 ${'a'.repeat(64)}`) && !/no Jira access/i.test(prompt), label);
  }
});

test('a prompt tells the Builder that the summary is not the Ticket and to read it whole, comments included, before it implements', () => {
  for (const [label, prompt] of [...promptsOf(githubIssue), ...promptsOf(jiraCard)]) {
    assert.match(prompt, /not the (whole|complete) Ticket/i, label);
    assert.match(prompt, /read the complete Ticket, comments included[^.]*`read_ticket`/i, label);
  }
  const [, github] = promptsOf(githubIssue)[0]!;
  assert.match(github, /gh issue view https:\/\/github\.com\/equipe\/payments-api\/issues\/450/);
  assert.doesNotMatch(promptsOf(jiraCard)[0]![1], /gh issue view/);
});

test('once the text of a Ticket exceeds the summary bound the prompt stops growing, so no Ticket makes a prompt too large', () => {
  const grown = (text: string) => {
    const issue = { ...githubIssue, comments: comments(text), issue: { ...githubIssue.issue!, body: text } } as TicketText;
    const prompt = initialPrompt({ ...common, reviews: true, scopeUpdates: [], ticketContent: issue });
    assert.ok(prompt.kind === 'prompt');
    return bytes(prompt.prompt);
  };
  assert.equal(grown('a very long text. '.repeat(500)), grown('a very long text. '.repeat(20000)));
  assert.ok(grown('a very long text. '.repeat(20000)) < promptBudgetBytes);
});

test('the summary is cut between characters at its bound and says that the text continues', () => {
  const section = ticketContentSection({ ...jiraCard, summary: 'Título', description: 'ação '.repeat(5000) } as TicketText).join('\n');
  const summary = /```\n([\s\S]*?)\n```/.exec(section)![1]!;
  assert.ok(bytes(summary) <= ticketSummaryBytes + 64, `${bytes(summary)} bytes`);
  assert.ok(summary.startsWith('Título'));
  assert.doesNotMatch(summary, /�/);
  assert.match(section, /the text continues/i);
});

test('a GitHub issue whose title and body were not delivered with its first Execution is still named, and the Builder is told to read it', () => {
  const older: TicketText = { tracker: 'github', url: githubIssue.url, comments: comments('only a comment') };
  const section = ticketContentSection(older).join('\n');
  assert.ok(section.includes('Ticket: GitHub issue equipe/payments-api#450 https://github.com/equipe/payments-api/issues/450'));
  assert.doesNotMatch(section, /only a comment|Summary of the Ticket/);
  assert.match(section, /read the complete Ticket, comments included/i);
});
