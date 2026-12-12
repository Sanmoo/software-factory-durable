import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openControl } from '../../src/control/index.js';
import type { ConfiguredRepository, Control, ListView, ShowView, WorkView } from '../../src/control/types.js';
import { comment, githubDoubles, manualClock, remoteIssue, scope, type Remote } from './doubles.js';
import { app, executionDoubles, publishOwn, publishWithVisualEvidence, pushAs, type Activation, type Script } from './publication-doubles.js';
import { untilHolds } from '../runner/budget.js';

// Flow level: real Control + Pi Durable + temporary SQLite with the real review rounds; GitHub, Sandbox, Workers and credentials doubled.
// A publication stop is asked about on the Ticket and the developer's `continue` decides it. Not evidence of a real VM, worker or GitHub.
const developer = { id: 501, login: 'operator-one', type: 'User' };

async function harness(t: { after(fn: () => Promise<void>): void }, scripts: Script[], initial: Partial<Remote> = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'factory-publication-question-'));
  const remote: Remote = { pulls: {}, issues: [remoteIssue(3)], comments: { 3: [] }, ...initial };
  const github = githubDoubles(remote);
  const execution = executionDoubles(remote, scripts);
  // The calendar of the persisted recovery waits, moved forward while the test waits.
  let calendarOffset = 0;
  execution.ports.calendar = { now: () => Date.now() + calendarOffset };
  const storagePath = join(dir, 'control.sqlite');
  let current: { control: Control; stop: AbortController; running: Promise<unknown>; time: ReturnType<typeof manualClock> };
  // Opens the controller over the same durable state with the configuration in force for the repository.
  async function open(repository: ConfiguredRepository) {
    const time = manualClock();
    const control = await openControl({
      storagePath,
      runtimeInventory: 'empty',
      execution: execution.ports,
      access: {
        tracker: github.tracker,
        repository: github.repository,
        repositories: [{ ...repository, recoveryLimit: 0 }],
        sources: [{ tracker: 'github', repository: scope.repository, discover: true }],
        factoryApp: async () => app,
      },
      polling: { intervalSeconds: 60, clock: time.clock },
    });
    const stop = new AbortController();
    current = { control, stop, running: control.run(stop.signal), time };
  }
  await open(scope);
  /** Stops the controller and starts it again with a changed configuration of the repository (no hot reload). */
  const restart = async (repository: ConfiguredRepository) => {
    current.stop.abort();
    await current.running;
    await open(repository);
  };
  // `after` hooks run in the order they were added: the directory goes only once the controller writing in it has stopped.
  t.after(async () => {
    current.stop.abort();
    await current.running;
    await rm(dir, { recursive: true, force: true });
  });
  const work = async () => ((await current.control.inspect({ kind: 'list' })) as ListView).works[0] as WorkView;
  const questions = async () => {
    const listed = await work();
    if (!listed) return [];
    return ((await current.control.inspect({ kind: 'show', work_id: listed.work_id })) as Extract<ShowView, { kind: 'work' }>).questions.filter(
      item => item.stop,
    );
  };
  const settle = (predicate: () => Promise<boolean>, label: string) =>
    untilHolds(
      label,
      async () => {
        if (await predicate()) return true;
        if (current.time.isSleeping()) current.time.advance();
        calendarOffset += 60000;
        return false;
      },
      5,
    );
  const asked = async (code: string) => {
    await settle(async () => (await questions()).some(item => item.stop!.code === code && item.publication.state === 'published'), `asked about ${code}`);
    const question = (await questions()).find(item => item.stop!.code === code)!;
    const posted = remote.comments![3]!.find(item => item.body.includes(`software-factory:question:${question.questionId}`))!.body;
    return { question, posted };
  };
  const answer = (questionId: string, word: string) => remote.comments![3]!.push(comment(`/factory answer ${questionId} ${word}`, developer));
  const activations = () => execution.calls.filter(call => call.kind === 'activate').length;
  const phases = () => execution.calls.filter(call => call.kind === 'activate').map(call => (call.detail as Activation).phaseId);
  return { remote, github, work, questions, settle, asked, answer, activations, phases, restart };
}

