import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { untilHolds } from '../runner/budget.js';
import { openControl } from './flow-storage.js';
import type { Control, ControlInput, ControlReceipt, ListView, ShowView, WorkView } from '../../src/control/types.js';
import { declaredEnvironment, declaredEnvironmentSha256, githubDoubles, manualClock, remoteIssue, scope, type Remote } from './doubles.js';
import { app, executionDoubles, publishOwn, pushWip, type GuestWorkspace, type Script } from './publication-doubles.js';
import { recoveryDoubles, workerWritesSettled } from './recovery-doubles.js';

// Ticket 44 flow level (S): real Control + Pi Durable/SQLite + Records; doubled: GitHub (the environment declaration read included), the
// file-backed Sandbox host, Builder and credentials. Not evidence of a preparation VM, a disk, a mirror or a model.
type Refusal = { status: 'failure' | 'indeterminate'; code: string; detail?: string };

async function harness(t: { after(fn: () => Promise<void>): void }, remote: Partial<Remote>, refusals: Refusal[] = []) {
  const dir = await mkdtemp(join(tmpdir(), 'factory-environment44-flow-'));
  const world: Remote = { pulls: {}, issues: [remoteIssue(3)], ...remote };
  const github = { ...githubDoubles(world), remote: world };
  const prepare = [...refusals];
  const doubles = recoveryDoubles(dir, [], { world, prepareRefusal: () => prepare.shift() });
  const time = manualClock();
  // The persisted recovery wait runs on the calendar: jumped, never slept.
  let calendar = 0;
  const control: Control = await openControl({
    storagePath: join(dir, 'control.sqlite'),
    runtimeInventory: 'empty',
    execution: { ...doubles.ports, calendar: { now: () => Date.now() + calendar } },
    access: {
      tracker: github.tracker,
      repository: github.repository,
      repositories: [scope],
      sources: [{ tracker: 'github', repository: scope.repository, discover: true }],
    },
    polling: { intervalSeconds: 60, clock: time.clock },
  });
  const stop = new AbortController();
  const running = control.run(stop.signal);
  t.after(async () => {
    stop.abort();
    await running;
    await workerWritesSettled(dir);
    await rm(dir, { recursive: true, force: true });
  });
  await time.sleeping();
  const works = async () => ((await control.inspect({ kind: 'list' })) as ListView).works as WorkView[];
  const work = async (number = 3) => (await works()).find(item => item.ticket.number === number)!;
  const until = (predicate: () => Promise<boolean> | boolean, label: string) =>
    untilHolds(
      label,
      async () => {
        if (await predicate()) return true;
        if (time.isSleeping()) {
          calendar += 60000;
          time.advance();
        }
        return false;
      },
      5,
    );
  const accept = (input: ControlInput) => control.accept(input);
  return { github, doubles, work, works, until, accept, time };
}

test('a repository without .factory/Dockerfile never starts its Work (ENVIRONMENT_NOT_DECLARED says what to create); once merged, polling pins it and the Work starts with it', async t => {
  const h = await harness(t, { environment: { kind: 'missing', commit: 'b'.repeat(40) } });
  await h.until(async () => (await h.work())?.impediments.some(item => item.code === 'ENVIRONMENT_NOT_DECLARED') ?? false, 'not declared');
  let work = await h.work();
  const impediment = work.impediments.find(item => item.code === 'ENVIRONMENT_NOT_DECLARED')!;
  assert.match(impediment.nextStep, /\.factory\/Dockerfile/);
  assert.match(impediment.nextStep, /no fallback to the generic guest/);
  assert.equal(work.environment?.state, 'not-declared');
  assert.ok(work.dispatch.reasons.includes('ENVIRONMENT_NOT_DECLARED'));
  // Several rounds: still not started, never prepared on a guess.
  for (let i = 0; i < 3; i++) {
    h.time.advance();
    await h.time.sleeping();
  }
  assert.equal(h.doubles.calls('prepare').length, 0, 'no preparation without a declaration');
  assert.equal((await h.work()).execution, null);
  // The operator merges the file: the next round pins it (commit + hash) and the Work starts with exactly that declaration.
  h.github.remote.environment = { kind: 'declared', commit: 'a'.repeat(40), sha256: declaredEnvironmentSha256, declaration: declaredEnvironment };
  await h.until(async () => (await h.work()).execution?.end?.outcome === 'completed', 'started with the pinned environment');
  work = await h.work();
  assert.equal(work.environment?.state, 'pinned');
  if (work.environment?.state !== 'pinned') return;
  assert.deepEqual(
    [work.environment.pin.commit, work.environment.pin.sha256, work.environment.pin.path],
    ['a'.repeat(40), declaredEnvironmentSha256, '.factory'],
  );
  assert.equal(
    work.impediments.some(item => item.code.startsWith('ENVIRONMENT_')),
    false,
  );
  const prepared = h.doubles.calls('prepare')[0]!.detail as { declaration: { sha256: string; commit: string; repositoryId: number; files: unknown } };
  assert.deepEqual(prepared.declaration, {
    sha256: declaredEnvironmentSha256,
    commit: 'a'.repeat(40),
    repositoryId: 3,
    files: declaredEnvironment.files,
  });
  assert.deepEqual(
    work.execution!.request.environment,
    {
      base: 'c'.repeat(64),
      declarationSha256: declaredEnvironmentSha256,
      manifestSha256: 'd'.repeat(64),
      reused: false,
      packages: {},
      images: [],
    },
    'environment identity recorded with the Execution',
  );
  assert.ok(
    work.history.some(
      item => item.event === 'environment-evaluated' && 'detail' in item && item.detail === `environment-pinned:${'a'.repeat(40)}:${declaredEnvironmentSha256}`,
    ),
  );
});

