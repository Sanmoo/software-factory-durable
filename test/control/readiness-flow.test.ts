import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openControl, openStore } from './flow-storage.js';
import { admitTicket, initialize, ownCycles, recordDependencies } from '../../src/control/durable/admission.js';
import { readWork, readWorks, works } from '../../src/control/durable/work-record.js';
import type { Session } from '../../src/control/durable/store.js';
import { heldSlots } from '../../src/control/durable/execution.js';
import { unconfirmedStartNextStep } from '../../src/control/rules/recovery.js';
import { createChecksTracker, checksTarget } from '../../src/control/durable/checks.js';
import { acceptReadinessAuthorization, createReadinessDesk } from '../../src/control/durable/readiness.js';
import { settleFactoryQuestions } from '../../src/control/durable/factory-question.js';
import { acceptAnswer, readQuestions } from '../../src/control/durable/questions.js';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { PullRequestObservation } from '../../src/code-repository/index.js';
import { comment, githubDoubles, githubTicketAccessOf, manualClock, remoteIssue, scope, ticket, type Remote } from './doubles.js';
import { app, executionDoubles, publishOwn, type Activation } from './publication-doubles.js';
import { impediment } from '../../src/control/rules/impediment-owner.js';
import type { Control, ListView, ShowView, WorkView } from '../../src/control/types.js';
import { basisExecution, observedPull, seedReady } from './readiness-seed.js';
import { untilHolds } from '../runner/budget.js';
import { gateNotPassedLabel, type DeclaredGateResult } from '../../src/contracts/index.js';

// Ticket 16 flow level (S): real Pi Durable/SQLite commits, the real checks tracker (ticket 15) and readiness desk; GitHub is doubled at the
// CodeRepository contract. Not evidence of the real GitHub boundary (test/entrypoints/github-readiness*.test.ts and the real-run recipe).
const dependencies = (session: Session) => ({
  ownCycles: (tickets: string[]) => ownCycles(session, tickets),
  record: (work_id: string, evaluation: Parameters<typeof recordDependencies>[2]) => recordDependencies(session, work_id, evaluation, { published: true }),
});
async function world(t: { after(fn: () => Promise<void>): void }, remote: Partial<Remote> = {}, repository: { requireBaseProtection?: boolean } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'factory-readiness-flow-'));
  const opened = await openStore(join(dir, 'c.sqlite'));
  t.after(async () => {
    await opened.close();
    await rm(dir, { recursive: true, force: true });
  });
  const { session } = opened;
  await initialize(session);
  const github = githubDoubles({ issues: [remoteIssue(3)], pulls: {}, pullRequests: { 7: observedPull() }, ...remote });
  let now = 0;
  const access = {
    tracker: github.tracker,
    repository: github.repository,
    repositories: [{ ...scope, ...repository }],
    sources: [{ tracker: 'github' as const, repository: scope.repository, discover: true }],
  };
  const clock = { monotonic: () => now };
  const tracker = createChecksTracker({ session, access, readWorks: () => readWorks(session), busy: () => false, clock, minIntervalMs: 60000 });
  let installation: 'settled' | 'reconciliation-required' = 'settled';
  const desk = createReadinessDesk({
    session,
    access,
    ticketAccess: githubTicketAccessOf(github.tracker),
    readWorks: () => readWorks(session),
    installation: () => installation,
    clock,
    minIntervalMs: 60000,
    dependencies: dependencies(session),
  });
  const result = await admitTicket(session, {
    ticket: ticket(3),
    repository: { repository: 'acme/project', repositoryId: 3, base: 'main' },
    observedAt: new Date().toISOString(),
    label: { id: 55, name: 'ready-for-agent' },
    publication: { observedAt: new Date().toISOString(), limitations: [] },
  });
  assert.equal(result.kind, 'admitted');
  const id = result.work_id;
  await seedReady(session, id);
  const cycle = async () => {
    now += 60000;
    await tracker.pass(new AbortController().signal);
    await desk.pass(new AbortController().signal);
  };
  const calls = (method: string) => github.calls.filter(call => call.method === method);
  const work = async () => (await readWork(session, id))!;
  /** The pass that asks the Factory's Questions and applies their answers; the Question about a not-applied conversion, if any. */
  const ask = async () => {
    await settleFactoryQuestions(
      session,
      () => readWorks(session),
      () => undefined,
      () => {},
    );
    return (await readQuestions(session, await work())).filter(item => item.stop?.code === 'CONVERSION_NOT_APPLIED');
  };
  /** Cycles until `done` (a stable explanation of an unchanged head is fully re-read by ticket 15 every 10 intervals; light reads in between). */
  const until = async (done: () => Promise<boolean>, max = 12) => {
    for (let i = 0; i < max && !(await done()); i++) await cycle();
  };
  return {
    session,
    id,
    github,
    calls,
    work,
    ask,
    cycle,
    until,
    desk,
    setInstallation: (value: typeof installation) => {
      installation = value;
    },
  };
}
const events = (work: Awaited<ReturnType<Awaited<ReturnType<typeof world>>['work']>>) =>
  work.history.filter(item => item.origin === 'controller-readiness' || item.event === 'readiness-authorized').map(item => item.event);

test('AC3/AC6: a complete current evaluation, a fresh recheck, intent BEFORE the one mutation, an independent observation and the confirmation', async t => {
  const remote: Partial<Remote> = { pullRequests: { 7: observedPull() } };
  const h = await world(t, remote);
  const before = await h.work();
  let stateAtCall: string | undefined;
  const setDraft = h.github.repository.setDraft;
  h.github.repository.setDraft = async (...args) => {
    stateAtCall = (await h.work()).readiness?.effect?.state;
    return setDraft(...args);
  };
  await h.cycle();
  const after = await h.work();
  assert.equal(stateAtCall, 'intended', 'the intent is durable before the remote mutation');
  assert.deepEqual(
    h
      .calls('setDraft')
      .map(call => call.args as { draft: boolean; pr: { nodeId: string } })
      .map(args => [args.pr.nodeId, args.draft]),
    [['PR_node7', false]],
  );
  assert.equal(h.calls('readPullRequest').length, 3, 'checks explanation, recheck immediately before, observation after');
  const readiness = after.readiness!;
  assert.deepEqual(
    [readiness.internal, readiness.flag.factory, readiness.flag.origin, readiness.flag.observed, readiness.effect],
    ['ready', 'ready', 'readiness-effect', 'ready', null],
  );
  assert.deepEqual(
    readiness.effects.map(item => [item.action, item.state, item.attempt?.outcome, item.observation?.draft, item.reason]),
    [['mark-ready', 'confirmed', 'applied', false, 'READY_FROM_CURRENT_EVIDENCE']],
  );
  assert.deepEqual(readiness.stages, { internal: 'ready', flag: 'ready', humanReview: 'human-stage', delivery: 'not-delivered' }, 'distinct stages');
  assert.deepEqual(events(after), ['readiness-evaluated', 'readiness-intended', 'readiness-attempted', 'readiness-confirmed']);
  assert.deepEqual(
    [after.queue, after.impediments, after.result, await heldSlots(h.session, ['test'])],
    [before.queue, before.impediments, 'open', 0],
    'no Slot, queue entry or delivery',
  );
  assert.equal(checksTarget(after)!.number, 7);
  await h.cycle();
  await h.cycle();
  assert.equal(h.calls('setDraft').length, 1, 'stable ready: nothing repeated');
  assert.ok(
    h.github.calls.every(call => ['readPullRequest', 'setDraft', 'readDependencyGraph'].includes(call.method)),
    'no other GitHub operation (no review, approval or merge)',
  );
  const methods = h.github.calls.map(call => call.method);
  assert.ok(methods.indexOf('readDependencyGraph') < methods.indexOf('setDraft'), 'dependencies read fresh before the conversion');
  assert.equal(after.dependencies.latest!.conclusion, 'satisfied');
});

