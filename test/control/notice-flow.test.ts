import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { untilHolds } from '../runner/budget.js';
import { openControl } from '../../src/control/index.js';
import type { Control, ListView, WorkView } from '../../src/control/types.js';
import { githubDoubles, manualClock, remoteIssue, scope, type Remote } from './doubles.js';
import { recoveryDoubles } from './recovery-doubles.js';

// Flow level: real Control (poller, question desk, dispatcher, Pi Durable + SQLite) with the file-backed Sandbox host double, whose boot is
// refused once. Doubled: Sandbox host, Builder, credentials, GitHub. Not evidence of real GitHub comments or of a VM.
async function harness(t: { after(fn: () => Promise<void>): void }, remote: Remote) {
  const dir = await mkdtemp(join(tmpdir(), 'factory-notice-flow-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const github = githubDoubles(remote);
  const refusals = [{ status: 'failure' as const, code: 'PRESERVED_DISK_CHECK_REQUIRED' }];
  const doubles = recoveryDoubles(dir, [], { startRefusal: () => refusals.shift() });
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
  async function restart() {
    current.stop.abort();
    await current.running;
    await open();
  }
  await open();
  t.after(async () => {
    current.stop.abort();
    await current.running;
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
  const notices = () => (remote.comments?.[3] ?? []).filter(item => item.body.startsWith('<!-- software-factory:notice:'));
  const posts = () => github.calls.filter(call => call.method === 'postComment');
  return { work, cycle, until, restart, notices, posts };
}

test('each Impediment someone must resolve is noticed once on the Ticket: the operator’s without a command, the developer’s with its next step', async t => {
  const remote: Remote = { pulls: {}, issues: [remoteIssue(3)] };
  const h = await harness(t, remote);
  await h.until(async () => h.notices().length === 1, 'the refused boot is noticed');
  const [operator] = h.notices();
  assert.match(operator!.body, /`RECOVERY_BLOCKED`/);
  assert.match(operator!.body, /waiting for the installation/);
  assert.doesNotMatch(operator!.body, /factory (resume|cancel)|\/factory/, 'no command is offered to the developer');
  assert.equal(
    h.notices().some(item => /DEPENDENC|ENVIRONMENT_NOT_EVALUATED/.test(item.body)),
    false,
    'the waits the factory resolves by itself are never noticed',
  );

  // The next cycles and a restart re-derive the same Impediment and publish nothing more.
  await h.cycle();
  await h.cycle();
  await h.restart();
  await h.cycle();
  assert.equal(h.notices().length, 1, 'one Notice per Impediment');

  // Removing the label stops the Work for the developer; the Notice says what to do next. Its outcome is unknown: it is discovered, not posted again.
  remote.postOutcomes = ['unknown-created'];
  remote.issues[0]!.labels = [];
  await h.until(
    async () => (await h.work()).notices?.some(item => item.code === 'AUTHORIZATION_WITHDRAWN' && item.publication.state === 'published') ?? false,
    'withdrawal noticed',
  );
  await h.cycle();
  assert.equal(h.notices().length, 2);
  const developer = h.notices()[1]!;
  assert.match(developer.body, /`AUTHORIZATION_WITHDRAWN`/);
  assert.match(developer.body, /So far: 1 Execution; no pull request yet\./);
  assert.match(developer.body, /Next step:\n\n```\n/);
  assert.deepEqual(
    h.posts().map(call => (call.args as { number: number }).number),
    [3, 3],
    'Notices go to the Ticket, each sent once',
  );
});