test('a failed environment base preparation is prepared again by the Factory (failed attempt set aside), for one recovery unit and without a block', async t => {
  const detail = 'guest preparation exit 1: ERROR: temporary error (try again later)';
  const h = await harness(t, {}, [{ status: 'failure', code: 'ENVIRONMENT_BASE_PREPARATION_FAILED', detail }]);
  await h.until(async () => (await h.work())?.execution?.end?.outcome === 'completed', 'prepared again and started');
  const calls = h.doubles.calls('prepare').map(item => (item.detail as { retryEnvironmentBase: boolean }).retryEnvironmentBase);
  assert.deepEqual(calls, [false, true], 'only the preparation after the failure retries the base');
  const work = await h.work();
  assert.deepEqual([work.impediments, work.environmentRetry, work.budget!.recoveries.consumed], [[], null, 1]);
});

test('an environment base that keeps failing spends the recovery budget, one unit per attempt, and then stops on the recovery budget block', async t => {
  const failure = { status: 'failure' as const, code: 'ENVIRONMENT_BASE_PREPARATION_FAILED', detail: 'guest preparation exit 1' };
  const h = await harness(
    t,
    {},
    Array.from({ length: 10 }, () => failure),
  );
  await h.until(async () => (await h.work())?.impediments.some(item => item.code === 'RECOVERY_LIMIT_REACHED') ?? false, 'budget exhausted');
  const work = await h.work();
  assert.deepEqual(
    [work.impediments.map(item => item.code), work.budget!.recoveries.consumed, h.doubles.calls('prepare').length],
    [['RECOVERY_LIMIT_REACHED'], 3, 4],
    'the first refusal plus three attempts, no RECOVERY_BLOCKED',
  );
});

test('a .factory/ directory listed at the base tip pins the Work with the content of its files, is never read again for it, and prepares with it', async t => {
  const file = (path: string, text: string) => ({
    path,
    type: 'file' as const,
    size: text.length,
    content: Buffer.from(text).toString('base64'),
    sha256: createHash('sha256').update(text).digest('hex'),
  });
  const dockerfile = file('Dockerfile', 'FROM debian:bookworm\nCOPY install.sh /tmp/\n');
  const install = file('install.sh', '#!/bin/sh\napt-get install -y git\n');
  const h = await harness(t, { environment: { kind: 'listed', commit: 'a'.repeat(40), entries: [install, dockerfile] } });
  await h.until(async () => (await h.work())?.execution?.end?.outcome === 'completed', 'started with the pinned directory');
  // The manifest: one `<sha256>  <path>` line per file, sorted by path.
  const manifest = `${dockerfile.sha256}  Dockerfile\n${install.sha256}  install.sh\n`;
  const pinned = {
    path: '.factory',
    commit: 'a'.repeat(40),
    sha256: createHash('sha256').update(manifest).digest('hex'),
    declaration: {
      files: [
        { path: 'Dockerfile', sha256: dockerfile.sha256, content: dockerfile.content },
        { path: 'install.sh', sha256: install.sha256, content: install.content },
      ],
    },
  };
  const work = await h.work();
  assert.deepEqual(work.environment?.state === 'pinned' && work.environment.pin, pinned);
  const prepared = h.doubles.calls('prepare')[0]!.detail as { declaration: { sha256: string; files: unknown } };
  assert.deepEqual([prepared.declaration.sha256, prepared.declaration.files], [pinned.sha256, pinned.declaration.files], 'the Sandbox gets the content');

  // A later change of .factory/ on the base never reaches this Work, which keeps the base it started from: nothing is read again.
  const reads = h.github.remote.environmentReads;
  h.github.remote.environment = { kind: 'listed', commit: 'c'.repeat(40), entries: [file('install.sh', 'changed'), dockerfile] };
  for (let i = 0; i < 3; i++) {
    h.time.advance();
    await h.time.sleeping();
  }
  assert.equal(h.github.remote.environmentReads, reads, 'no read for a pinned Work');
  const later = await h.work();
  assert.deepEqual(later.environment?.state === 'pinned' && later.environment.pin, pinned);
});

