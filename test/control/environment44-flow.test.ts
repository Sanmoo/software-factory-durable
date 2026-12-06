import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { untilHolds } from '../runner/budget.js';
import { openControl } from '../../src/control/index.js';
import type { Control, ControlInput, ListView, WorkView } from '../../src/control/types.js';
import { declaredEnvironment, declaredEnvironmentSha256, githubDoubles, manualClock, remoteIssue, scope, type Remote } from './doubles.js';
import { recoveryDoubles, workerWritesSettled } from './recovery-doubles.js';

// Ticket 44 flow level (S): real Control + Pi Durable/SQLite + Records; doubled: GitHub (the environment declaration read included), the
// file-backed Sandbox host, Builder and credentials. Not evidence of a preparation VM, a disk, a mirror or a model.
type Refusal = { status: 'failure' | 'indeterminate'; code: string; detail?: string };

async function harness(t: { after(fn: () => Promise<void>): void }, remote: Partial<Remote>, refusals: Refusal[] = []) {
  const dir = await mkdtemp(join(tmpdir(), 'factory-environment44-flow-'));
  const world: Remote = { pulls: {}, issues: [remoteIssue(3)], ...remote };
  const github = { ...githubDoubles(world), remote: world };
  const prepare = [...refusals];
  const doubles = recoveryDoubles(dir, [], { prepareRefusal: () => prepare.shift() });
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

test('AC2/AC3: a repository without .factory/environment.yaml never starts its Work (ENVIRONMENT_NOT_DECLARED says what to create); once merged, polling pins it and the Work starts with it', async t => {
  const h = await harness(t, { environment: { kind: 'missing', commit: 'b'.repeat(40) } });
  await h.until(async () => (await h.work())?.impediments.some(item => item.code === 'ENVIRONMENT_NOT_DECLARED') ?? false, 'not declared');
  let work = await h.work();
  const impediment = work.impediments.find(item => item.code === 'ENVIRONMENT_NOT_DECLARED')!;
  assert.match(impediment.nextStep, /\.factory\/environment\.yaml/);
  assert.match(impediment.nextStep, /schemaVersion: 1/);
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
    ['a'.repeat(40), declaredEnvironmentSha256, '.factory/environment.yaml'],
  );
  assert.equal(
    work.impediments.some(item => item.code.startsWith('ENVIRONMENT_')),
    false,
  );
  const prepared = h.doubles.calls('prepare')[0]!.detail as { declaration: { sha256: string; commit: string; repositoryId: number; packages: string[] } };
  assert.deepEqual(prepared.declaration, {
    sha256: declaredEnvironmentSha256,
    commit: 'a'.repeat(40),
    repositoryId: 3,
    packages: ['openjdk25-jdk=25.0.5.1_p2-r0'],
  });
  assert.deepEqual(
    work.execution!.request.environment,
    {
      base: 'c'.repeat(64),
      declarationSha256: declaredEnvironmentSha256,
      manifestSha256: 'd'.repeat(64),
      reused: false,
      packages: { 'openjdk25-jdk': '25.0.5.1_p2-r0' },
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

  // A later change of .factory/ never reaches this Work: it is not re-read and its pin stays.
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
  const h = await harness(t, { environment: { kind: 'missing', commit: 'b'.repeat(40), layout: 'directory' } });
  const notice = () => (h.github.remote.comments?.[3] ?? []).find(item => item.body.startsWith('<!-- software-factory:notice:'));
  await h.until(async () => notice() !== undefined, 'the Notice is published');
  const work = await h.work();
  assert.equal(work.environment?.state, 'not-declared');
  assert.match(work.impediments.find(item => item.code === 'ENVIRONMENT_NOT_DECLARED')!.nextStep, /has no \.factory\/Dockerfile;/);
  assert.match(notice()!.body, /has no `\.factory\/Dockerfile` on `main`\./);
  assert.match(notice()!.body, /Commit `\.factory\/Dockerfile`, a Dockerfile of the development environment the Work runs in/);
  assert.equal(h.doubles.calls('prepare').length, 0, 'no preparation without a declaration');
});