test('a publication in the boot that left nothing on GitHub is refused by the gate, lost with the boot and asked about; continue reads the remote again and, still undecided, brings the Work back as a recovery that publishes', async t => {
  const nothing: Script = { kind: 'publish', publish: () => {}, end: 'success' };
  // The implementation, its publication in the boot and the two corrections of the gate's refusals publish nothing; the recovery publishes.
  const h = await harness(t, [
    { kind: 'implement', head: 'd'.repeat(40) },
    nothing,
    nothing,
    nothing,
    { kind: 'implement', head: 'e'.repeat(40) },
    { kind: 'publish', publish: publishOwn(), end: 'success' },
  ]);
  const { question, posted } = await h.asked('PUBLICATION_BLOCKED');
  assert.match(posted, /its publication could not be decided \(PUBLICATION_OUTCOME_UNCONFIRMED, REMOTE_BRANCH_ABSENT\)/);
  assert.match(posted, /if that read does not decide either, the Work comes back in a new Execution/);
  assert.doesNotMatch(posted, /factory reevaluate-publication/);
  let work = await h.work();
  // The unpublished HEAD is refused three times in a row (two corrections in the same boot), and the boot ends as a loss.
  const lost = [...work.previousExecutions, work.execution!][0]!;
  assert.deepEqual(
    [lost.preservationGate!.attempts.map(item => [item.outcome, item.code]), lost.end?.code],
    [Array(3).fill(['refused', 'HEAD_NOT_PUBLISHED']), 'PRESERVATION_GATE_REFUSED'],
  );
  assert.deepEqual(
    [h.phases(), h.remote.refs ?? {}, h.remote.pulls],
    [['builder-initial', 'builder-publication', 'builder-preservation', 'builder-preservation'], {}, {}],
    'nothing reached GitHub',
  );
  h.answer(question.questionId, 'continue');
  await h.settle(async () => (await h.work()).publication?.state === 'published', 'published by the recovery');
  work = await h.work();
  assert.deepEqual(
    [work.publication!.linkedHeads, work.impediments, work.budget!.recoveries.granted, h.phases().slice(4)],
    [['e'.repeat(40)], [], 1, ['builder-recovery', 'builder-publication']],
    'the read decided nothing, so one recovery implemented and published again in its boot, granted by the same answer',
  );
  const reevaluated = work.history.find(item => item.event === 'publication-reevaluated');
  assert.match(reevaluated && 'detail' in reevaluated ? reevaluated.detail : '', new RegExp(`^factory-question-${question.questionId}:still-blocked:`));
  assert.deepEqual(
    (await h.questions()).map(item => [item.state, item.stop!.decision]),
    [['answered', 'continue']],
  );
});

test('a publication session that did more than publish is asked about with what it did; continue reads the remote again and decides from it', async t => {
  const h = await harness(t, [
    { kind: 'implement', head: 'd'.repeat(40) },
    { kind: 'publish', publish: publishOwn({ draft: false }), end: 'success' },
  ]);
  const { question, posted } = await h.asked('GUEST_EFFECT_OUT_OF_SCOPE');
  assert.match(posted, /its publication session did more than publish: PULL_REQUEST_NOT_DRAFT/);
  assert.deepEqual(
    (await h.questions()).map(item => item.stop!.code),
    ['GUEST_EFFECT_OUT_OF_SCOPE'],
    'one Question for the block',
  );
  // The developer puts the pull request back to draft on GitHub, then answers.
  h.remote.pulls[3]![0]!.draft = true;
  h.answer(question.questionId, 'continue');
  await h.settle(async () => (await h.work()).publication?.state === 'published', 'linked after the read');
  const work = await h.work();
  assert.deepEqual(
    [work.publication!.reevaluation!.state, work.publication!.reevaluation!.outcome, work.impediments, h.activations()],
    ['accepted', 'linked', [], 2],
    'nothing is published again',
  );
});