test('AC3: an uncertain conversion is discovered before anything else; one a known failure left not applied is never repeated without an operator authorization', async t => {
  const remote: Partial<Remote> = { pullRequests: { 7: observedPull() }, drafts: ['unknown-applied'] };
  const h = await world(t, remote);
  await h.cycle();
  assert.deepEqual(
    (await h.work()).readiness!.effects.map(item => [item.state, item.attempt?.outcome]),
    [['confirmed', 'unknown']],
    'discovery showed it applied',
  );
  const lost: Partial<Remote> = { pullRequests: { 7: observedPull() }, drafts: ['known-failure'] };
  const g = await world(t, lost);
  await g.cycle();
  assert.deepEqual(
    (await g.work()).readiness!.effects.map(item => [item.state, item.observation?.draft]),
    [['not-applied', true]],
  );
  await g.cycle();
  await g.cycle();
  assert.equal(g.calls('setDraft').length, 1, 'no implicit retry');
  assert.match((await g.work()).readiness!.nextStep, /authorize-readiness/);
  const [asked] = await g.ask();
  assert.match(asked!.content.question, /converting its pull request to ready for review was not applied/);
  const receipt = await acceptReadinessAuthorization(g.session, {
    request_id: 'op-1',
    operation: 'authorize-readiness',
    work_id: g.id,
    reason: 'Retry once.',
    origin: 'local-cli',
  });
  assert.deepEqual(receipt.kind === 'durable' ? [receipt.outcome, receipt.purpose] : receipt, ['accepted', 'repeat-conversion']);
  assert.deepEqual(
    (await g.ask()).map(item => item.state),
    ['withdrawn'],
    'the command decided the Question',
  );
  await g.cycle();
  const ready = (await g.work()).readiness!;
  assert.deepEqual(
    [g.calls('setDraft').length, ready.effects.at(-1)!.state, ready.effects.at(-1)!.authorization, ready.authorization],
    [2, 'confirmed', 'op-1', null],
    'ONE authorized attempt',
  );
  const again = await acceptReadinessAuthorization(g.session, {
    request_id: 'op-2',
    operation: 'authorize-readiness',
    work_id: g.id,
    reason: 'Again.',
    origin: 'local-cli',
  });
  assert.deepEqual(again.kind === 'durable' ? [again.outcome, again.reason] : again, ['not-applied', 'NOTHING_TO_AUTHORIZE']);
});

test('a conversion that did not apply is asked about; continue repeats it once, and a second failure asks again', async t => {
  const h = await world(t, { pullRequests: { 7: observedPull() }, drafts: ['known-failure', 'known-failure'] });
  await h.cycle();
  const [first] = await h.ask();
  assert.equal(first!.state, 'open');
  const notApplied = (await h.work()).readiness!.effects.at(-1)!;
  // Rereads of the Readiness before any answer: the same Question stays open, in the state it will be answered in.
  for (let pass = 1; pass <= 3; pass++) {
    await h.cycle();
    assert.equal((await h.ask())[0]!.questionId, first!.questionId, `pass ${pass}: still the same open Question`);
  }
  await acceptAnswer(h.session, { request_id: 'answer-1', question_id: first!.questionId, text: 'continue', origin: { kind: 'local-cli' } });
  const [answered] = await h.ask();
  assert.deepEqual([answered!.stop!.decision, (await h.work()).readiness!.authorization?.request_id], ['continue', `factory-question-${first!.questionId}`]);
  assert.deepEqual(
    (await h.work()).readiness!.authorization?.binding,
    { kind: 'not-applied', effectId: notApplied.effectId },
    'ONE authorization, bound to the conversion that was not applied',
  );
  await h.cycle();
  await h.cycle();
  assert.equal(h.calls('setDraft').length, 2, 'repeated exactly once');
  assert.deepEqual(
    (await h.ask()).map(item => [item.state, item.stop!.decision]),
    [
      ['answered', 'continue'],
      ['open', null],
    ],
    'the repetition did not apply either: a new Question, never a third attempt by itself',
  );
});

test('a not-applied conversion is asked about ONCE: readiness rereads neither withdraw nor repeat the open Question', async t => {
  const h = await world(t, { pullRequests: { 7: observedPull() }, drafts: ['known-failure'] });
  await h.cycle();
  const [first] = await h.ask();
  assert.equal(first!.state, 'open');
  for (let pass = 1; pass <= 6; pass++) {
    await h.cycle();
    const questions = await h.ask();
    assert.deepEqual(
      questions.map(item => [item.questionId, item.state]),
      [[first!.questionId, 'open']],
      `pass ${pass}: the same Question, still open, never withdrawn and never asked again`,
    );
  }
  assert.equal(h.calls('setDraft').length, 1, 'no attempt is repeated without an authorization');
});

test('a new head on the own pull request is a real cause: the open Question about the conversion is withdrawn', async t => {
  const remote: Partial<Remote> = { pullRequests: { 7: observedPull() }, drafts: ['known-failure'] };
  const h = await world(t, remote);
  await h.cycle();
  const [first] = await h.ask();
  await h.cycle();
  assert.equal((await h.ask())[0]!.questionId, first!.questionId, 'the same Question stays open while the cause is the same');
  remote.pullRequests![7] = observedPull({ headSha: 'e'.repeat(40) });
  await h.until(async () => (await h.ask())[0]!.state === 'withdrawn');
  const work = await h.work();
  assert.deepEqual(
    [(await h.ask()).map(item => item.state), work.impediments.filter(item => item.code === 'QUESTION_PENDING').length],
    [['withdrawn'], 0],
    'the Question and its Impediment are gone once the stop ended for a real reason',
  );
});

test('V-12: an intent committed before a crash is discovered from the flag after the restart, and the mutation is never resent', async t => {
  const h = await world(t, { pullRequests: { 7: observedPull() } });
  let release!: () => void;
  const hung = new Promise<void>(resolve => {
    release = resolve;
  });
  // The first owner reaches its mutation and dies there (the call never returns, nothing reached GitHub).
  h.github.repository.setDraft = async () => {
    await hung;
    throw new Error('owner died');
  };
  const dying = h.cycle();
  await untilHolds('readiness effect intended', async () => (await h.work()).readiness?.effect?.state === 'intended', 1);
  assert.equal((await h.work()).readiness!.effect!.state, 'intended');
  const sent: unknown[] = [];
  const restarted = createReadinessDesk({
    session: h.session,
    readWorks: () => readWorks(h.session),
    installation: () => 'settled',
    clock: { monotonic: () => 1e9 },
    dependencies: dependencies(h.session),
    ticketAccess: githubTicketAccessOf(h.github.tracker),
    access: {
      tracker: h.github.tracker,
      repositories: [scope],
      sources: [{ tracker: 'github', repository: scope.repository, discover: true }],
      repository: {
        ...h.github.repository,
        setDraft: async (...args) => {
          sent.push(args);
          throw new Error('never');
        },
      },
    },
  });
  await restarted.pass(new AbortController().signal);
  const settled = (await h.work()).readiness!;
  assert.deepEqual(
    [sent.length, settled.effect, settled.effects.map(item => [item.state, item.attempt, item.observation?.draft])],
    [0, null, [['not-applied', null, true]]],
    'discovery first: the flag is still draft, the conversion is settled as not applied, nothing resent',
  );
  await restarted.pass(new AbortController().signal);
  assert.equal(sent.length, 0, 'not repeated implicitly after the restart either');
  release();
  await dying;
  assert.equal((await h.work()).readiness!.effects.length, 1, "the dead owner's late steps are stale");
  assert.match((await h.work()).readiness!.nextStep, /authorize-readiness/, 'it was SENT (sending marker): only an operator authorization repeats it');
});

const rebaseOnly = { mergeCommit: false, squash: false, rebase: true };

