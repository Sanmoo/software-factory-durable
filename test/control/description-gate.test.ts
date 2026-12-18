import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { SessionRef } from '../../src/control/types.js';
import {
  descriptionCheckOf,
  descriptionCorrectionPrompt,
  descriptionGateRefusalLimit,
  type DescriptionFacts,
} from '../../src/control/rules/description-gate.js';
import { candidate, decisions, gateOver, head, pullRequest, session } from './description-gate-doubles.js';

// The Description gate through its interface, over doubles of every effect: what each read of the own pull request's description makes of
// the publication, the refusal returned to the Builder that published, and the block of three refusals in a row.

const facts: DescriptionFacts = {
  workId: '11111111-2222-4333-8444-555555555555',
  repository: 'acme/project',
  base: 'main',
  branch: 'factory/3-x',
  head,
  marker: `<!-- software-factory:work:11111111-2222-4333-8444-555555555555 -->`,
  ticket: { number: 3, url: 'https://github.com/acme/project/issues/3' },
  skillDirectory: '/artifacts/factory/skill-pack/factory-skills-v6',
  checkout: '/workspace/checkout',
};
const refused = (reasons = ['LOCAL_PATH_AS_LINK']) => ({ outcome: 'refused' as const, pullRequest, reasons });
const conformant = { outcome: 'conformant' as const };
const reads = (session: SessionRef | null = null) => {
  const prompt = (request: { reasons: readonly string[] }) => `correction: ${request.reasons.join('+')}`;
  return { session, prompt };
};

test('a linked own pull request is a conformant description; only a block that names the description ALONE is a refusal of it', () => {
  assert.deepEqual(descriptionCheckOf(decisions.linked()), { outcome: 'conformant' });
  assert.deepEqual(descriptionCheckOf(decisions.refused(['LOCAL_PATH_AS_LINK'])), refused());
  assert.deepEqual(
    descriptionCheckOf(decisions.refused(['LOCAL_PATH_AS_LINK', 'TICKET_LINK_MISSING'])),
    refused(['LOCAL_PATH_AS_LINK', 'TICKET_LINK_MISSING']),
  );
  // Another reason is not the gate's: today's behavior applies.
  for (const decision of [
    decisions.blockedByAnotherReason(),
    decisions.blockedWithoutPullRequest(),
    decisions.refused(['LOCAL_PATH_AS_LINK'], null),
    decisions.incomplete(),
    decisions.absent(),
    decisions.held(),
    decisions.diverged(),
    decisions.baseChanged(),
  ])
    assert.deepEqual(descriptionCheckOf(decision), { outcome: 'undecided', code: `DISCOVERY_${decision.outcome.toUpperCase()}` });
  assert.deepEqual(descriptionCheckOf(decisions.blockedByAnotherReason()), { outcome: 'undecided', code: 'DISCOVERY_BLOCKED' });
  assert.deepEqual(descriptionCheckOf(decisions.incomplete()), { outcome: 'undecided', code: 'DISCOVERY_INCOMPLETE' });
  assert.deepEqual(descriptionCheckOf(decisions.linked(candidate({ number: 9 }))), { outcome: 'conformant' });
  // Only a BLOCK is read as the description's: a divergence that names the description is not its.
  const divergent = { ...decisions.diverged(), reasons: ['DESCRIPTION_NONCONFORMANT:LOCAL_PATH_AS_LINK'] } as ReturnType<typeof decisions.diverged>;
  assert.deepEqual(descriptionCheckOf(divergent), { outcome: 'undecided', code: 'DISCOVERY_DIVERGED' });
});

test('a block of the description and anything else is a block of the other reason: the gate does not act', () => {
  const mixed = {
    outcome: 'blocked' as const,
    reasons: ['DESCRIPTION_NONCONFORMANT:LOCAL_PATH_AS_LINK', 'UNKNOWN_PULL_REQUEST:5'],
    pullRequest: candidate(),
    candidates: [],
  };
  assert.deepEqual(descriptionCheckOf(mixed), { outcome: 'undecided', code: 'DISCOVERY_BLOCKED' });
  const twoDescriptions = {
    outcome: 'blocked' as const,
    reasons: ['DESCRIPTION_NONCONFORMANT:A', 'DESCRIPTION_NONCONFORMANT:B'],
    pullRequest: candidate(),
    candidates: [],
  };
  assert.deepEqual(descriptionCheckOf(twoDescriptions), { outcome: 'undecided', code: 'DISCOVERY_BLOCKED' });
});