const head = 'd'.repeat(40);
test("a protection of the branch `base` GitHub's plan does not offer blocks the publication with the Operator's act; continue after the Operator's act reads the repository again and publishes", async t => {
  const h = await harness(
    t,
    [
      // The verified commit reaches the Work branch in its boot, so the boot ends with the publication blocked.
      { kind: 'implement', head, during: (remote, activation) => pushAs(remote, /branch=(\S+)/.exec(activation.prompt)![1]!, head, app) },
      { kind: 'publish', publish: publishOwn(), end: 'success' },
    ],
    { refs: { main: 'b'.repeat(40) }, baseProtection: { state: 'unavailable-on-plan', code: 'BASE_PROTECTION_UNAVAILABLE_ON_PLAN' } },
  );
  const { question, posted } = await h.asked('PUBLICATION_BLOCKED');
  assert.match(posted, /GitHub does not offer, on the plan of acme\/project, the protection of the branch `base`/);
  assert.match(posted, /The Operator sets `requireBaseProtection: false` in the `repositories\[\]` entry of acme\/project and restarts the controller/);
  let work = await h.work();
  assert.deepEqual(
    [work.publication!.state, work.publication!.reasons, h.remote.pulls],
    ['blocked', ['BASE_PROTECTION_NOT_VERIFIED:BASE_PROTECTION_UNAVAILABLE_ON_PLAN'], {}],
    'blocked, never read again by itself as an incomplete read would be',
  );
  // The Operator's act: the requirement is turned off for this repository and the controller restarted (no hot reload).
  await h.restart({ ...scope, requireBaseProtection: false });
  const before = h.github.calls.length;
  h.answer(question.questionId, 'continue');
  await h.settle(async () => (await h.work()).publication?.state === 'published', 'published after the read');
  work = await h.work();
  assert.deepEqual([work.impediments, h.remote.pulls[3]?.length], [[], 1]);
  const reads = h.github.calls.slice(before).filter(call => call.method === 'findPublication');
  assert.ok(reads.length > 0, 'the repository is read again');
  assert.ok(
    reads.every(call => (call.args as { base?: string }).base === undefined),
    'the protection of the branch `base` is no longer read',
  );
  assert.deepEqual(
    (await h.questions()).map(item => [item.state, item.stop!.decision]),
    [['answered', 'continue']],
  );
});

test('Visual evidence: the Description gate refuses a body whose evidence link points outside the evidence commit; three refusals ask the Question of today, and continue publishes again with the body corrected', async t => {
  const h = await harness(t, [
    { kind: 'implement', head },
    { kind: 'publish', publish: publishWithVisualEvidence(['screen.png'], { linked: 'e'.repeat(40) }), end: 'success' },
    // The two corrections of the boot do not fix the link, so the third refusal blocks the publication and asks.
    { kind: 'describe', edit: () => {}, end: 'success' },
    { kind: 'describe', edit: () => {}, end: 'success' },
    // The recovery's Builder implements again and its publication rewrites the body with the link the evidence command printed.
    { kind: 'implement', head: 'f'.repeat(40) },
    { kind: 'publish', publish: publishWithVisualEvidence(['screen.png']), end: 'success' },
  ]);
  const { question } = await h.asked('PUBLICATION_BLOCKED');
  let work = await h.work();
  assert.deepEqual([work.publication!.state, work.publication!.reasons], ['blocked', ['DESCRIPTION_NONCONFORMANT:VISUAL_EVIDENCE_LINK_OUTSIDE_COMMIT']]);
  assert.deepEqual(
    work.execution!.inBootPublication!.descriptionGate!.attempts.map(item => [item.reasons, item.correction?.status]),
    [
      [['VISUAL_EVIDENCE_LINK_OUTSIDE_COMMIT'], 'completed'],
      [['VISUAL_EVIDENCE_LINK_OUTSIDE_COMMIT'], 'completed'],
      [['VISUAL_EVIDENCE_LINK_OUTSIDE_COMMIT'], undefined],
    ],
    'each refusal is the Work event of the boot, and the third one blocks instead of correcting',
  );
  h.answer(question.questionId, 'continue');
  await h.settle(async () => (await h.work()).readiness?.flag.observed === 'ready', 'ready for human review');
  work = await h.work();
  assert.deepEqual(
    [work.publication!.state, work.publication!.description, work.impediments, work.budget!.recoveries.granted, h.phases().slice(4)],
    ['published', { conformant: true, reasons: [] }, [], 1, ['builder-continuation', 'builder-publication']],
    'the read decided the same defect, so one recovery published again with the body corrected',
  );
  assert.ok(h.remote.pulls[3]![0]!.body!.includes(`/raw/${'c'.repeat(40)}/screen.png`));
});
