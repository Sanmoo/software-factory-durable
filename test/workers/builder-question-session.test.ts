import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { SessionManager } from '#factory-pi';
import { nativeOwner } from '../sandbox/native-owner.fixture.js';
import type { ToolContext } from '../../src/sandbox/index.js';
import type { WorkerQuestion } from '../../src/workers/index.js';
import { containsSecret } from '../../src/workers/secret-scan.js';
import { offlineProvider, offlineSession } from './offline-session.fixture.js';

// A Builder's ask_user, by import: the question is preserved before the notification, and a recorded answer ends the activation with no
// further model turn or tool. The forked worker keeps the notification and its ACK over the inherited IPC (worker-question-process.test.ts).
const context: ToolContext = {
  workId: 'ask-work',
  executionId: 'ask-exec',
  invocationId: 'ask-invocation',
  role: 'builder',
  environmentRef: 'ask-env',
  bootRef: 'ask-boot',
  phaseId: 'ask-phase',
};
const secrets = ['synthetic-secret'];

for (const mode of ['recorded', 'refused', 'ask-then-write', 'ask-secret'] as const)
  test(`a Builder's ask_user preserves the question and, once recorded, ends the activation: ${mode}`, async t => {
    let guestCalls = 0;
    const f = await nativeOwner(context, {
      exec() {
        guestCalls++;
        return { async *output() {}, result: Promise.resolve({ exitCode: 0 }) };
      },
    });
    t.after(() => f.close());
    const provider = offlineProvider(t, (body, request) => {
      assert.match(body, /"name":"ask_user"/);
      if (request > 1) return { text: 'continued after the question' };
      const question = mode === 'ask-secret' ? 'Is synthetic-secret the key?' : 'Which file name should the smoke doc use?';
      return {
        toolCalls: [
          { id: 'ask-1', name: 'ask_user', arguments: { question, context: 'The Ticket names no file.' } },
          ...(mode === 'ask-then-write' ? [{ id: 'write-1', name: 'write', arguments: { path: 'x.txt', content: 'after question' } }] : []),
        ],
      };
    });
    const notifications: (WorkerQuestion & { preserved: boolean })[] = [];
    const session = await offlineSession(f, context, secrets, {
      questions: {
        async send(question) {
          // The complete request is already preserved as protected evidence when the notification goes out.
          const preserved = existsSync(join(f.root, 'worker-records', context.workId, 'evidence', question.reference.id, 'complete.json'));
          notifications.push({ ...question, preserved });
          return mode === 'refused' ? { status: 'refused', code: 'STALE_EXECUTION' } : { status: 'recorded' };
        },
        containsSecret: text => containsSecret(text, secrets),
      },
    });
    const result = await session.activate('Implement the Ticket.');
    if (mode === 'ask-secret') {
      assert.equal(notifications.length, 0, 'a question containing a known secret is never sent');
      assert.notEqual(result.status, 'question');
      return;
    }
    assert.equal(notifications.length, 1);
    const { preserved, ...asked } = notifications[0]!;
    assert.match(asked.questionId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/, 'stable identity assigned by the worker');
    assert.deepEqual([asked.question, asked.context], ['Which file name should the smoke doc use?', 'The Ticket names no file.']);
    assert.equal(preserved, true);
    const evidence = JSON.parse(await readFile(join(session.recordsRoot, context.workId, 'evidence', asked.reference.id, 'output'), 'utf8'));
    assert.deepEqual(
      [evidence.event.kind, evidence.event.questionId, evidence.event.question, evidence.event.sha256],
      ['ask-user', asked.questionId, asked.question, asked.sha256],
    );
    if (mode === 'refused') {
      // Refused: nothing pending; the model sees the error and may continue.
      assert.notEqual(result.status, 'question');
      return;
    }
    assert.ok(result.status === 'question');
    assert.deepEqual({ ...result.question, acknowledged: undefined }, { ...asked, acknowledged: undefined });
    assert.equal(result.question.acknowledged, true);
    assert.equal(provider.requests(), 1, 'no further model turn: the activation ended');
    assert.equal(guestCalls, 0, 'a tool batched after ask_user is refused before any guest effect');
    const messages = SessionManager.open(String(result.sessionFile), join(session.directory, 'sessions')).buildSessionContext().messages;
    assert.ok(
      messages.some(message => message.role === 'toolResult' && JSON.stringify(message).includes('recorded durably by the Factory')),
      'session preserved with the ACK',
    );
    if (mode === 'ask-then-write')
      assert.ok(messages.some(message => message.role === 'toolResult' && JSON.stringify(message).includes('ACTIVATION_ENDED_AFTER_QUESTION')));
    for (const entry of await readdir(f.root, { recursive: true, withFileTypes: true })) {
      if (entry.isFile()) assert.equal((await readFile(join(entry.parentPath, entry.name))).includes(Buffer.from('synthetic-key')), false);
    }
  });