test('a pull request no accepted merge method can integrate is not ready, and comes back to draft once it stops being integrable', async t => {
  const remote: Partial<Remote> = { pullRequests: { 7: observedPull({ mergeSettings: rebaseOnly }) } };
  const h = await world(t, remote);
  await h.cycle();
  assert.deepEqual(
    [(await h.work()).readiness!.internal, h.calls('setDraft').length],
    ['ready', 1],
    'rebase is the accepted method and it can replay the branch',
  );
  // The same pull request: still mergeable, but GitHub reports it as not replayable, and rebase is the only accepted method.
  remote.pullRequests![7] = observedPull({ draft: false, mergeable: true, rebaseable: false, mergeSettings: rebaseOnly });
  await h.until(async () => (await h.work()).readiness!.effects.length === 2);
  const lost = (await h.work()).readiness!;
  assert.deepEqual(
    lost.effects.map(item => [item.action, item.state, item.reason]),
    [
      ['mark-ready', 'confirmed', 'READY_FROM_CURRENT_EVIDENCE'],
      ['convert-to-draft', 'confirmed', 'READINESS_LOST:MERGE_CONFLICT'],
    ],
    'Ready for human review is lost: the pull request cannot be merged by any accepted method',
  );
  assert.ok(lost.latest.reasons.some(item => item.code === 'MERGE_CONFLICT' && item.certainty === 'confirmed'));
  (remote.pullRequests![7] as Extract<PullRequestObservation, { kind: 'observed' }>).pullRequest.rebaseable = true;
  await h.until(async () => (await h.work()).readiness!.effects.length === 3);
  assert.deepEqual([(await h.work()).readiness!.effects.at(-1)!.action, (await h.work()).readiness!.internal], ['mark-ready', 'ready'], 'replayable again');
});

test('a mergeability fact still being computed, or accepted merge methods unread, confirm nothing and change no flag', async t => {
  const remote: Partial<Remote> = { pullRequests: { 7: observedPull({ mergeSettings: rebaseOnly }) } };
  const h = await world(t, remote);
  await h.cycle();
  const writes = h.calls('setDraft').length;
  // GitHub does not report whether it can replay the branch yet: the only accepted method cannot decide.
  remote.pullRequests![7] = observedPull({ draft: false, mergeable: true, rebaseable: null, mergeSettings: rebaseOnly });
  await h.until(async () => (await h.work()).readiness!.latest.reasons.some(item => item.code === 'MERGEABILITY_UNKNOWN'));
  const unknown = (await h.work()).readiness!;
  assert.ok(
    unknown.latest.reasons.some(item => item.code === 'MERGEABILITY_UNKNOWN'),
    JSON.stringify(unknown.latest.reasons),
  );
  assert.deepEqual([unknown.internal, h.calls('setDraft').length], ['unknown', writes], 'no conversion on an unknown fact');
  // The repository settings, and with them the accepted methods, are unread: still no confirmation, even though GitHub now reports the
  // branch as replayable.
  remote.pullRequests![7] = observedPull({ draft: false, mergeable: true, rebaseable: true, mergeSettings: rebaseOnly });
  (remote.pullRequests![7] as Extract<PullRequestObservation, { kind: 'observed' }>).mergeSettings = {
    state: 'unknown',
    code: 'GITHUB_ACCESS_DENIED',
    nextStep: 'x',
  };
  await h.until(async () => (await h.work()).checks?.latest?.acceptedMergeMethods?.state === 'unknown');
  const evaluated = (await h.work()).checks!.latest;
  assert.deepEqual(
    [evaluated.acceptedMergeMethods, evaluated.conflict],
    [{ state: 'unknown', code: 'GITHUB_ACCESS_DENIED', nextStep: 'x' }, 'unknown'],
    'the fresh evaluation read the repository settings as unknown',
  );
  const unread = (await h.work()).readiness!;
  assert.ok(
    unread.latest.reasons.some(item => item.code === 'MERGEABILITY_UNKNOWN'),
    JSON.stringify(unread.latest.reasons),
  );
  assert.deepEqual([unread.internal, h.calls('setDraft').length], ['unknown', writes], 'accepted methods unread: never ready');
});

test('AC4/AC5: confirmed loss restores draft with its reason; the Factory draft is restored after a complete evaluation; transient reads flip nothing', async t => {
  const remote: Partial<Remote> = { pullRequests: { 7: observedPull() } };
  const h = await world(t, remote);
  await h.cycle();
  assert.equal((await h.work()).readiness!.flag.factory, 'ready');
  remote.pullRequests![7] = observedPull({ draft: false, mergeable: false });
  await h.until(async () => (await h.work()).readiness!.effects.length === 2);
  const lost = (await h.work()).readiness!;
  assert.deepEqual(
    lost.effects.map(item => [item.action, item.state, item.reason]),
    [
      ['mark-ready', 'confirmed', 'READY_FROM_CURRENT_EVIDENCE'],
      ['convert-to-draft', 'confirmed', 'READINESS_LOST:MERGE_CONFLICT'],
    ],
  );
  assert.deepEqual([lost.internal, lost.flag.factory], ['not-ready', 'draft']);
  (remote.pullRequests![7] as Extract<PullRequestObservation, { kind: 'observed' }>).pullRequest.mergeable = true;
  await h.until(async () => (await h.work()).readiness!.effects.length === 3);
  const restored = (await h.work()).readiness!;
  assert.deepEqual([restored.effects.at(-1)!.action, restored.effects.at(-1)!.state, restored.internal], ['mark-ready', 'confirmed', 'ready']);
  const writes = h.calls('setDraft').length;
  remote.pullRequests![7] = {
    kind: 'unavailable',
    source: 'github-rest',
    observedAt: new Date().toISOString(),
    repository: 'acme/project',
    code: 'GITHUB_TRANSPORT_UNAVAILABLE',
    nextStep: 'x',
  };
  await h.cycle();
  await h.cycle();
  const transient = (await h.work()).readiness!;
  assert.deepEqual(
    [transient.internal, transient.flag.observed, h.calls('setDraft').length],
    ['unknown', 'ready', writes],
    'confirmation withdrawn, flag kept, no write',
  );
  h.setInstallation('reconciliation-required');
  remote.pullRequests![7] = observedPull({ draft: false });
  await h.cycle();
  assert.deepEqual(
    [(await h.work()).readiness!.internal, h.calls('setDraft').length],
    ['unknown', writes],
    'global reconciliation uncertainty: no conversion either way',
  );
});

test('ticket 39 AC2/AC3: a merge-blocking base rule never converts to ready; appearing after a Factory ready it is a confirmed loss (back to draft) with its reason', async t => {
  const rules = (update: boolean) => [
    { type: 'pull_request', ruleset: { id: 26435808, sourceType: 'Repository', source: 'acme/project' } },
    ...(update
      ? [
          {
            type: 'update',
            ruleset: { id: 26435808, sourceType: 'Repository', source: 'acme/project' },
            parameters: { kind: 'update', updateAllowsFetchAndMerge: false },
          },
        ]
      : []),
  ];
  const blocked = await world(t, { pullRequests: { 7: observedPull({ rules: rules(true) }) } });
  await blocked.cycle();
  await blocked.cycle();
  const never = (await blocked.work()).readiness!;
  assert.deepEqual(
    [never.internal, never.flag.factory, blocked.calls('setDraft').length],
    ['not-ready', 'draft', 0],
    'never ready over a merge path that needs a bypass',
  );
  assert.deepEqual(
    never.latest.reasons.map(item => [item.area, item.certainty, item.code, item.subject]),
    [['merge', 'confirmed', 'MERGE_BLOCKED_UPDATE_RESTRICTED', 'update@ruleset:26435808:Repository:acme/project']],
  );
  assert.match(never.nextStep, /update@ruleset:26435808:Repository:acme\/project \(UPDATE_RESTRICTED\)\. Operator: adjust the base protection/);
  assert.match((await blocked.work()).checks!.latest.nextStep, /Operator: adjust the base protection/);
  // Ready placed by the Factory, then the operator re-enables Restrict updates: confirmed loss, back to draft with the reason.
  const remote: Partial<Remote> = { pullRequests: { 7: observedPull({ rules: rules(false) }) } };
  const h = await world(t, remote);
  await h.cycle();
  assert.equal((await h.work()).readiness!.flag.factory, 'ready');
  remote.pullRequests![7] = observedPull({ draft: false, rules: rules(true) });
  await h.until(async () => (await h.work()).readiness!.effects.length === 2);
  const lost = (await h.work()).readiness!;
  assert.deepEqual(
    lost.effects.map(item => [item.action, item.state, item.reason]),
    [
      ['mark-ready', 'confirmed', 'READY_FROM_CURRENT_EVIDENCE'],
      ['convert-to-draft', 'confirmed', 'READINESS_LOST:MERGE_BLOCKED_UPDATE_RESTRICTED'],
    ],
  );
  assert.deepEqual([lost.internal, lost.flag.factory], ['not-ready', 'draft']);
  // A human ready over the Factory's draft while blocked: visible, never reverted.
  const g = await world(t, { pullRequests: { 7: observedPull({ draft: false, rules: rules(true) }) } });
  await g.cycle();
  assert.deepEqual([(await g.work()).readiness!.internal, (await g.work()).readiness!.humanReady !== null, g.calls('setDraft').length], ['not-ready', true, 0]);
});

