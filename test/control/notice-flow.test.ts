import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { untilHolds } from '../runner/budget.js';
import { openControl } from '../../src/control/index.js';
import type { Control, ListView, WorkView } from '../../src/control/types.js';
import { declaredEnvironment, declaredEnvironmentSha256, githubDoubles, manualClock, remoteIssue, scope, withoutClaims, type Remote } from './doubles.js';
import { recoveryDoubles, workerWritesSettled } from './recovery-doubles.js';

// Flow level: real Control (poller, question desk, dispatcher, Pi Durable + SQLite) over the GitHub tracker double and the file-backed Sandbox
// host double. Not evidence of real GitHub comments or of a VM.
type Refusal = { status: 'failure'; code: string };

async function harness(t: { after(fn: () => Promise<void>): void }, remote: Remote, refusals: Refusal[] = []) {
  const dir = await mkdtemp(join(tmpdir(), 'factory-notice-flow-'));
  const github = githubDoubles(remote);
  const doubles = recoveryDoubles(dir, [], { world: remote, startRefusal: () => refusals.shift() });
  let current!: { control: Control; stop: AbortController; running: Promise<unknown>; time: ReturnType<typeof manualClock> };
  async function open() {
    const time = manualClock();
    const control = await openControl({
      storagePath: join(dir, 'control.sqlite'),
      runtimeInventory: 'empty',
      execution: doubles.ports,
      access: {
        tracker: github.tracker,
        repository: github.repository,
        repositories: [scope],
        sources: [{ tracker: 'github', repository: scope.repository, discover: true }],
      },
      polling: { intervalSeconds: 60, clock: time.clock },
    });
    const stop = new AbortController();
    current = { control, stop, running: control.run(stop.signal), time };
    await time.sleeping();
  }
  await open();
  // `after` hooks run in the order they were added: the directory goes only once the controller writing in it has stopped.
  t.after(async () => {
    current.stop.abort();
    await current.running;
    await workerWritesSettled(dir);
    await rm(dir, { recursive: true, force: true });
  });
  const work = async () => ((await current.control.inspect({ kind: 'list' })) as ListView).works[0] as WorkView;
  const cycle = async () => {
    current.time.advance();
    await current.time.sleeping();
  };
  const until = (predicate: () => Promise<boolean>, label: string) =>
    untilHolds(
      label,
      async () => {
        if (await predicate()) return true;
        if (current.time.isSleeping()) current.time.advance();
        return false;
      },
      5,
    );
  return {
    work,
    cycle,
    until,
    async restart() {
      current.stop.abort();
      await current.running;
      await open();
    },
    jumpCalendar: doubles.jumpCalendar,
    notices: () => (remote.comments?.[3] ?? []).filter(item => item.body.startsWith('<!-- software-factory:notice:')),
    posts: () => withoutClaims(github.calls).filter(call => call.method === 'postComment'),
  };
}
const published = (work: WorkView, code: string) => work.notices?.some(item => item.code === code && item.publication.state === 'published') ?? false;

test('a Work without its environment declaration gets one Notice on its Ticket, discovered after an unknown outcome and never repeated', async t => {
  const remote: Remote = { pulls: {}, issues: [remoteIssue(3)], environment: { kind: 'missing', commit: 'b'.repeat(40) }, postOutcomes: ['unknown-created'] };
  const h = await harness(t, remote);
  await h.until(async () => published(await h.work(), 'ENVIRONMENT_NOT_DECLARED'), 'the Notice is discovered after the unknown outcome');
  const [notice] = h.notices();
  assert.match(notice!.body, /has no `\.factory\/Dockerfile` on `main`/);
  assert.match(notice!.body, /Who resolves it: you, on GitHub\./);
  assert.doesNotMatch(notice!.body, /\bfactory (new|resume|cancel)\b|\/factory/, 'only an act on GitHub is named');

  // The next cycles and a restart of the controller derive the same Impediment and publish nothing more.
  await h.cycle();
  await h.restart();
  await h.cycle();
  assert.equal(h.notices().length, 1);
  assert.equal(h.posts().length, 1, 'the unknown outcome is discovered, never posted again');

  // The declaration is committed: the Impediment leaves, nothing is published for it and the Work starts.
  remote.environment = { kind: 'declared', commit: 'c'.repeat(40), sha256: declaredEnvironmentSha256, declaration: declaredEnvironment };
  await h.until(async () => (await h.work()).execution !== null, 'the Work starts');
  await h.cycle();
  assert.equal(h.notices().length, 1);
});

