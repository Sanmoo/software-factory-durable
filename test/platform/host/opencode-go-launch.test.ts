import assert from 'node:assert/strict';
import type { ChildProcess, SpawnOptions } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mock, test, type TestContext } from 'node:test';
import { nativeOwner } from '../../sandbox/native-owner.fixture.js';
import { opencodeGoInstallation, opencodeGoProfile, providerRequestsFile, syntheticKey } from '../../workers/opencode-go-api.fixture.js';
import { remainingMs } from '../../runner/budget.js';
import { singleSkillPackId } from '../../../src/contracts/index.js';

// The real Host launch of a worker on opencode-go: the launch request, the fixed worker entrypoint in its own Node process, its start
// receipt and its session up to the provider call. Doubled ONLY the OpenCode Go API, by a preload of the worker process (its address is
// the fixed one of the Pi catalog), and the VM behind the boot owner's tool endpoint.
const preload = fileURLToPath(new URL('../../workers/fixtures/opencode-go-provider-preload.js', import.meta.url));
const children: ChildProcess[] = [];
const actual = await import('node:child_process');
mock.module('node:child_process', {
  exports: {
    ...actual,
    spawn: (command: string, args: readonly string[], options: SpawnOptions) => {
      const child = actual.spawn(command, ['--import', preload, ...args], options);
      children.push(child);
      return child;
    },
  },
});
const { launchWorker } = await import('../../../src/platform/host/index.js');
// The pack of the release: the one folder the build writes under assets/skill-pack.
const productionPack = singleSkillPackId(await readdir(fileURLToPath(new URL('../../../../assets/skill-pack', import.meta.url))))!;

const boot = 'boot-78600000-2222-4333-8444-555555555555';
const environmentRef = `env-${'c'.repeat(64)}`;
const workId = 'work-786';

async function launch(t: TestContext, role: 'builder' | 'standards' | 'spec', credentialFile: string, marker = '') {
  const context = { workId, executionId: 'execution-786', invocationId: `${role}-786`, role, environmentRef, bootRef: boot, phaseId: 'phase' };
  const owner = await nativeOwner(context, {
    exec() {
      return { async *output() {}, result: Promise.resolve({ exitCode: 0 }) };
    },
  });
  t.after(() => owner.close());
  const runtime = await realpath(await mkdtemp(join(tmpdir(), 'ogl-')));
  t.after(() => rm(runtime, { recursive: true, force: true }));
  const recordsRoot = join(runtime, 'records');
  await mkdir(recordsRoot, { mode: 0o700 });
  const host = {
    supervision: 'host-process' as const,
    workId,
    environmentRef,
    bootRef: boot,
    runtimeDirectory: runtime,
    ownerEndpoint: async () => join(runtime, 'owner'),
  };
  const roleInput =
    role === 'builder'
      ? { skillPack: productionPack, modelBudget: 'builder-v1' as const }
      : {
          modelBudget: 'reviewer-v1' as const,
          review: { round: 1, attempt: 1, handoffIndexSha256: 'e'.repeat(64), required: ['/artifacts/review/r1/index.json'], missing: [] },
        };
  const { directory: _directory, ...profile } = opencodeGoProfile('/unused', credentialFile);
  const registered: string[] = [];
  const handle = await launchWorker(
    host,
    { context, knownSecrets: [], prompt: `Work as the ${role}.${marker}`, profile, ...roleInput },
    owner.owner.endpoint,
    recordsRoot,
    new AbortController().signal,
    { registerSecret: value => void registered.push(value), revoke() {} },
  );
  const errors: unknown[] = [];
  children.at(-1)!.on('message', message => {
    if ((message as { kind?: unknown }).kind === 'worker-error') errors.push(message);
  });
  const started = await handle.started.catch((error: Error) => ({ error: error.message, errors }));
  const completed = await handle.completed;
  const requests: unknown[] = [];
  for (const entry of await readdir(runtime, { recursive: true, withFileTypes: true }))
    if (entry.name === providerRequestsFile)
      for (const line of (await readFile(join(entry.parentPath, entry.name), 'utf8')).trim().split('\n')) requests.push(JSON.parse(line));
  return { started, completed, requests, registered };
}

for (const role of ['builder', 'standards', 'spec'] as const)
  test(
    `a ${role} on opencode-go starts through the launch request and the worker process, and reaches the provider with the key of its credential file`,
    {
      timeout: remainingMs(),
    },
    async t => {
      const { credentialFile } = await opencodeGoInstallation(t);
      const { started, completed, requests, registered } = await launch(t, role, credentialFile);
      assert.ok('receipt' in started, JSON.stringify(started));
      assert.equal(started.receipt.workId, workId);
      assert.deepEqual(started.invocation, { executionId: 'execution-786', invocationId: `${role}-786` });
      assert.deepEqual(requests, [
        {
          url: 'https://opencode.ai/inference/go/openai/v1/chat/completions',
          model: 'deepseek-v4.1-flash',
          keyFromCredentialFile: true,
        },
      ]);
      assert.ok(registered.includes(syntheticKey), 'the key read from the credential file is registered with the Host as a secret');
      // The doubled provider refuses the key and the session ends there, as the Host ends any session its provider stopped: a Builder with
      // the refusal's code, a Reviewer as interrupted. Never an uncertain end.
      const code = role === 'builder' ? 'WORKER_CREDENTIAL_REFUSED' : 'WORKER_INTERRUPTED';
      assert.deepEqual([completed.status, 'code' in completed ? completed.code : undefined], ['failure', code], JSON.stringify(completed));
    },
  );

// The class of the provider's failure crosses the real channel of the worker process to the Host's launch result, with the reset of a
// used-up quota: the result a Builder's worker reports is parsed by a strict schema on each hop.
test(
  'a Builder on opencode-go reports the class of its provider failure over the worker channel: a used-up quota with its renewal (under a 429 and under a 402), a rate limit',
  { timeout: remainingMs() },
  async t => {
    const { credentialFile } = await opencodeGoInstallation(t);
    const cases: [string, Record<string, unknown>][] = [
      ['quota', { code: 'WORKER_HARNESS_QUOTA_LIMIT', quotaResetsAt: '2026-12-14T00:00:00.000Z' }],
      ['plan402', { code: 'WORKER_HARNESS_QUOTA_LIMIT', quotaResetsAt: '2026-12-14T00:00:00.000Z' }],
      ['rate', { code: 'WORKER_HARNESS_RATE_LIMIT' }],
    ];
    for (const [kind, expected] of cases) {
      const { completed } = await launch(t, 'builder', credentialFile, ` [failure:${kind}]`);
      assert.equal(completed.status, 'failure', kind);
      const { status: _status, cause, ...result } = completed as Record<string, unknown>;
      assert.deepEqual(result, expected, `${kind}: ${JSON.stringify(completed)}`);
      assert.doesNotMatch(JSON.stringify(completed), new RegExp(syntheticKey), kind);
      // The provider's own sentence stays as the evidence of its refusal, bounded, never the key.
      assert.equal((cause as { kind?: string } | undefined)?.kind, 'provider-refusal', kind);
    }
  },
);
