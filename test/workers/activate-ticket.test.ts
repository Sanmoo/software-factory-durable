import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createWorkers } from '../../src/workers/index.js';
import { listen, protocolVersion, type Envelope } from '../../src/protocol/index.js';
import { workerRuntimeDirectory } from '../../src/platform/host/index.js';

// Real Workers facade + Protocol against a scripted owner endpoint (the real owner relay is covered by test/sandbox/owner-ticket).
const boot = 'boot-88888888-2222-4333-8444-555555555555';
const environmentRef = `env-${'c'.repeat(64)}`;
const workId = 'work-12';
const profile = {
  id: 'factory-development-pi-1.5.2-read-async-bash-lexical-v3' as const,
  systemPrompt: 'p',
  auth: 'factory-oauth' as const,
  providerId: 'openai' as const,
  modelId: 'gpt-6-luna' as const,
  api: 'openai-responses' as const,
};
const receipt = { workId, id: '99999999-2222-4333-8444-555555555555' };
const contextOf = (role: 'builder' | 'standards' | 'spec') => ({
  workId,
  executionId: 'execution',
  invocationId: `${role}-1`,
  role,
  environmentRef,
  bootRef: boot,
  phaseId: 'phase',
});

/** An owner that, once the worker started, asks for `reads` pages of the Ticket (with the given `context` and offsets) and then completes. */
async function owner(t: { after(fn: () => Promise<void>): void }, role: 'builder' | 'standards' | 'spec', reads: { offset: number; context?: object }[]) {
  const root = await mkdtemp('/tmp/at-');
  t.after(() => rm(root, { recursive: true, force: true }));
  const environment = join(root, 'environments', environmentRef);
  await mkdir(environment, { recursive: true, mode: 0o700 });
  await writeFile(join(environment, 'owner.json'), JSON.stringify({ workId, environment: environmentRef }), { mode: 0o600 });
  await writeFile(join(environment, 'current.json'), JSON.stringify({ environment: environmentRef, boot }), { mode: 0o600 });
  const runtime = workerRuntimeDirectory(root, boot);
  await mkdir(runtime, { recursive: true, mode: 0o700 });
  await writeFile(join(runtime, 'owner.json'), JSON.stringify({ environment: environmentRef, boot }), { mode: 0o600 });
  const answers: Envelope[] = [];
  const waiting: ((answer: Envelope) => void)[] = [];
  const next = () => new Promise<Envelope>(resolve => (answers.length ? resolve(answers.shift()!) : waiting.push(resolve)));
  const server = await listen(
    join(runtime, 'owner'),
    {
      async message(request, channel) {
        if (request.kind === 'ticket-page') {
          if (waiting.length) waiting.shift()!(request);
          else answers.push(request);
          return;
        }
        if (request.kind !== 'launch-worker') return;
        const launch = request.message_id;
        const frame = (kind: string, payload: Record<string, unknown>, id = launch) =>
          channel.send({ protocol_version: protocolVersion, controller_run_id: null, message_id: id, reply_to: launch, kind, payload: payload as never });
        await frame('worker-launch-result', { status: 'requested', worker: `${role}-1` });
        void (async () => {
          await frame('worker-started', { receipt, invocation: { executionId: 'execution', invocationId: `${role}-1` } });
          for (const [index, read] of reads.entries())
            await frame('worker-ticket', { context: read.context ?? contextOf(role), offset: read.offset }, `read-${index}`);
          await frame('worker-completed', { status: 'success', receipt });
        })();
      },
    },
    { kind: 'host-boot', binding: { workId, environmentRef, bootRef: boot } },
  );
  t.after(() => server.close());
  return { root, next };
}
const invocation = (role: 'builder' | 'standards' | 'spec') => ({
  context: contextOf(role),
  prompt: role === 'builder' ? '/implement https://github.com/acme/project/issues/3' : 'Review round 1.',
  signal: new AbortController().signal,
  ...(role === 'builder'
    ? { skillPack: 'factory-skills-v1' as const, modelBudget: 'builder-v1' as const }
    : { review: { round: 1, attempt: 1, handoffIndexSha256: 'e'.repeat(64), required: [], missing: [] }, modelBudget: 'reviewer-v1' as const }),
});

test('the facade hands each read of the Ticket to the Control handler and sends ITS page back to the owner, for every role', async t => {
  for (const role of ['builder', 'standards', 'spec'] as const) {
    const o = await owner(t, role, [{ offset: 0 }, { offset: 24000 }]);
    const asked: number[] = [];
    const handle = await createWorkers({ root: o.root, profile, profiles: { builder: profile, standards: profile, spec: profile }, knownSecrets: [] }).activate(
      invocation(role),
      undefined,
      {
        async ticket({ offset }) {
          asked.push(offset);
          return { status: 'page', text: `page from ${offset}`, next: offset === 0 ? 24000 : null };
        },
      },
    );
    const first = await o.next();
    const second = await o.next();
    assert.deepEqual([first.reply_to, first.payload], ['read-0', { status: 'page', text: 'page from 0', next: 24000 }], role);
    assert.deepEqual([second.reply_to, second.payload], ['read-1', { status: 'page', text: 'page from 24000', next: null }], role);
    assert.deepEqual(asked, [0, 24000], role);
    assert.equal((await handle.completed).status, 'success', role);
    handle.close();
  }
});

test('without a handler the read is refused; a handler that fails gives no answer at all, never a made-up page', async t => {
  const refused = await owner(t, 'builder', [{ offset: 0 }]);
  const withoutHandler = await createWorkers({ root: refused.root, profile, knownSecrets: [] }).activate(invocation('builder'));
  assert.deepEqual((await refused.next()).payload, { status: 'refused', code: 'TICKETS_NOT_ENABLED' });
  await withoutHandler.completed;
  withoutHandler.close();
  const failing = await owner(t, 'builder', [{ offset: 0 }]);
  const handle = await createWorkers({ root: failing.root, profile, knownSecrets: [] }).activate(invocation('builder'), undefined, {
    ticket: () => Promise.reject(new Error('Control unavailable')),
  });
  assert.equal((await handle.completed).status, 'success');
  assert.equal(await Promise.race([failing.next(), new Promise(resolve => setTimeout(() => resolve('silence'), 100))]), 'silence');
  handle.close();
});

test('a request that names another invocation ends the activation as uncertain instead of being answered', async t => {
  const o = await owner(t, 'builder', [{ offset: 0, context: { ...contextOf('builder'), invocationId: 'someone-else' } }]);
  let answered = false;
  const handle = await createWorkers({ root: o.root, profile, profiles: { builder: profile, standards: profile, spec: profile }, knownSecrets: [] }).activate(
    invocation('builder'),
    undefined,
    {
      async ticket() {
        answered = true;
        return { status: 'page', text: 'x', next: null };
      },
    },
  );
  await assert.rejects(handle.completed, /WORKER_EXECUTION_UNCERTAIN/);
  assert.equal(answered, false);
  handle.close();
});