test('a repository without .factory/ never starts its Work: the impediment and the Notice on its Ticket say to create .factory/Dockerfile', async t => {
  const h = await harness(t, { environment: { kind: 'missing', commit: 'b'.repeat(40) } });
  const notice = () => (h.github.remote.comments?.[3] ?? []).find(item => item.body.startsWith('<!-- software-factory:notice:'));
  await h.until(async () => notice() !== undefined, 'the Notice is published');
  const work = await h.work();
  assert.equal(work.environment?.state, 'not-declared');
  assert.match(work.impediments.find(item => item.code === 'ENVIRONMENT_NOT_DECLARED')!.nextStep, /has no \.factory\/Dockerfile;/);
  assert.match(notice()!.body, /has no `\.factory\/Dockerfile` on `main`\./);
  assert.match(notice()!.body, /Commit `\.factory\/Dockerfile` to `main`: a Dockerfile of the development environment the Work runs in/);
  assert.equal(h.doubles.calls('prepare').length, 0, 'no preparation without a declaration');
});

// A sandbox that starts every boot from origin (no persistent disk): prepare receives the declaration, start clones the commit Control names.
const old = { files: [{ path: 'Dockerfile', sha256: '3'.repeat(64), content: Buffer.from('FROM debian:trixie-slim\n').toString('base64') }] };
const fresh = { files: [...old.files, { path: 'setup.sh', sha256: '4'.repeat(64), content: Buffer.from('apt-get install -y flock\n').toString('base64') }] };
const [admitted, moved, wip] = ['b'.repeat(40), 'c'.repeat(40), 'e'.repeat(40)];
const [oldSha256, freshSha256] = ['1'.repeat(64), '2'.repeat(64)];
const questionId = '11111111-2222-4333-8444-000000000489';