test('a conformant description ends the gate at once: no refusal, no correction, nothing blocked', async () => {
  const { log, gate } = gateOver({ reads: [conformant] });
  assert.deepEqual(await gate.gate(reads()), { outcome: 'conformed' });
  assert.deepEqual([log.checks, log.refusals, log.corrections, log.launched, log.blocked], [1, [], [], [], []]);
  assert.deepEqual([log.stops, log.waits, log.activities], [1, 1, []]);
});

test('a refused description goes back to the session that published, which corrects it, and the next read conforms', async () => {
  const { log, gate } = gateOver({ reads: [refused(), conformant] });
  const published = session(2);
  assert.deepEqual(await gate.gate(reads(published)), { outcome: 'conformed' });
  // The refusal is recorded with its attempt, its reasons and the pull request, and observed; the correction is the same invocation.
  assert.deepEqual(log.refusals, [{ attempt: 1, reasons: ['LOCAL_PATH_AS_LINK'], pullRequest }]);
  assert.deepEqual(log.corrections, [{ invocationId: 'invocation-1' }, { invocationId: 'invocation-1', status: 'completed', code: null }]);
  assert.deepEqual(log.launched, [{ invocationId: 'invocation-1', prompt: 'correction: LOCAL_PATH_AS_LINK', session: published, grant: 'grant' }]);
  assert.deepEqual(log.activities, ['publication-description-refused', 'publication-description-corrected']);
  assert.deepEqual([log.blocked, log.checks], [[], 2]);
});

test('the count belongs to the publication: three refusals in a row block it with the reasons of the last one, after two corrections', async () => {
  assert.equal(descriptionGateRefusalLimit, 3);
  const { log, gate } = gateOver({
    reads: [refused(['LOCAL_PATH_AS_LINK']), refused(['TANSCRIPT']), refused(['TICKET_LINK_MISSING', 'LOCAL_PATH_AS_LINK'])],
  });
  assert.deepEqual(await gate.gate(reads(session(5))), {
    outcome: 'blocked',
    reasons: ['DESCRIPTION_NONCONFORMANT:TICKET_LINK_MISSING+LOCAL_PATH_AS_LINK'],
  });
  assert.deepEqual(
    log.refusals.map(item => item.attempt),
    [1, 2, 3],
  );
  assert.deepEqual(log.blocked, [['DESCRIPTION_NONCONFORMANT:TICKET_LINK_MISSING+LOCAL_PATH_AS_LINK']]);
  assert.deepEqual(
    log.launched.map(item => item.session),
    [session(5), session(5)],
    'the same session corrects while it can be continued',
  );
  assert.equal(log.corrections.filter(item => item.status).length, 2, 'no correction after the third refusal');
});

test('a correction that ends with a failure leaves the next one to a fresh session, with the same instruction', async () => {
  const { log, gate } = gateOver({
    reads: [refused(), refused(), conformant],
    correct: () => ({ status: 'failure', code: 'WORKER_CHANNEL_LOST', session: null }),
  });
  assert.deepEqual(await gate.gate(reads(session(2))), { outcome: 'conformed' });
  assert.deepEqual(
    log.launched.map(item => [item.session, item.prompt]),
    [
      [session(2), 'correction: LOCAL_PATH_AS_LINK'],
      [null, 'correction: LOCAL_PATH_AS_LINK'],
    ],
  );
  assert.deepEqual(
    log.corrections.filter(item => item.status).map(item => item.status),
    ['failure', 'failure'],
  );
});

test('a refusal without a grant left, or one whose record does not hold, is never returned: the gate does not act', async () => {
  const withdrawn = gateOver({ reads: [refused()], grant: null });
  assert.deepEqual(await withdrawn.gate.gate(reads(session(2))), { outcome: 'unchecked', code: 'CREDENTIALS_WITHDRAWN' });
  assert.deepEqual(withdrawn.log.corrections, [{ invocationId: 'invocation-1', status: 'not-started', code: 'CREDENTIALS_WITHDRAWN' }]);
  assert.deepEqual(withdrawn.log.launched, []);
  const stale = gateOver({ reads: [refused()], staleInvocation: true });
  assert.deepEqual(await stale.gate.gate(reads(session(2))), { outcome: 'unchecked', code: 'DESCRIPTION_NOT_RECORDED' });
  assert.deepEqual(
    [stale.log.corrections, stale.log.launched, stale.log.activities],
    [[{ invocationId: 'invocation-1' }], [], ['publication-description-refused']],
  );
});