test('requireBaseProtection: false: base rules the plan does not let the Factory read never hold readiness; with the requirement on, the PR stays in draft', async t => {
  const plan403 = () => {
    const pull = observedPull();
    const denied = { state: 'unknown' as const, code: 'GITHUB_ACCESS_DENIED', nextStep: 'Upgrade to GitHub Pro or make this repository public' };
    return { ...pull, rules: denied, final: { ...pull.final, rules: denied } };
  };
  const waived = await world(t, { pullRequests: { 7: plan403() } }, { requireBaseProtection: false });
  await waived.until(async () => (await waived.work()).readiness?.flag.factory === 'ready');
  const ready = await waived.work();
  assert.deepEqual(
    waived.calls('setDraft').map(call => (call.args as { draft: boolean }).draft),
    [false],
    'the published PR is taken out of draft',
  );
  assert.deepEqual(
    [ready.readiness!.internal, ready.checks!.latest.outcome, ready.checks!.latest.requiredSet],
    ['ready', 'satisfied', 'empty-without-base-rules'],
  );
  assert.ok(ready.checks!.latest.notes.includes('BASE_RULES_NOT_READ_BY_OPERATOR_DECISION'));
  const required = await world(t, { pullRequests: { 7: plan403() } });
  await required.cycle();
  await required.cycle();
  const held = await required.work();
  assert.deepEqual(
    [
      held.readiness?.internal,
      held.checks!.latest.outcome,
      held.checks!.latest.reasons.map(item => `${item.code}:${item.subject}`),
      required.calls('setDraft').length,
    ],
    ['unknown', 'indeterminate', ['REQUIREMENTS_UNKNOWN:rules'], 0],
    'an incomplete rules read is never a waiver: the PR stays in draft',
  );
});

test('AC5: a draft a person puts back is taken out of draft on the next cycle, with nothing to authorize; the ready flag alone certifies nothing', async t => {
  const remote: Partial<Remote> = { pullRequests: { 7: observedPull() } };
  const h = await world(t, remote);
  await h.cycle();
  remote.pullRequests![7] = observedPull({ draft: true });
  await h.until(async () => h.calls('setDraft').length === 2);
  const restored = (await h.work()).readiness!;
  assert.deepEqual(
    [h.calls('setDraft').length, restored.effects.map(item => [item.action, item.state, item.authorization]), restored.flag.factory, restored.internal],
    [
      2,
      [
        ['mark-ready', 'confirmed', null],
        ['mark-ready', 'confirmed', null],
      ],
      'ready',
      'ready',
    ],
  );
  assert.ok(!events(await h.work()).includes('readiness-human-flag'), 'a draft over the Factory ready is not a human flag');
  const receipt = await acceptReadinessAuthorization(h.session, {
    request_id: 'op-h',
    operation: 'authorize-readiness',
    work_id: h.id,
    reason: 'Restore ready.',
    origin: 'local-cli',
  });
  assert.deepEqual(receipt.kind === 'durable' ? [receipt.outcome, receipt.reason] : receipt, ['not-applied', 'NOTHING_TO_AUTHORIZE']);
  // A human ready over a Factory draft is visible, never certified and never reverted.
  const g = await world(t, { pullRequests: { 7: observedPull({ draft: false, mergeable: false }) } });
  await g.cycle();
  const ready = (await g.work()).readiness!;
  assert.deepEqual([ready.internal, ready.flag.observed, ready.humanReady !== null, g.calls('setDraft').length], ['not-ready', 'ready', true, 0]);
});

test('a ready a person put on the Factory draft stands until a Correction opens, then the PR goes back to draft for the Repair', async t => {
  const remote: Partial<Remote> = { pullRequests: { 7: observedPull({ draft: false, mergeable: false }) } };
  const h = await world(t, remote);
  await h.cycle();
  await h.cycle();
  assert.deepEqual([(await h.work()).readiness!.humanReady !== null, h.calls('setDraft').length], [true, 0], 'no Correction: the human ready stands');
  await h.session.commit(async tx => {
    const document = await tx.doc(works, h.id, null);
    document.work!.correction = { correctionId: 'c-1', reason: 'r', openedAt: new Date().toISOString(), consumed: false, trigger: 'human-feedback' };
  }, BACKGROUND_CONTEXT);
  await h.until(async () => h.calls('setDraft').length === 1);
  const converted = (await h.work()).readiness!;
  assert.deepEqual(
    h.calls('setDraft').map(call => (call.args as { draft: boolean }).draft),
    [true],
  );
  assert.deepEqual([converted.effects.map(item => [item.action, item.state]), converted.flag.observed], [[['convert-to-draft', 'confirmed']], 'draft']);
  assert.ok(converted.effects[0]!.reason.includes('CORRECTION_OPEN'), converted.effects[0]!.reason);
});

test('AC2/AC7 race: a change of requirements between the evaluation and the recheck invalidates it (recalculated next pass); a base tip advance alone does not', async t => {
  const remote: Partial<Remote> = { pullRequests: { 7: observedPull() } };
  const h = await world(t, remote);
  const readPullRequest = h.github.repository.readPullRequest;
  let reads = 0;
  h.github.repository.readPullRequest = async query => {
    reads++;
    // The second read of the first cycle is the recheck: a new not-check-related rule appeared meanwhile.
    if (reads === 2)
      remote.pullRequests![7] = observedPull({
        rules: [
          { type: 'pull_request', ruleset: { id: 1, sourceType: 'Repository', source: 'acme/project' } },
          { type: 'non_fast_forward', ruleset: { id: 2, sourceType: 'Repository', source: 'acme/project' } },
        ],
      });
    return readPullRequest(query);
  };
  await h.cycle();
  const invalidated = (await h.work()).readiness!;
  assert.deepEqual(
    [h.calls('setDraft').length, invalidated.latest.notes.includes('RECHECK_CHANGED_BASIS'), invalidated.effect],
    [0, true, null],
    'nothing converted on a changed basis',
  );
  await h.cycle();
  assert.equal(h.calls('setDraft').length, 1, 'recalculated and converted once the basis is stable');
  const g = await world(t, { pullRequests: { 7: observedPull() } });
  const base = g.github.repository.readPullRequest;
  let count = 0;
  g.github.repository.readPullRequest = async query => {
    count++;
    const result = await base(query);
    return count === 2 && result.kind === 'observed'
      ? { ...result, baseTip: { state: 'complete', value: 'f'.repeat(40) }, final: { ...result.final, baseTip: { state: 'complete', value: 'f'.repeat(40) } } }
      : result;
  };
  await g.cycle();
  assert.equal(g.calls('setDraft').length, 1, 'base advancing alone (loose): no invalidation, no review, no rebase');
});

