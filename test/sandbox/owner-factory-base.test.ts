import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { mock, test } from 'node:test';
import type { HostedWorkerBoot } from '../../src/platform/host/index.js';
import type { BootRef } from '../../src/sandbox/lifecycle.js';

// Real owner registration + Protocol + Records + tool binding + a VM that runs the fixed argv with the host's /usr/bin/env and bash;
// only the worker spawn is doubled. Proves the environment a Builder or Reviewer Bash command actually sees.
const actual = await import('../../src/platform/host/index.js');
const launches: unknown[][] = [];
mock.module(new URL('../../src/platform/host/index.js', import.meta.url).href, {
  namedExports: {
    ...actual,
    launchWorker: async (...args: unknown[]) => {
      launches.push(args);
      return { started: new Promise(() => {}), completed: new Promise(() => {}) };
    },
  },
});
const { serveBootOwnerOn } = await import('./boot-owner.fixture.js');
const { connect, protocolVersion } = await import('../../src/protocol/index.js');
const { connectReadTools } = await import('../../src/sandbox/read-tools.js');

const boot = 'boot-66666666-2222-4333-8444-555555555555' as const;
const environmentRef = `env-${'a'.repeat(64)}`;
const workId = 'work-base';
const profile = {
  id: 'pi-1.8.0' as const,
  systemPrompt: 'p',
  providerId: 'fixture',
  modelId: 'm',
  apiKey: 'synthetic-key',
  provider: {
    api: 'openai-completions' as const,
    baseUrl: 'http://127.0.0.1:1/v1',
    models: [
      {
        id: 'm',
        name: 'm',
        reasoning: false,
        input: ['text' as const],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 1000,
        maxTokens: 100,
      },
    ],
  },
};
const contextFor = (invocationId: string, role: 'builder' | 'standards' = 'builder') => ({
  workId,
  executionId: 'execution',
  invocationId,
  role,
  environmentRef,
  bootRef: boot,
  phaseId: 'phase',
});

async function owner(t: { after(fn: () => Promise<void>): void }) {
  const root = await mkdtemp('/tmp/ofb-');
  t.after(() => rm(root, { recursive: true, force: true }));
  const runtime = actual.workerRuntimeDirectory(root, boot);
  await mkdir(runtime, { recursive: true, mode: 0o700 });
  const seen: string[][] = [];
  const vm = {
    exec(argv: string[]) {
      seen.push(argv);
      const mapped = argv.map(arg => arg.replaceAll('/workspace', root).replaceAll('/home/reviewer', `${root}/home/reviewer`));
      const output = execFileSync(mapped[0]!, mapped.slice(1), { cwd: root, input: '', env: {} });
      return {
        async *output() {
          if (output.length) yield { stream: 'stdout' as const, data: output };
        },
        result: Promise.resolve({ exitCode: 0 }),
      };
    },
  };
  const host = { workId, environmentRef, bootRef: boot } as unknown as HostedWorkerBoot;
  const server = await serveBootOwnerOn(root, { workId, environmentRef, bootRef: boot as BootRef }, vm, host);
  t.after(() => server.close());
  const channel = await connect(join(runtime, 'owner'), { kind: 'host-boot', binding: { workId, environmentRef, bootRef: boot } });
  t.after(async () => channel.close());
  const messages = channel.messages[Symbol.asyncIterator]();
  const request = async (id: string, kind: string, payload: Record<string, unknown>) => {
    await channel.send({ protocol_version: protocolVersion, controller_run_id: null, message_id: id, reply_to: null, kind, payload: payload as never });
    return (await messages.next()).value!;
  };
  return { root, runtime, seen, request };
}

test('a Builder activation delivers the Execution base as FACTORY_BASE to its Bash commands, stacked or over the trunk', async t => {
  for (const [n, factoryBase] of ['factory/3-abcdef12', 'main'].entries()) {
    launches.length = 0;
    const o = await owner(t);
    const context = contextFor(`builder-${n}`);
    const launched = await o.request(`l${n}`, 'launch-worker', { context, prompt: '/implement x', profile, knownSecrets: [], factoryBase });
    assert.deepEqual(launched.payload, { status: 'requested', worker: `builder-${n}` });
    assert.equal((launches[0]![1] as { factoryBase?: string }).factoryBase, factoryBase, 'the launch carries the base to the worker bootstrap');
    const tools = await connectReadTools(join(o.runtime, 'b1'), context);
    t.after(async () => tools.close());
    const result = await tools.executeTool({ name: 'bash', command: 'printf "%s" "$FACTORY_BASE"', callId: `call-${n}` }, () => {});
    assert.equal(result.status, 'success', JSON.stringify(result));
    if (result.status !== 'success') return;
    const output = await readFile(join(o.root, workId, 'evidence', result.reference.id, 'output'), 'utf8');
    assert.equal(output, factoryBase, 'the Builder Bash command sees the base in its own environment');
    assert.deepEqual(o.seen[0]!.slice(0, 9), [
      '/usr/bin/env',
      '-i',
      'GIT_AUTHOR_NAME=Software Factory Builder',
      'GIT_AUTHOR_EMAIL=software-factory-builder@users.noreply.invalid',
      'GIT_COMMITTER_NAME=Software Factory Builder',
      'GIT_COMMITTER_EMAIL=software-factory-builder@users.noreply.invalid',
      'PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
      'HOME=/workspace/home',
      `FACTORY_BASE=${factoryBase}`,
    ]);
  }
});

test('the Reviewer Bash has no FACTORY_BASE, and a launch that delivers the base to a Reviewer is refused', async t => {
  launches.length = 0;
  const o = await owner(t);
  const refused = await o.request('l0', 'launch-worker', {
    context: contextFor('standards-0', 'standards'),
    prompt: 'x',
    profile,
    knownSecrets: [],
    factoryBase: 'factory/3-abcdef12',
  });
  assert.deepEqual(refused.payload, { status: 'failure', code: 'WORKER_LAUNCH_INVALID' });
  assert.equal(launches.length, 0);
  const context = contextFor('standards-1', 'standards');
  const launched = await o.request('l1', 'launch-worker', { context, prompt: 'x', profile, knownSecrets: [] });
  assert.deepEqual(launched.payload, { status: 'requested', worker: 'standards-1' });
  const tools = await connectReadTools(join(o.runtime, 'b1'), context);
  t.after(async () => tools.close());
  const result = await tools.executeTool({ name: 'bash', command: 'printf "%s" "${FACTORY_BASE-unset}"', callId: 'call-0' }, () => {});
  assert.equal(result.status, 'success', JSON.stringify(result));
  if (result.status !== 'success') return;
  const output = await readFile(join(o.root, workId, 'evidence', result.reference.id, 'output'), 'utf8');
  assert.equal(output, 'unset');
  assert.ok(
    o.seen[0]!.every(arg => !arg.startsWith('FACTORY_BASE=')),
    'no FACTORY_BASE in the Reviewer environment',
  );
});

test('a base outside the branch-name rule is refused at the owner boundary before any launch', async t => {
  launches.length = 0;
  const o = await owner(t);
  for (const [n, factoryBase] of ['bad name', '../x', '-main', 'a..b'].entries()) {
    const refused = await o.request(`l${n}`, 'launch-worker', {
      context: contextFor(`builder-${n}`),
      prompt: 'x',
      profile,
      knownSecrets: [],
      factoryBase,
    });
    assert.deepEqual(refused.payload, { status: 'failure', code: 'WORKER_LAUNCH_INVALID' }, factoryBase);
  }
  assert.equal(launches.length, 0);
});