test('a Notice whose Impediment left before it could be sent is withdrawn, never sent, and the Impediment coming back is told', async t => {
  const missing = { kind: 'missing' as const, commit: 'b'.repeat(40) };
  const remote: Remote = { pulls: {}, issues: [remoteIssue(3)], environment: missing, postOutcomes: ['failed'] };
  const h = await harness(t, remote);
  await h.until(async () => (await h.work()).notices?.[0]?.publication.state === 'failed', 'the first POST failed');
  remote.environment = { kind: 'invalid', commit: 'c'.repeat(40), sha256: '1'.repeat(64), errors: [{ path: '.factory/Dockerfile', message: 'required' }] };
  await h.until(async () => published(await h.work(), 'ENVIRONMENT_DECLARATION_INVALID'), 'the invalid declaration is told');
  assert.equal((await h.work()).notices?.[0]?.publication.state, 'withdrawn');
  assert.equal(h.notices().length, 1, 'the withdrawn Notice was never sent');

  // The file is removed again: the withdrawn Notice told nothing, so the missing declaration is told now.
  remote.environment = missing;
  await h.until(async () => published(await h.work(), 'ENVIRONMENT_NOT_DECLARED'), 'the missing declaration is told');
  assert.deepEqual(
    h.notices().map(item => /has no|is invalid/.exec(item.body)?.[0]),
    ['is invalid', 'has no'],
  );
});

test("a Notice GitHub's rate limit refused waits the window and is published after it, however many windows pass", async t => {
  // Six refusals in a row: more than the bound of known failures, which a rate limit never counts against.
  const missing = { kind: 'missing' as const, commit: 'b'.repeat(40) };
  const remote: Remote = { pulls: {}, issues: [remoteIssue(3)], environment: missing, postOutcomes: Array.from({ length: 6 }, () => 'rate-limited' as const) };
  const h = await harness(t, remote);
  await h.until(async () => (await h.work()).notices?.[0]?.publication.state === 'failed', 'the first POST was refused');
  await h.cycle();
  await h.cycle();
  assert.equal(h.posts().length, 1, 'nothing is sent again inside the window');
  for (let window = 2; window <= 7; window++) {
    h.jumpCalendar(120000);
    await h.until(async () => h.posts().length === window, `POST ${window} after window ${window - 1}`);
  }
  await h.until(async () => published(await h.work(), 'ENVIRONMENT_NOT_DECLARED'), 'the Notice is published');
  assert.equal((await h.work()).notices?.[0]?.publication.failures, 0, 'no refusal counted against the bound');
  assert.equal(h.notices().length, 1);
});

test('a start refused because the configuration changed the prepared environment is noticed as the operator’s, with the label as the way out', async t => {
  const remote: Remote = { pulls: {}, issues: [remoteIssue(3)] };
  const h = await harness(t, remote, [{ status: 'failure', code: 'ENVIRONMENT_CONFIGURATION_MISMATCH' }]);
  await h.until(async () => published(await h.work(), 'RECOVERY_BLOCKED'), 'the operator’s Notice is published');
  const [notice] = h.notices();
  assert.match(notice!.body, /its start was refused with `START_ENVIRONMENT_CONFIGURATION_MISMATCH`/);
  assert.match(notice!.body, /Who resolves it: the operator of the Software Factory installation\./);
  assert.match(notice!.body, /Removing the label `ready-for-agent` from this issue cancels the Work\.$/);
  assert.doesNotMatch(notice!.body, /\bfactory (new|resume|cancel)\b|\/factory/);
  assert.deepEqual(
    h.posts().map(call => (call.args as { number: number }).number),
    [3],
    'the Notice goes to the Ticket',
  );
});