test('review MED 1: a push between the recheck and the mutation: flag Factory-placed on an unverified head, internal readiness withdrawn, then back to draft', async t => {
  const remote: Partial<Remote> = { pullRequests: { 7: observedPull() } };
  const h = await world(t, remote);
  const setDraft = h.github.repository.setDraft;
  h.github.repository.setDraft = async (...args) => {
    // A human pushes right before the mutation lands (GitHub answers with the new headRefOid).
    remote.pullRequests![7] = observedPull({ headSha: 'e'.repeat(40) });
    return setDraft(...args);
  };
  await h.cycle();
  const placed = (await h.work()).readiness!;
  assert.deepEqual(
    [placed.effects[0]!.state, placed.effects[0]!.headMismatch, placed.flag.factory, placed.internal],
    ['confirmed', { evaluated: 'd'.repeat(40), observed: 'e'.repeat(40) }, 'ready', 'unknown'],
    'the flag is ours, readiness is not',
  );
  h.github.repository.setDraft = setDraft;
  await h.until(async () => (await h.work()).readiness!.effects.length === 2);
  const back = (await h.work()).readiness!;
  assert.deepEqual([back.effects[1]!.action, back.effects[1]!.state, back.internal], ['convert-to-draft', 'confirmed', 'not-ready']);
  assert.match(back.effects[1]!.reason, /HEAD_NOT_VERIFIED_CONTENT/);
});

test('review MED 2: an applied mutation contradicted by a lagging read stays pending (never not-applied, never a human ready) until the flag is observed', async t => {
  const remote: Partial<Remote> = { pullRequests: { 7: observedPull() } };
  const h = await world(t, remote);
  const read = h.github.repository.readPullRequest;
  let lag = true;
  h.github.repository.readPullRequest = async query => {
    const result = await read(query);
    // The observation right after the mutation still shows the old draft flag.
    if (lag && h.calls('setDraft').length === 1 && result.kind === 'observed') {
      lag = false;
      return { ...result, pullRequest: { ...result.pullRequest, draft: true } };
    }
    return result;
  };
  await h.cycle();
  const lagging = (await h.work()).readiness!;
  assert.deepEqual([lagging.effect?.state, lagging.effect?.contradictions, lagging.effects.length, lagging.humanReady], ['attempted', 1, 0, null]);
  await h.cycle();
  const settled = (await h.work()).readiness!;
  assert.deepEqual(
    [settled.effects.map(item => item.state), settled.humanReady, settled.flag.factory, h.calls('setDraft').length],
    [['confirmed'], null, 'ready', 1],
  );
});

test('review MED 5: a dependency now pending blocks the conversion, from the fresh read before the recheck', async t => {
  const remote: Partial<Remote> = { pullRequests: { 7: observedPull() }, issues: [remoteIssue(3, { blockedBy: [9] }), remoteIssue(9)] };
  const h = await world(t, remote);
  await h.cycle();
  const blocked = (await h.work()).readiness!;
  assert.equal(h.calls('setDraft').length, 0);
  assert.ok(
    blocked.latest.reasons.some(item => item.code === 'DEPENDENCIES_PENDING'),
    JSON.stringify(blocked.latest.reasons),
  );
});

test('review LOW: aborted after the intent and before sending: discovered as never sent, then ONE automatic re-evaluation converts it', async t => {
  const h = await world(t, { pullRequests: { 7: observedPull() } });
  const stop = new AbortController();
  const session = new Proxy(h.session, {
    get(target, name) {
      const value = Reflect.get(target, name) as unknown;
      if (typeof value !== 'function') return value;
      if (name !== 'commit') return (value as (...args: unknown[]) => unknown).bind(target);
      return async (...args: unknown[]) => {
        const result = await (value as (...a: unknown[]) => Promise<unknown>).apply(target, args);
        if (result && typeof result === 'object' && (result as { state?: string }).state === 'intended' && 'effectId' in result) stop.abort();
        return result;
      };
    },
  }) as Session;
  const desk = createReadinessDesk({
    session,
    readWorks: () => readWorks(h.session),
    installation: () => 'settled',
    clock: { monotonic: () => 1e9 },
    dependencies: dependencies(h.session),
    ticketAccess: githubTicketAccessOf(h.github.tracker),
    access: {
      tracker: h.github.tracker,
      repositories: [scope],
      sources: [{ tracker: 'github', repository: scope.repository, discover: true }],
      repository: h.github.repository,
    },
  });
  const tracker = createChecksTracker({
    session: h.session,
    access: {
      tracker: h.github.tracker,
      repository: h.github.repository,
      repositories: [scope],
      sources: [{ tracker: 'github', repository: scope.repository, discover: true }],
    },
    readWorks: () => readWorks(h.session),
    busy: () => false,
  });
  await tracker.pass(new AbortController().signal);
  await desk.pass(stop.signal);
  const intended = (await h.work()).readiness!.effect!;
  assert.deepEqual([intended.state, intended.sendingAt, h.calls('setDraft').length], ['intended', null, 0]);
  await h.desk.pass(new AbortController().signal);
  assert.deepEqual(
    (await h.work()).readiness!.effects.map(item => [item.state, item.neverSent]),
    [['not-applied', true]],
  );
  await h.cycle();
  const done = (await h.work()).readiness!;
  assert.deepEqual(
    [h.calls('setDraft').length, done.effects.map(item => item.state)],
    [1, ['not-applied', 'confirmed']],
    'one automatic re-evaluation, no operator needed',
  );
  assert.ok((await h.work()).history.some(item => item.event === 'readiness-not-applied' && /never-sent/.test(item.detail)));
});

test('a Work recorded with a pending human draft opens and has the PR taken out of draft on the next cycle', async t => {
  const remote: Partial<Remote> = { pullRequests: { 7: observedPull() } };
  const h = await world(t, remote);
  await h.cycle();
  remote.pullRequests![7] = observedPull({ draft: true });
  // As a release that respected a human draft recorded it: the human draft and an operator authorization not yet consumed.
  await h.session.commit(async tx => {
    const readiness = (await tx.doc(works, h.id, null)).work!.readiness! as unknown as Record<string, unknown>;
    readiness.humanDraft = { observedAt: new Date().toISOString(), headSha: null };
    readiness.authorization = {
      request_id: 'op-old',
      at: new Date().toISOString(),
      reason: 'Restore ready.',
      purpose: 'human-draft',
      binding: { kind: 'human-draft', pullRequest: 7, headSha: null, observedAt: new Date().toISOString() },
    };
  }, BACKGROUND_CONTEXT);
  await h.until(async () => h.calls('setDraft').length === 2);
  const restored = (await h.work()).readiness!;
  assert.deepEqual([h.calls('setDraft').length, restored.flag.factory, restored.effects.at(-1)!.authorization], [2, 'ready', null]);
  assert.equal('humanDraft' in restored, false, 'the legacy record is dropped');
  assert.equal(restored.authorization?.request_id, 'op-old', 'kept, so forgetting the Work still erases its text');
});

/** Seeds the declared gates of the Work's verified published content (its verification and the publication record carry them). */
async function seedVerifiedGates(h: Awaited<ReturnType<typeof world>>, gates: DeclaredGateResult[]) {
  await h.session.commit(async tx => {
    const document = await tx.doc(works, h.id, null);
    const work = document.work!;
    const execution = work.execution!;
    document.work = {
      ...work,
      execution: {
        ...execution,
        review: {
          ...execution.review!,
          verification: { ...execution.review!.verification!, gates: gates.map(gate => ({ ...gate, requiredCheck: null })) },
        },
      },
      publication: { ...work.publication!, verified: { ...work.publication!.verified!, gates } },
    };
  }, BACKGROUND_CONTEXT);
}

/** A new verified content of the Work (a later Execution) published on the same own PR, with its own declared gates. */
async function publishNewVerifiedContent(h: Awaited<ReturnType<typeof world>>, head: string, gates: DeclaredGateResult[]) {
  const basis = basisExecution('second-execution', head);
  basis.review!.verification!.gates = gates.map(gate => ({ ...gate, requiredCheck: null }));
  await h.session.commit(async tx => {
    const document = await tx.doc(works, h.id, null);
    const work = document.work!;
    const publication = work.publication!;
    document.work = {
      ...work,
      previousExecutions: [...work.previousExecutions, work.execution!],
      execution: basis,
      publication: {
        ...publication,
        state: 'published',
        basisExecutionId: 'second-execution',
        verified: {
          executionId: 'second-execution',
          head,
          contentSha256: head.slice(0, 1).repeat(64),
          verifiedAt: basis.review!.verification!.at,
          reviewedRound: 1,
          gates,
          requiredChecks: [],
        },
        description: { conformant: true, reasons: [] },
        linkedHeads: [...new Set([...(publication.linkedHeads ?? []), head])],
        pullRequest: { ...publication.pullRequest!, headSha: head },
      },
    };
  }, BACKGROUND_CONTEXT);
}