test('a refusal the Work no longer takes is never corrected: the gate leaves the publication to today', async () => {
  const { log, gate } = gateOver({ reads: [refused(), conformant], staleRefusal: true });
  assert.deepEqual(await gate.gate(reads(session(2))), { outcome: 'unchecked', code: 'DESCRIPTION_NOT_RECORDED' });
  assert.deepEqual([log.refusals.length, log.corrections, log.launched, log.activities], [1, [], [], []]);
});

test('a read that decides nothing stops the gate before any record: the publication keeps its behavior of today', async () => {
  const { log, gate } = gateOver({ reads: [{ outcome: 'undecided', code: 'DISCOVERY_INCOMPLETE' }] });
  assert.deepEqual(await gate.gate(reads(session(2))), { outcome: 'unchecked', code: 'DISCOVERY_INCOMPLETE' });
  assert.deepEqual([log.refusals, log.corrections, log.launched, log.blocked, log.activities], [[], [], [], [], []]);
});

test('the correction instruction names the reasons, the pull request, the exact gh api PATCH and what the body must carry', () => {
  const prompt = descriptionCorrectionPrompt({ attempt: 2, reasons: ['LOCAL_PATH_AS_LINK', 'TICKET_LINK_MISSING'], pullRequest, facts });
  assert.match(prompt, /^Factory Description gate: the Builder of this boot published the Work/);
  assert.match(prompt, /refusal 2 of 3; after 3 in a row the Work stops with an Impediment and a Question on the Ticket/);
  assert.match(prompt, /: LOCAL_PATH_AS_LINK, TICKET_LINK_MISSING\.$/m);
  assert.match(prompt, /Work 11111111-2222-4333-8444-555555555555; Ticket #3 https:\/\/github\.com\/acme\/project\/issues\/3; repository acme\/project/);
  assert.match(prompt, new RegExp(`base main; your branch factory/3-x; verified commit ${head}`));
  assert.match(prompt, /your own pull request #4 \(https:\/\/github\.com\/acme\/project\/pull\/4\)/);
  assert.match(prompt, /\/artifacts\/factory\/skill-pack\/factory-skills-v6\/skills\/pr\/SKILL\.md with the read tool/);
  assert.match(prompt, /write the corrected body to \/artifacts\/publication\/pr-body\.md/);
  assert.ok(prompt.includes(`\`\`\`\n${facts.marker}\n\`\`\``), 'the marker is the first line of the body, fenced as data');
  assert.match(prompt, /The body must contain "Closes #3", keep the sections `## Summary`, `## Validation` and `## Risk`/);
  assert.match(prompt, /present no local path \(/);
  assert.match(prompt, /hold no transcript or long command output/);
  assert.ok(prompt.includes('```\ngh api --method PATCH repos/acme/project/pulls/4 -F body=@/artifacts/publication/pr-body.md\n```'));
  assert.doesNotMatch(prompt, /gh pr edit/, 'gh pr edit always fails in the guest');
  assert.match(prompt, /Do not change, commit, amend, rebase or reset anything in \/workspace\/checkout: HEAD must stay/);
  assert.match(prompt, /Do not push\./);
  assert.match(prompt, /Never merge, approve, mark ready, close or create pull requests/);
  assert.match(prompt, /outside the conformance rules the Factory applies to it\. This activation exists only to correct that description\./);
  assert.match(prompt, /the reasons above corrected\. Its FIRST line must be:/);
  assert.match(prompt, /2\. Update ONLY the description of the existing pull request, once, with this exact command \(never create a pull request\):/);
  assert.match(prompt, /or change labels, assignees or other pull requests\./);
  assert.match(prompt, /gh pr view 4 --repo acme\/project --json body/);
  assert.match(prompt, /End with a short final message\. The Factory reads the description again by itself\./);
  // A Jira Work: the readable Card reference and never a GitHub closing keyword.
  const card = { tracker: 'jira' as const, key: 'PAG-42', url: 'https://acme.atlassian.net/browse/PAG-42' };
  const jira = descriptionCorrectionPrompt({ attempt: 1, reasons: ['LOCAL_PATH_AS_LINK'], pullRequest, facts: { ...facts, ticket: card } });
  assert.ok(jira.includes('Jira Card PAG-42 https://acme.atlassian.net/browse/PAG-42'));
  assert.match(
    jira,
    /The body must contain the readable Card reference "Jira Card PAG-42: https:\/\/acme\.atlassian\.net\/browse\/PAG-42" and no GitHub closing keyword/,
  );
  assert.doesNotMatch(jira, /Closes #/);
});
