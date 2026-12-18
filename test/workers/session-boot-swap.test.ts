import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { SessionManager } from '#factory-pi';
import { nativeOwner } from '../sandbox/native-owner.fixture.js';
import { piProfileId } from '../../src/contracts/index.js';
import { copyPreservedSession, observePreservedSession } from '../../src/platform/host/index.js';
import type { ToolContext } from '../../src/sandbox/index.js';
import { remainingMs } from '../runner/budget.js';
import { context, installation, provider, runSession } from './session-boot-swap.fixture.js';
import { productionSkillPack } from '../../src/workers/index.js';

// v2 ticket 09 (V2-13), I-local: the Node24 worker entrypoint + the REAL Pi SDK session + real Records/owner transport and the real Host
// session observation/copy. Substituted: the provider HTTP boundary (offline fixture), the VM (double) and the boot owner (this test sends
// the Host's `boot-swap` directive on the worker's IPC, as the owner's launcher does). Not evidence of a real model or a real guest.

/** One worker process. `command`: what the guest does with the one Bash command (the test decides when it returns). */
async function runWorker(
  t: { after(fn: () => Promise<void>): void },
  paths: { directory: string; profile: string },
  toolContext: ToolContext,
  prompt: string,
  options: { command?: (child: ReturnType<typeof fork>) => Promise<void>; bootstrap?: Record<string, unknown> } = {},
) {
  const executed: string[] = [];
  const f = await nativeOwner(toolContext, {
    exec(argv: readonly string[]) {
      executed.push(argv.join(' '));
      return { async *output() {}, result: (options.command ? options.command(child) : Promise.resolve()).then(() => ({ exitCode: 0 })) };
    },
  });
  t.after(() => f.close());
  const bootstrap = {
    version: 1,
    context: toolContext,
    endpoint: f.owner.endpoint,
    recordsRoot: join(paths.directory, 'records'),
    knownSecrets: ['synthetic-secret'],
    prompt,
    skillPack: productionSkillPack().id,
    profile: { id: piProfileId, directory: paths.profile, systemPrompt: 'Builder swap fixture.', ...provider },
    ...options.bootstrap,
  };
  const child = fork(fileURLToPath(new URL('../../src/entrypoints/worker.js', import.meta.url)), [], {
    execPath: process.execPath,
    execArgv: ['--import', fileURLToPath(new URL('./fixtures/swap-provider-preload.js', import.meta.url))],
    env: { PATH: '', LANG: 'C', LC_ALL: 'C', NODE_DISABLE_COMPILE_CACHE: '1', TMPDIR: join(paths.directory, 't'), XDG_CACHE_HOME: join(paths.directory, 'c') },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  t.after(async () => {
    if (child.exitCode === null) child.kill();
  });
  const messages: Record<string, unknown>[] = [];
  child.on('message', (message: Record<string, unknown>) => {
    messages.push(message);
  });
  const exited = once(child, 'exit');
  child.send(bootstrap);
  await exited;
  return {
    messages,
    executed,
    result: messages.find(message => message.kind === 'worker-result') ?? null,
    error: messages.find(message => message.kind === 'worker-error') ?? null,
    requests: messages.filter(message => message.kind === 'provider-request'),
  };
}

/** The Records capture of the whole Ticket the Host serves with `read_ticket` (the session reads it only when it calls the tool). */
const ticket = { reference: { workId: context(1).workId, id: '00000000-0000-4000-8000-000000000789' }, bytes: 10 };

test(
  'a Builder served the Ticket and told of the boot swap while a call is in flight lets the call return, makes no further model request and ends `boot-swap`; the owner observes its session and another worker CONTINUES it',
  { timeout: remainingMs() },
  async t => {
    const { root, worker } = await installation(t);
    const first = await worker('bootA', 'aaaa');
    const order: string[] = [];
    const yielded = await runWorker(t, first, context(1), 'Implement the Ticket.', {
      bootstrap: { ticket },
      command: async child => {
        // The command is running in the guest when the Host says the swap is due: it is NOT interrupted.
        order.push('command-started');
        await new Promise<void>((resolve, reject) =>
          child.send({ kind: 'deliver', directive: { kind: 'boot-swap' } }, error => (error ? reject(error) : resolve())),
        );
        await new Promise(resolve => setImmediate(resolve));
        order.push('command-returned');
      },
    });
    assert.equal(yielded.result?.status, 'boot-swap', JSON.stringify(yielded.error ?? yielded.result));
    assert.deepEqual(order, ['command-started', 'command-returned']);
    assert.equal(yielded.executed.length, 1, 'the call in flight ran to its end, exactly once');
    assert.equal(yielded.requests.length, 1, 'no model request after the call returned');
    assert.deepEqual(yielded.result!.sessionTools, ['ask_user', 'bash', 'read', 'read_ticket', 'ticket_note', 'write']);
    // The owner observes the preserved session of a launch that serves the Ticket (#789: it withheld it, so the swap had no session),
    // and the result of the call that returned is in it.
    const launch = {
      context: { role: 'builder' },
      profile: { id: piProfileId, providerId: 'offline-fixture', modelId: 'reader' },
      skillPack: productionSkillPack().id,
      ticket,
    };
    const ref = (await observePreservedSession(root, first.sessions, yielded.result!.sessionFile, yielded.result!.sessionTools, launch))!;
    assert.ok(ref, 'observed');
    const preserved = SessionManager.open(String(yielded.result!.sessionFile), first.sessions).buildSessionContext();
    assert.ok(
      preserved.messages.some(message => message.role === 'toolResult'),
      'the returned call is part of the preserved session',
    );
    // Another worker (another boot) continues the SAME session.
    const second = await worker('bootB', 'bbbb');
    const copied = await copyPreservedSession(root, second.sessions, ref, ref.format);
    const continued = await runSession(
      t,
      second,
      context(2),
      'continue\nFactory continuation of the SAME session after a planned boot swap: continue the work.',
      copied,
      { ticket },
    );
    assert.equal(continued.result.status, 'completed');
    assert.deepEqual(
      continued.requests.map(request => [request.continuing, request.earlierCommand, request.earlierResult]),
      [[true, true, true]],
    );
    assert.ok('sessionTools' in continued.result);
    const next = (await observePreservedSession(root, second.sessions, continued.result.sessionFile, continued.result.sessionTools, launch))!;
    assert.equal(next.sessionId, ref.sessionId, 'same session identity');
  },
);