const labelWrites = (h: Awaited<ReturnType<typeof world>>) =>
  h.calls('setGateLabel').map(call => {
    const args = call.args as { label: string; present: boolean };
    return { label: args.label, present: args.present };
  });
const prLabels = (remote: Partial<Remote>) => (remote.pullRequests![7] as Extract<PullRequestObservation, { kind: 'observed' }>).pullRequest.labels;

test('a Work with test-ci declared failed becomes Ready, the PR has the label, and the label was put on before the mark-ready', async t => {
  const remote: Partial<Remote> = { pullRequests: { 7: observedPull() } };
  const h = await world(t, remote);
  await seedVerifiedGates(h, [{ id: 'test-ci', outcome: 'failed', reason: 'the release family fails on a dependency I cannot fix' }]);
  await h.cycle();
  const readiness = (await h.work()).readiness!;
  assert.deepEqual([readiness.internal, readiness.flag.factory, readiness.flag.observed], ['ready', 'ready', 'ready'], 'Ready for human review');
  assert.deepEqual(prLabels(remote), [gateNotPassedLabel], 'the warning label is on the PR');
  assert.deepEqual(labelWrites(h), [{ label: gateNotPassedLabel, present: true }]);
  assert.equal(h.calls('setDraft').length, 1, 'the exchange of draft for ready happened once');
  const methods = h.github.calls.map(call => call.method);
  assert.ok(methods.indexOf('setGateLabel') < methods.indexOf('setDraft'), 'the label was put on before the PR was marked ready');
});

test('a Work with test-ci declared not-run becomes Ready with the label', async t => {
  const remote: Partial<Remote> = { pullRequests: { 7: observedPull() } };
  const h = await world(t, remote);
  await seedVerifiedGates(h, [{ id: 'test-ci', outcome: 'not-run', reason: 'the scenario needs a browser the sandbox does not have' }]);
  await h.cycle();
  const readiness = (await h.work()).readiness!;
  assert.deepEqual([readiness.internal, readiness.flag.factory, readiness.flag.observed], ['ready', 'ready', 'ready'], 'Ready for human review');
  assert.deepEqual(prLabels(remote), [gateNotPassedLabel], 'a gate not run is not green: the PR has the label');
  assert.deepEqual(labelWrites(h), [{ label: gateNotPassedLabel, present: true }]);
  assert.equal(h.calls('setDraft').length, 1);
  const methods = h.github.calls.map(call => call.method);
  assert.ok(methods.indexOf('setGateLabel') < methods.indexOf('setDraft'), 'the label was put on before the PR was marked ready');
});

test('a Work with every declared gate passed becomes Ready without the label and without any label write', async t => {
  const remote: Partial<Remote> = { pullRequests: { 7: observedPull() } };
  const h = await world(t, remote);
  await seedVerifiedGates(h, [{ id: 'test-ci', outcome: 'passed', reason: null }]);
  await h.cycle();
  const readiness = (await h.work()).readiness!;
  assert.deepEqual(
    [readiness.internal, readiness.flag.factory, readiness.flag.observed, h.calls('setGateLabel').length, h.calls('setDraft').length],
    ['ready', 'ready', 'ready', 0, 1],
    'Ready without the warning label, and no label write at all',
  );
  assert.deepEqual(prLabels(remote), []);
});

test('a new verified content whose gates all passed takes the label off the PR, and the PR stays ready', async t => {
  const remote: Partial<Remote> = { pullRequests: { 7: observedPull() } };
  const h = await world(t, remote);
  await seedVerifiedGates(h, [{ id: 'test-ci', outcome: 'failed', reason: 'red' }]);
  await h.cycle();
  assert.deepEqual(prLabels(remote), [gateNotPassedLabel]);
  const newHead = 'e'.repeat(40);
  await publishNewVerifiedContent(h, newHead, [{ id: 'test-ci', outcome: 'passed', reason: null }]);
  remote.pullRequests![7] = observedPull({ headSha: newHead, draft: false, labels: [gateNotPassedLabel] });
  await h.until(async () => h.calls('setGateLabel').length === 2);
  const readiness = (await h.work()).readiness!;
  assert.deepEqual(
    [readiness.internal, readiness.flag.factory, readiness.flag.observed, h.calls('setDraft').length],
    ['ready', 'ready', 'ready', 1],
    'the PR stays ready: taking the label off is not a draft conversion',
  );
  assert.deepEqual(prLabels(remote), []);
  assert.deepEqual(labelWrites(h), [
    { label: gateNotPassedLabel, present: true },
    { label: gateNotPassedLabel, present: false },
  ]);
});

test('a label a person took off a ready PR comes back, and the PR never returns to draft', async t => {
  const remote: Partial<Remote> = { pullRequests: { 7: observedPull() } };
  const h = await world(t, remote);
  await seedVerifiedGates(h, [{ id: 'test-ci', outcome: 'failed', reason: 'red' }]);
  await h.cycle();
  assert.equal((remote.pullRequests![7] as Extract<PullRequestObservation, { kind: 'observed' }>).pullRequest.draft, false, 'ready');
  // A person takes the warning label off the open, ready PR.
  remote.pullRequests![7] = observedPull({ draft: false, labels: [] });
  await h.until(async () => h.calls('setGateLabel').length === 2);
  const readiness = (await h.work()).readiness!;
  assert.deepEqual(
    [readiness.internal, readiness.flag.factory, readiness.flag.observed, h.calls('setDraft').length],
    ['ready', 'ready', 'ready', 1],
    'the label comes back and the PR stays ready: no conversion back to draft',
  );
  assert.deepEqual(prLabels(remote), [gateNotPassedLabel]);
  assert.deepEqual(labelWrites(h), [
    { label: gateNotPassedLabel, present: true },
    { label: gateNotPassedLabel, present: true },
  ]);
});

test('a label write that did not conclude is tried again, and the PR is not marked ready before the label is in place', async t => {
  const remote: Partial<Remote> = { pullRequests: { 7: observedPull() }, gateLabels: ['unknown-not-applied', 'applied'] };
  const h = await world(t, remote);
  await seedVerifiedGates(h, [{ id: 'test-ci', outcome: 'not-run', reason: 'no runner in the guest' }]);
  await h.cycle();
  const first = (await h.work()).readiness!;
  assert.deepEqual(
    [h.calls('setGateLabel').length, h.calls('setDraft').length, first.flag.observed, first.gateLabelAttempt?.outcome],
    [1, 0, 'draft', 'unknown'],
    'the unknown label write is recorded; the PR stays in draft',
  );
  assert.deepEqual(prLabels(remote), [], 'the label is not on the PR yet');
  await h.cycle();
  const second = (await h.work()).readiness!;
  assert.deepEqual(
    [h.calls('setGateLabel').length, h.calls('setDraft').length, second.internal, second.flag.factory, second.flag.observed, second.gateLabelAttempt?.outcome],
    [2, 1, 'ready', 'ready', 'ready', 'applied'],
    'the next evaluation writes the label again and only then marks the PR ready',
  );
  assert.deepEqual(prLabels(remote), [gateNotPassedLabel]);
  assert.deepEqual(labelWrites(h), [
    { label: gateNotPassedLabel, present: true },
    { label: gateNotPassedLabel, present: true },
  ]);
  const methods = h.github.calls.map(call => call.method);
  assert.ok(methods.indexOf('setGateLabel') < methods.indexOf('setDraft'), 'the label write precedes the mark-ready conversion');
  assert.equal(events(await h.work()).filter(event => event === 'readiness-gate-label').length, 2, 'both label writes stay in the history');
});