async function onBranch(t: { after(fn: () => Promise<void>): void }, remote: Remote, scripts: (guest: GuestWorkspace) => Script[]) {
  const dir = await mkdtemp(join(tmpdir(), 'factory-environment-on-branch-'));
  const github = githubDoubles(remote);
  const queue: Script[] = [];
  const execution = executionDoubles(remote, queue);
  queue.push(...scripts(execution.guest));
  const time = manualClock();
  let calendar = 0;
  const control = await openControl({
    storagePath: join(dir, 'control.sqlite'),
    runtimeInventory: 'empty',
    execution: { ...execution.ports, calendar: { now: () => Date.now() + calendar } },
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
  const running = control.run(stop.signal);
  t.after(async () => {
    stop.abort();
    await running;
    await rm(dir, { recursive: true, force: true });
  });
  const work = async () => (((await control.inspect({ kind: 'list' })) as ListView).works as WorkView[]).find(item => item.ticket.number === 3);
  const settle = (label: string, predicate: (value: WorkView | undefined) => boolean | undefined) =>
    untilHolds(
      label,
      async () => {
        if (predicate(await work())) return true;
        if (time.isSleeping()) {
          calendar += 60000;
          time.advance();
        }
        return false;
      },
      5,
    );
  // What `factory show` reports of the Work.
  const show = async () => ((await control.inspect({ kind: 'show', work_id: (await work())!.work_id })) as Extract<ShowView, { kind: 'work' }>).work;
  const answer = async (question_id: string, text: string, request_id: string) => {
    const receipt = (await control.accept({ request_id, operation: 'answer', question_id, text, origin: 'local-cli' })) as ControlReceipt;
    assert.equal('outcome' in receipt && receipt.outcome, 'accepted', JSON.stringify(receipt));
  };
  const prepared = () => execution.calls.filter(call => call.kind === 'prepare').map(call => call.detail as { commit: string; sha256: string });
  const activated = () =>
    execution.calls.filter(call => call.kind === 'activate').map(call => call.detail as { phaseId: string; handoff?: { baseCommit?: string } | null });
  const started = () => execution.calls.filter(call => call.kind === 'start').map(call => (call.detail as { commit: string }).commit);
  const changes = async () =>
    (await show()).history.flatMap(item =>
      item.event === 'environment-evaluated' && 'detail' in item && item.detail?.startsWith('environment-changed:') ? [item.detail] : [],
    );
  return { guest: execution.guest, work, settle, show, answer, prepared, started, activated, changes, time };
}

const declaredAt = (commit: string, sha256: string, declaration: typeof old) => ({ kind: 'declared' as const, commit, sha256, declaration });

test('a Work admitted while its Dependency is open prepares its first Execution with the declaration merged into the base meanwhile, and its history and show name the change', async t => {
  const remote: Remote = {
    pulls: {},
    issues: [remoteIssue(3, { blockedBy: [9] }), remoteIssue(9, { labels: [] })],
    refs: { main: admitted },
    environment: declaredAt(admitted, oldSha256, old),
  };
  const h = await onBranch(t, remote, () => [
    { kind: 'implement', head: wip },
    { kind: 'publish', publish: publishOwn(), end: 'success' },
  ]);
  await h.settle('admitted while blocked', value => value?.environment?.state === 'pinned' && value.dependencies.latest?.conclusion === 'pending');
  // The Dependency changes the environment of the base and is done.
  remote.refs!.main = moved;
  remote.environment = declaredAt(moved, freshSha256, fresh);
  remote.issues[1] = remoteIssue(9, { labels: [], state: 'closed', stateReason: 'completed' });
  await h.settle('published', value => value?.publication?.state === 'published');
  assert.deepEqual(h.prepared(), [{ commit: moved, sha256: freshSha256 }], 'the guest is prepared from the new declaration');
  assert.deepEqual(h.started(), [moved], 'and the checkout starts at the commit it was read at');
  const shown = await h.show();
  assert.deepEqual(shown.environment?.state === 'pinned' && [shown.environment.pin.commit, shown.environment.pin.sha256, shown.environment.pin.declaration], [
    moved,
    freshSha256,
    fresh,
  ]);
  assert.deepEqual(await h.changes(), [`environment-changed:${admitted}:${oldSha256}->${moved}:${freshSha256}`]);
});

test('a resumption that continues the Work branch keeps the declaration of the base the Work started from, even after the base changed it', async t => {
  const remote: Remote = { pulls: {}, issues: [remoteIssue(3)], refs: { main: admitted }, environment: declaredAt(admitted, oldSha256, old) };
  const h = await onBranch(t, remote, guest => [
    { kind: 'ask', head: admitted, question: 'Which storage should the note use?', questionId },
    { kind: 'publish', publish: pushWip(guest, wip), end: 'success' },
    { kind: 'implement', head: wip },
    { kind: 'publish', publish: publishOwn(), end: 'success' },
  ]);
  h.guest.untracked = 1;
  await h.settle('asked', value => value?.execution?.end?.outcome === 'question' && !value.execution.slot.held);
  remote.refs!.main = moved;
  remote.environment = declaredAt(moved, freshSha256, fresh);
  await h.answer(questionId, 'Use docs/note.md', 'answer-1');
  await h.settle('published', value => value?.publication?.state === 'published');
  assert.deepEqual(h.prepared(), [
    { commit: admitted, sha256: oldSha256 },
    { commit: admitted, sha256: oldSha256 },
  ]);
  assert.deepEqual(h.started(), [admitted, wip]);
  assert.deepEqual(await h.changes(), []);
});

test('a Work restarted from the base after its branch disappeared prepares the declaration of the tip it restarts from, and its history names the change', async t => {
  const remote: Remote = { pulls: {}, issues: [remoteIssue(3)], refs: { main: admitted }, environment: declaredAt(admitted, oldSha256, old) };
  const h = await onBranch(t, remote, guest => [
    { kind: 'ask', head: admitted, question: 'Which storage should the note use?', questionId },
    { kind: 'publish', publish: pushWip(guest, wip), end: 'success' },
    { kind: 'implement', head: wip },
    { kind: 'publish', publish: publishOwn(), end: 'success' },
  ]);
  h.guest.untracked = 1;
  await h.settle('asked', value => value?.execution?.end?.outcome === 'question' && !value.execution.slot.held);
  const branch = (await h.work())!.branch!;
  delete remote.refs![branch];
  remote.refs!.main = moved;
  remote.environment = declaredAt(moved, freshSha256, fresh);
  await h.answer(questionId, 'Use docs/note.md', 'answer-1');
  await h.settle('asked about the missing branch', value => value?.originDivergence?.kind === 'branch-absent');
  const divergence = (await h.work())!.originDivergence as Extract<NonNullable<WorkView['originDivergence']>, { kind: 'branch-absent' }>;
  await h.answer(divergence.questionId, 'restart', 'answer-2');
  await h.settle('restarted', value => Boolean(value?.execution?.start && value.execution.bootNotice?.origin === 'restarted'));
  assert.deepEqual(h.prepared().at(-1), { commit: moved, sha256: freshSha256 });
  assert.deepEqual(h.started(), [admitted, moved]);
  assert.equal((await h.work())!.execution!.request.baseCommit, moved);
  assert.equal(
    h.activated().findLast(item => item.handoff)?.handoff?.baseCommit,
    moved,
    'the review of the restarted Work is captured against the base it restarted from',
  );
  assert.deepEqual(await h.changes(), [`environment-changed:${admitted}:${oldSha256}->${moved}:${freshSha256}`]);
});

test('an invalid declaration merged into the base blocks the Work with the environment impediment, never going back to the declaration pinned before', async t => {
  const remote: Remote = {
    pulls: {},
    issues: [remoteIssue(3, { blockedBy: [9] }), remoteIssue(9, { labels: [] })],
    refs: { main: admitted },
    environment: declaredAt(admitted, oldSha256, old),
  };
  const h = await onBranch(t, remote, () => [
    { kind: 'implement', head: wip },
    { kind: 'publish', publish: publishOwn(), end: 'success' },
  ]);
  await h.settle('admitted while blocked', value => value?.environment?.state === 'pinned' && value.dependencies.latest?.conclusion === 'pending');
  remote.refs!.main = moved;
  remote.environment = { kind: 'invalid', commit: moved, sha256: '3'.repeat(64), errors: [{ path: '.factory/Dockerfile', message: 'required' }] };
  remote.issues[1] = remoteIssue(9, { labels: [], state: 'closed', stateReason: 'completed' });
  await h.settle('blocked by the new declaration', value => value?.dependencies.latest?.conclusion === 'satisfied' && value.environment?.state === 'invalid');
  for (let round = 0; round < 3; round++) {
    h.time.advance();
    await h.time.sleeping();
  }
  const blocked = await h.show();
  assert.deepEqual(
    blocked.impediments.map(item => item.code),
    ['ENVIRONMENT_DECLARATION_INVALID'],
  );
  assert.match(blocked.impediments[0]!.nextStep, /\.factory\/Dockerfile: required/);
  assert.deepEqual([blocked.execution, h.prepared()], [null, []], 'nothing is prepared, with the old declaration or any other');
  // Fixed on the base: the Work starts with the fixed declaration.
  remote.environment = declaredAt(moved, freshSha256, fresh);
  await h.settle('published', value => value?.publication?.state === 'published');
  assert.deepEqual(h.prepared(), [{ commit: moved, sha256: freshSha256 }]);
});

test('a Recovery after a declaration change continues the base the Work started from with its declaration, the checkout and the guest agreeing', async t => {
  const remote: Remote = { pulls: {}, issues: [remoteIssue(3)], refs: { main: admitted }, environment: declaredAt(admitted, oldSha256, old) };
  const h = await onBranch(t, remote, () => [
    { kind: 'implement', head: wip, failure: 'WORKER_INTERRUPTED' },
    { kind: 'hang', head: wip },
  ]);
  await h.settle('interrupted', value => value?.execution?.end?.outcome === 'failure');
  remote.refs!.main = moved;
  remote.environment = declaredAt(moved, freshSha256, fresh);
  await h.settle('recovered', () => h.started().length === 2);
  const work = (await h.work())!;
  assert.equal(work.budget?.recoveries.consumed, 1);
  assert.deepEqual(h.prepared(), [
    { commit: admitted, sha256: oldSha256 },
    { commit: admitted, sha256: oldSha256 },
  ]);
  // The commit the failed Builder left unpublished was published by the Factory's checkpoint: the recovery starts from it, with the
  // declaration of the base the Work started from (never the declaration of one base with the checkout of another).
  assert.deepEqual(h.started(), [admitted, wip]);
  assert.deepEqual(await h.changes(), []);
});
