import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { mock, test } from 'node:test';
import type { WorkerBootHost } from '../../src/platform/host/index.js';
import type { BootRef } from '../../src/sandbox/lifecycle.js';

// Real owner registration + Protocol; only the systemd-bound worker spawn (launchWorker) and the VM are doubled. The owner relays the
// pages of a Ticket's text for every role and holds no tracker credential: the Control's answer on the host-boot channel is all it hands over.
const actual = await import('../../src/platform/host/index.js');
const relays: { ticket(offset: number): Promise<unknown> }[] = [];
mock.module(new URL('../../src/platform/host/index.js', import.meta.url).href, {
  namedExports: {
    ...actual,
    launchWorker: async (...args: unknown[]) => {
      relays.push(args[6] as never);
      return { started: new Promise(() => {}), completed: new Promise(() => {}) };
    },
  },
});
const { serveOwnerRegistration } = await import('../../src/sandbox/owner-registration.js');
const { connect, protocolVersion } = await import('../../src/protocol/index.js');

const boot = 'boot-66666666-2222-4333-8444-555555555555' as const;
const environmentRef = `env-${'a'.repeat(64)}`;
const workId = 'work-10';
const profile = {
  id: 'factory-development-pi-1.5.2-read-async-bash-lexical-v3' as const,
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
const context = { workId, executionId: 'execution', invocationId: 'builder-1', role: 'builder', environmentRef, bootRef: boot, phaseId: 'phase' };
async function ownerOf(t: { after(fn: () => unknown): void }, role: 'builder' | 'standards' | 'spec') {
  relays.length = 0;
  const root = await mkdtemp('/tmp/ot-');
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(actual.workerRuntimeDirectory(root, boot), { recursive: true, mode: 0o700 });
  const vm = {
    exec() {
      return { async *output() {}, result: Promise.resolve({ exitCode: 0 }) };
    },
  };
  const server = await serveOwnerRegistration(root, { workId, environmentRef, bootRef: boot as BootRef }, vm, {
    workId,
    environmentRef,
    bootRef: boot,
  } as unknown as WorkerBootHost);
  t.after(() => server.close());
  const channel = await connect(join(actual.workerRuntimeDirectory(root, boot), 'owner'), {
    kind: 'host-boot',
    binding: { workId, environmentRef, bootRef: boot },
  });
  const messages = channel.messages[Symbol.asyncIterator]();
  const launched = { ...context, role };
  await channel.send({
    protocol_version: protocolVersion,
    controller_run_id: null,
    message_id: 'l1',
    reply_to: null,
    kind: 'launch-worker',
    payload: { context: launched, prompt: '/implement x', profile, knownSecrets: [] },
  });
  assert.equal((await messages.next()).value!.kind, 'worker-launch-result');
  const answer = (id: string, reply_to: string, payload: Record<string, unknown>) =>
    channel.send({ protocol_version: protocolVersion, controller_run_id: null, message_id: id, reply_to, kind: 'ticket-page', payload: payload as never });
  return { channel, messages, launched, answer };
}

test('the owner asks the Control for a page of the Ticket on the SAME host-boot channel, and resolves only with the answer to that page', async t => {
  const { channel, messages, launched, answer } = await ownerOf(t, 'builder');
  const relayed = relays[0]!.ticket(24000);
  const frame = (await messages.next()).value!;
  assert.deepEqual([frame.kind, frame.reply_to], ['worker-ticket', 'l1']);
  assert.deepEqual(frame.payload, { context: launched, offset: 24000 });
  // An answer to another request or an invalid one is ignored; the matching answer resolves.
  await answer('a0', 'other', { status: 'page', text: 'not mine', next: null });
  await answer('a1', frame.message_id, { status: 'page', text: 'second page', next: null });
  assert.deepEqual(await relayed, { status: 'page', text: 'second page', next: null });
  const lost = relays[0]!.ticket(0);
  await messages.next();
  channel.close();
  await assert.rejects(lost, /TICKET_RELAY_CLOSED/);
});

test('the Reviewers have the Ticket relayed as the Builder does', async t => {
  for (const role of ['standards', 'spec'] as const) {
    const { messages, answer } = await ownerOf(t, role);
    const relayed = relays[0]!.ticket(0);
    const frame = (await messages.next()).value!;
    assert.equal(frame.kind, 'worker-ticket', role);
    await answer('a1', frame.message_id, { status: 'refused', code: 'TICKET_NOT_AVAILABLE' });
    assert.deepEqual(await relayed, { status: 'refused', code: 'TICKET_NOT_AVAILABLE' }, role);
  }
});

test('a page answer that is not a page or a refusal rejects the read instead of resolving a text', async t => {
  const { messages, answer } = await ownerOf(t, 'builder');
  const relayed = relays[0]!.ticket(0);
  const frame = (await messages.next()).value!;
  await answer('a1', frame.message_id, { status: 'page', text: 7 });
  await assert.rejects(relayed, /TICKET_PAGE_INVALID/);
});