test('a transient failure of the conversion is repeated by itself on the next pass and converts, without any Question', async t => {
  const h = await world(t, { pullRequests: { 7: observedPull() }, drafts: ['graphql-error', 'unknown-not-applied'] });
  await h.cycle();
  assert.deepEqual(await h.ask(), [], 'no Question while a repetition is due');
  assert.doesNotMatch((await h.work()).readiness!.nextStep, /authorize-readiness/);
  await h.cycle();
  await h.cycle();
  const ready = (await h.work()).readiness!;
  assert.deepEqual(
    [h.calls('setDraft').length, ready.effects.map(item => [item.state, item.attempt?.code, item.authorization]), ready.flag.factory],
    [
      3,
      [
        ['not-applied', 'GITHUB_GRAPHQL_ERROR', null],
        ['not-applied', 'GITHUB_TRANSPORT_UNAVAILABLE', null],
        ['confirmed', null, null],
      ],
      'ready',
    ],
    'two repetitions with no authorization, the second one applied',
  );
  assert.deepEqual(await h.ask(), []);
});

test('a transient failure that persists becomes the Question CONVERSION_NOT_APPLIED after the third repetition, and nothing is sent after it', async t => {
  const h = await world(t, { pullRequests: { 7: observedPull() }, drafts: ['graphql-error', 'graphql-error', 'graphql-error', 'graphql-error'] });
  for (let pass = 1; pass <= 3; pass++) {
    await h.cycle();
    assert.deepEqual([h.calls('setDraft').length, await h.ask()], [pass, []], `attempt ${pass}: repeated by itself, nothing asked`);
  }
  await h.cycle();
  const [asked] = await h.ask();
  assert.deepEqual([h.calls('setDraft').length, asked?.state], [4, 'open'], 'the first attempt and its 3 repetitions, then the Question');
  assert.match(asked!.content.question, /converting its pull request to ready for review was not applied/);
  assert.match((await h.work()).readiness!.nextStep, /authorize-readiness/);
  await h.cycle();
  await h.cycle();
  assert.equal(h.calls('setDraft').length, 4, 'no repetition after the third one without an authorization');
});

/** The details of the history's `readiness-not-applied` events. */
const notApplied = (work: Awaited<ReturnType<Awaited<ReturnType<typeof world>>['work']>>) =>
  work.history.flatMap(item => (item.event === 'readiness-not-applied' ? [item.detail] : []));

test("a typed GraphQL error asks at once; the history shows GitHub's message of a conversion that was not applied in one line, bounded and masked", async t => {
  const h = await world(t, { pullRequests: { 7: observedPull() }, drafts: ['known-failure'] });
  await h.cycle();
  assert.deepEqual([h.calls('setDraft').length, (await h.ask()).map(item => item.state)], [1, ['open']], 'FORBIDDEN is never repeated by itself');
  const forbidden = notApplied(await h.work());
  assert.equal(forbidden.length, 1);
  assert.match(forbidden[0]!, /:message=Resource not accessible by integration$/);
  const token = `ghs_${'A'.repeat(36)}`;
  const long = `Something went wrong\r\nwhile executing ${token} and Bearer ${'b'.repeat(20)} ${'x'.repeat(400)}`;
  const g = await world(t, { pullRequests: { 7: observedPull() }, drafts: ['graphql-error'], draftErrorMessage: long });
  await g.cycle();
  const [event] = notApplied(await g.work());
  const message = event!.split(':message=')[1]!;
  assert.equal(message.length, 300, 'cut at 300 characters');
  assert.ok(message.startsWith('Something went wrong while executing *** and Bearer *** x'), message);
  assert.doesNotMatch(event!, /[\r\n]|ghs_|b{20}/, 'one line, without the credentials');
  assert.equal((await g.work()).readiness!.effects[0]!.attempt!.message, long.slice(0, 512), "the attempt keeps GitHub's bounded message");
});

test('a transient failure of the return to draft is repeated by itself too', async t => {
  const remote: Partial<Remote> = { pullRequests: { 7: observedPull() }, drafts: ['applied', 'unknown-not-applied', 'graphql-error'] };
  const h = await world(t, remote);
  await h.cycle();
  assert.equal((await h.work()).readiness!.flag.factory, 'ready');
  remote.pullRequests![7] = observedPull({ draft: false, mergeable: false });
  await h.until(async () => (await h.work()).readiness!.flag.factory === 'draft');
  const back = (await h.work()).readiness!;
  assert.deepEqual(
    back.effects.filter(item => item.action === 'convert-to-draft').map(item => [item.state, item.authorization]),
    [
      ['not-applied', null],
      ['not-applied', null],
      ['confirmed', null],
    ],
  );
  assert.deepEqual(await h.ask(), []);
});

