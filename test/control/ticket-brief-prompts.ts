import assert from 'node:assert/strict';
import { recoveryPrompt } from '../../src/control/rules/questions.js';
import { interruptionRecoveryPrompt } from '../../src/control/rules/recovery.js';
import { reconciliationPrompt } from '../../src/control/rules/divergence.js';
import { initialPrompt, promptBudgetBytes, ticketSummaryChars, type TicketBrief } from '../../src/control/rules/continuation.js';

// The four first prompts of a new Builder session, built for one Ticket whose body is far longer than the summary bound.
export const longBody = `${'Keep /v1/payments answering. '.repeat(40).slice(0, 1000)}${'Z'.repeat(20000)}`;
export const card: TicketBrief = {
  tracker: 'jira',
  reference: 'PAG-42',
  url: 'https://equipe.atlassian.net/browse/PAG-42',
  title: 'Preserve the v1 API',
  body: longBody,
};
export const issue: TicketBrief = {
  tracker: 'github',
  reference: 'acme/project#3',
  url: 'https://github.com/acme/project/issues/3',
  title: 'Retry',
  body: longBody,
};
const common = {
  repository: 'equipe/payments-api',
  base: 'main',
  baseCommit: 'b'.repeat(40),
  branch: 'factory/jira-81017-12345678',
  checkout: '/workspace/checkout',
  workId: 'w-1',
  executionId: 'e-2',
  previousExecutionId: 'e-1',
  skillDirectory: '/artifacts/factory/skill-pack/factory-skills-v19',
};
export const promptsOf = (ticket: TicketBrief) => {
  const initial = initialPrompt({ ...common, ticketUrl: ticket.url, reviews: true, scopeUpdates: [], ticket });
  const recovered = recoveryPrompt({
    ...common,
    ticketUrl: ticket.url,
    question: null,
    answer: { text: 'sim', author: 'operator', origin: 'local-cli' },
    ticket,
  });
  const reconciled = reconciliationPrompt({
    ...common,
    ticketUrl: ticket.url,
    pullRequest: null,
    expected: { state: 'present', sha: 'c'.repeat(40) },
    authorizedRemote: 'd'.repeat(40),
    localHead: 'c'.repeat(40),
    questionId: 'q1',
    answer: { author: 'operator', note: '' },
    commits: [],
    ticket,
  });
  return {
    initial: initial.kind === 'prompt' ? initial.prompt : '',
    recovery: recovered.kind === 'prompt' ? recovered.prompt : '',
    interruption: interruptionRecoveryPrompt({ ...common, ticketUrl: ticket.url, reason: 'OPERATIONAL_RECOVERY', code: 'BOOT_LOST', reviews: true, ticket }),
    reconciliation: reconciled.kind === 'prompt' ? reconciled.prompt : '',
  };
};
/** The reference, the summary up to its bound, the read_ticket instruction, and the prompt budget, in all four prompts. */
export const assertBriefWithinBudget = (ticket: TicketBrief) => {
  for (const [label, prompt] of Object.entries(promptsOf(ticket))) {
    assert.ok(prompt.includes(`Ticket: ${ticket.tracker === 'jira' ? 'Jira Card' : 'GitHub issue'} ${ticket.reference} ${ticket.url}.`), label);
    assert.ok(prompt.includes(`${ticket.title}\n`) && prompt.includes(longBody.slice(0, ticketSummaryChars)), label);
    assert.ok(!prompt.includes(`${longBody.slice(0, ticketSummaryChars)}Z`), `${label}: nothing after the summary bound`);
    assert.ok(prompt.includes('with the read_ticket tool'), label);
    assert.ok(new TextEncoder().encode(prompt).length <= promptBudgetBytes, label);
  }
};
export const readWhole =
  "This is only the Ticket's reference and summary. Before implementing, read the whole Ticket, comments included, with the read_ticket tool: " +
  "it returns the text the Factory controller read with the Work's first Execution, which is the Ticket you preserve";