// Recovery of a Work stuck on a publication blocked because its ready pull request is out of draft: real Control + Pi Durable + temporary SQLite (checks, readiness, publication discovery and the
// Factory's Questions as they run together); GitHub, Sandbox and Workers doubled. The Work is published and marked ready by the Factory,
// then stopped and left as the controller of that day left it; the controller is started again over the same storage.
const stuckHead = 'd'.repeat(40);
const developer = { id: 501, login: 'operator-one', type: 'User' };
/** The checks observation of the own PR #4, kept in step with the pull request the discovery lists. */
function observeOwn(remote: Remote) {
  const listed = remote.pulls[3]![0]!;
  const observed = observedPull({ headSha: listed.headSha, recheckHead: listed.headSha, draft: listed.draft });
  observed.pullRequest = {
    ...observed.pullRequest,
    pullRequestId: 9004,
    nodeId: 'PR_node4',
    number: 4,
    url: 'https://github.com/acme/project/pull/4',
    headRef: listed.headRef,
  };
  (remote.pullRequests ??= {})[4] = observed;
}
async function stuckWork(t: { after(fn: () => Promise<void>): void }, failedOn: 'an earlier head' | 'the same basis') {
  const dir = await mkdtemp(join(tmpdir(), 'factory-readiness-recovery-'));
  const storagePath = join(dir, 'control.sqlite');
  const remote: Remote = { pulls: {}, issues: [remoteIssue(3)], comments: { 3: [] } };
  const github = githubDoubles(remote);
  // GitHub's own flag, as one fact: the conversion of the pull request is what the discovery lists too.
  const setDraft = github.repository.setDraft;
  github.repository.setDraft = async (...args) => {
    const result = await setDraft(...args);
    const read = remote.pullRequests?.[4];
    if (read?.kind === 'observed') remote.pulls[3]![0]!.draft = read.pullRequest.draft;
    return result;
  };
  const publish = (target: Remote, activation: Activation) => {
    publishOwn()(target, activation);
    observeOwn(target);
  };
  const execution = executionDoubles(remote, [
    { kind: 'implement', head: stuckHead },
    { kind: 'publish', publish, end: 'success' },
  ]);
  let current: { control: Control; stop: AbortController; running: Promise<unknown>; time: ReturnType<typeof manualClock> } | undefined;
  const start = async () => {
    const time = manualClock();
    const control = await openControl({
      storagePath,
      runtimeInventory: 'empty',
      execution: execution.ports,
      access: {
        tracker: github.tracker,
        repository: github.repository,
        repositories: [scope],
        sources: [{ tracker: 'github', repository: scope.repository, discover: true }],
        factoryApp: async () => app,
      },
      polling: { intervalSeconds: 60, clock: time.clock },
    });
    const stop = new AbortController();
    current = { control, stop, running: control.run(stop.signal), time };
  };
  const stop = async () => {
    current!.stop.abort();
    await current!.running;
  };
  t.after(async () => {
    if (current && !current.stop.signal.aborted) await stop();
    await rm(dir, { recursive: true, force: true });
  });
  const work = async () => ((await current!.control.inspect({ kind: 'list' })) as ListView).works[0] as WorkView;
  const questions = async () =>
    ((await current!.control.inspect({ kind: 'show', work_id: (await work()).work_id })) as Extract<ShowView, { kind: 'work' }>).questions.filter(
      item => item.stop,
    );
  const settle = (predicate: () => Promise<boolean>, label: string) =>
    untilHolds(
      label,
      async () => {
        if (await predicate()) return true;
        if (current!.time.isSleeping()) current!.time.advance();
        return false;
      },
      5,
    );
  await start();
  await settle(async () => (await work())?.readiness?.flag.factory === 'ready', 'published and marked ready by the Factory');
  const workId = (await work()).work_id;
  await stop();
  // As the controller of that day left it: the conversion back to draft not applied by a typed GraphQL error (never repeated by itself),
  // the Correction closed with its publication blocked because the pull request is out of draft and by a head not verified that is stale
  // (the discovery read the branch at an earlier head, before the verified one was pushed; the preservation gate then confirmed the verified
  // head on the own branch, and it is the pull request's head), and the two Questions asked.
  const store = await openStore(storagePath);
  await store.session.commit(async tx => {
    const stuck = (await tx.doc(works, workId, null)).work!;
    const at = new Date().toISOString();
    const readiness = stuck.readiness!;
    const earlierHead = 'c'.repeat(40);
    const failedBasis = { ...readiness.latest.basis, ...(failedOn === 'an earlier head' ? { headSha: earlierHead } : {}) };
    readiness.latest = {
      ...readiness.latest,
      decision: 'not-ready',
      reasons: [{ area: 'concurrency', certainty: 'confirmed', code: 'CORRECTION_OPEN' }],
      basis: failedBasis,
    };
    readiness.effects.push({
      effectId: 'conversion-not-applied',
      action: 'convert-to-draft',
      reason: 'READINESS_LOST:CORRECTION_OPEN',
      basis: failedBasis,
      intendedAt: at,
      state: 'not-applied',
      authorization: null,
      sendingAt: at,
      attempt: { at, outcome: 'known-failure', code: 'GITHUB_GRAPHQL_FORBIDDEN', revocation: 'confirmed', headSha: null },
      observation: { at, draft: false, headSha: failedBasis.headSha, code: null },
      settledAt: at,
      contradictions: 0,
      neverSent: false,
      headMismatch: null,
    });
    stuck.correction = null;
    const publication = stuck.publication!;
    const reasons = ['PUBLISHED_HEAD_NOT_VERIFIED', 'PULL_REQUEST_NOT_DRAFT'];
    const read = {
      at,
      observedAt: at,
      trigger: 'verified' as const,
      outcome: 'blocked' as const,
      reasons,
      branch: { state: 'present' as const, sha: earlierHead },
      candidates: [],
    };
    Object.assign(publication, { state: 'blocked', reasons, nextStep: 'blocked', updatedAt: at, discoveries: [...publication.discoveries, read] });
    assert.equal(publication.verified?.head, stuckHead);
    stuck.preservation = {
      commit: stuckHead,
      branch: publication.branch,
      confirmedAt: at,
      executionId: 'preserved',
      boot: 'boot-1',
      occasion: 'boot-end',
      heads: [earlierHead, stuckHead],
    };
    stuck.impediments.push(impediment({ code: 'PUBLICATION_BLOCKED', scope: 'work', since: at, nextStep: 'blocked' }));
  }, BACKGROUND_CONTEXT);
  await settleFactoryQuestions(
    store.session,
    () => readWorks(store.session),
    () => undefined,
    () => {},
  );
  const asked = (await readQuestions(store.session, (await readWork(store.session, workId))!)).map(item => [item.stop?.code, item.state]);
  await store.close();
  assert.deepEqual(asked, [
    ['PUBLICATION_BLOCKED', 'open'],
    ['CONVERSION_NOT_APPLIED', 'open'],
  ]);
  assert.equal(remote.pulls[3]![0]!.draft, false, 'the pull request is ready, as the Factory left it');
  await start();
  const conversions = () => github.calls.filter(call => call.method === 'setDraft').map(call => (call.args as { draft: boolean }).draft);
  const answer = (questionId: string, word: string) => remote.comments![3]!.push(comment(`/factory answer ${questionId} ${word}`, developer));
  const cycles = async (n: number) => {
    for (let i = 0; i < n; i++) {
      current!.time.advance();
      await current!.time.sleeping();
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  };
  return { work, questions, settle, cycles, conversions, answer, remote };
}
/** The Work left the impasse: back to draft by the Factory, the publication read again and linked, both Questions withdrawn. */
async function assertRecovered(h: Awaited<ReturnType<typeof stuckWork>>) {
  const work = await h.work();
  assert.deepEqual(h.conversions().slice(0, 2), [false, true], 'marked ready, then back to draft by the Factory, never by a person');
  assert.deepEqual(
    work.readiness!.effects.filter(item => item.action === 'convert-to-draft').map(item => item.state),
    ['not-applied', 'confirmed'],
  );
  const requested = work.history.find(item => item.event === 'publication-reevaluation-requested');
  const reevaluated = work.history.find(item => item.event === 'publication-reevaluated');
  assert.equal(requested?.origin, 'controller-readiness');
  assert.match(reevaluated && 'detail' in reevaluated ? reevaluated.detail : '', /:accepted:linked$/);
  assert.deepEqual([work.publication!.state, work.impediments.map(item => item.code)], ['published', []]);
}

test('a Work whose closed Correction left its publication blocked because its ready pull request is out of draft and by a stale head not verified leaves the impasse without a manual conversion', async t => {
  const h = await stuckWork(t, 'an earlier head');
  await h.settle(
    async () => (await h.work()).publication?.state === 'published' && (await h.questions()).every(item => item.state === 'withdrawn'),
    'recovered',
  );
  await assertRecovered(h);
  assert.deepEqual(
    (await h.questions()).map(item => [item.stop!.code, item.state]),
    [
      ['PUBLICATION_BLOCKED', 'withdrawn'],
      ['CONVERSION_NOT_APPLIED', 'withdrawn'],
    ],
  );
});

test('such a Work whose conversion failed on the same basis by an error never repeated by itself waits for the decision; continue on the conversion Question unblocks it', async t => {
  const h = await stuckWork(t, 'the same basis');
  await h.settle(async () => (await h.questions()).every(item => item.publication.state === 'published'), 'the Questions are on the Ticket');
  await h.cycles(3);
  assert.deepEqual([h.conversions(), (await h.work()).publication!.state], [[false], 'blocked'], 'never repeated without the decision');
  assert.match((await h.work()).readiness!.nextStep, /authorize-readiness/, 'the readiness pass read the Work and waits for the decision');
  const conversion = (await h.questions()).find(item => item.stop!.code === 'CONVERSION_NOT_APPLIED')!;
  h.answer(conversion.questionId, 'continue');
  await h.settle(async () => (await h.work()).publication?.state === 'published', 'recovered');
  await assertRecovered(h);
  assert.deepEqual(
    (await h.questions()).map(item => [item.stop!.code, item.state, item.stop!.decision]),
    [
      ['PUBLICATION_BLOCKED', 'withdrawn', null],
      ['CONVERSION_NOT_APPLIED', 'answered', 'continue'],
    ],
  );
});

test('a Hold occupying the Slot puts EXECUTION_HELD in the readiness instead of RECOVERY_PENDING, keeping ACTIVITY_UNSETTLED', async t => {
  const h = await world(t, { pullRequests: { 7: observedPull() } });
  const since = '2026-11-15T10:00:00.000Z';
  const held = {
    ...basisExecution('e-held'),
    state: 'held' as const,
    end: null,
    slot: { held: true, capacity: 1, reservedAt: since, releasedAt: null },
    held: {
      code: 'START_SANDBOX_START_UNCONFIRMED',
      phase: 'prepared' as const,
      at: since,
      nextStep: unconfirmedStartNextStep,
    },
  };
  await h.session.commit(async tx => {
    const document = await tx.doc(works, h.id, null);
    document.work!.previousExecutions = [basisExecution()];
    document.work!.execution = held as never;
    document.work!.pendingRecovery = { reason: 'self-recovery:unexpected-failure', requestedAt: since };
  }, BACKGROUND_CONTEXT);
  await h.cycle();
  const readiness = (await h.work()).readiness!;
  assert.deepEqual(
    readiness.latest.reasons.filter(item => item.area === 'concurrency').map(item => `${item.certainty}:${item.code}${item.subject ? `:${item.subject}` : ''}`),
    ['confirmed:ACTIVITY_UNSETTLED:e-held', 'confirmed:EXECUTION_HELD'],
  );
  assert.equal(readiness.internal, 'not-ready');
});
