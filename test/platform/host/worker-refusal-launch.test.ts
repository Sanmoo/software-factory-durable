import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { mock, test } from 'node:test';

// The real Host launch against a doubled worker process that speaks the IPC channel; only the spawn is doubled.
type Script = (child: FakeChild) => void;
class FakeChild extends EventEmitter {
  connected = true;
  send(_message: unknown, callback?: (error: Error | null) => void) {
    callback?.(null);
    return true;
  }
  kill() {
    return true;
  }
}
let script: Script = () => {};
const actual = await import('node:child_process');
mock.module('node:child_process', {
  namedExports: {
    ...actual,
    spawn: () => {
      const child = new FakeChild();
      setImmediate(() => script(child));
      return child;
    },
  },
});
const { launchWorker } = await import('../../../src/platform/host/index.js');

const boot = 'boot-66666666-2222-4333-8444-555555555555';
const environmentRef = `env-${'a'.repeat(64)}`;
const workId = 'work-670';
const context = { workId, executionId: 'execution', invocationId: 'builder-1', role: 'builder' as const, environmentRef, bootRef: boot, phaseId: 'phase' };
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

async function launchWith(t: { after(fn: () => Promise<void>): void }, run: Script) {
  script = run;
  const root = await realpath(await mkdtemp('/tmp/wrl-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const host = {
    supervision: 'host-process' as const,
    workId,
    environmentRef,
    bootRef: boot,
    runtimeDirectory: root,
    ownerEndpoint: async () => join(root, 'owner'),
  };
  const secrets = { registerSecret() {}, revoke() {} };
  const handle = await launchWorker(
    host,
    { context, prompt: 'x', profile, knownSecrets: [] } as never,
    join(root, 'owner'),
    root,
    new AbortController().signal,
    secrets,
  );
  return handle.completed;
}
const ended = (child: FakeChild, ...messages: Record<string, unknown>[]) => {
  for (const message of messages) child.emit('message', message);
  child.connected = false;
  child.emit('exit', 1, null);
};
const started = {
  kind: 'worker-started',
  receipt: { workId, id: '99999999-2222-4333-8444-555555555555' },
  invocation: { executionId: 'execution', invocationId: 'builder-1' },
};

test('#670: a worker-error with a refusal ends the Execution with its code; any other code stays uncertain', async t => {
  assert.deepEqual(await launchWith(t, child => ended(child, { kind: 'worker-error', code: 'WORKER_CREDENTIAL_INVALID' })), {
    status: 'failure',
    code: 'WORKER_CREDENTIAL_INVALID',
  });
  assert.deepEqual(await launchWith(t, child => ended(child, { kind: 'worker-error', code: 'WORKER_PROCESS_FAILED' })), {
    status: 'failure',
    code: 'WORKER_EXECUTION_UNCERTAIN',
  });
  assert.deepEqual(
    await launchWith(t, child => ended(child, { kind: 'worker-error', code: 'WORKER_MODEL_MISMATCH' })),
    { status: 'failure', code: 'WORKER_EXECUTION_UNCERTAIN' },
    'a code the worker may throw after a model request is not a refusal',
  );
});

test('#670: a failure worker-result with a refusal ends the Execution with its code; any other code stays uncertain', async t => {
  assert.deepEqual(await launchWith(t, child => ended(child, { kind: 'worker-result', status: 'failure', code: 'WORKER_HANDOFF_UNAVAILABLE' })), {
    status: 'failure',
    code: 'WORKER_HANDOFF_UNAVAILABLE',
  });
  assert.deepEqual(await launchWith(t, child => ended(child, { kind: 'worker-result', status: 'failure', code: 'STALE_TOOL_CONTEXT' })), {
    status: 'failure',
    code: 'WORKER_EXECUTION_UNCERTAIN',
  });
});

test('#670: a refusal after the start notice still ends the Execution with its code', async t => {
  assert.deepEqual(await launchWith(t, child => ended(child, started, { kind: 'worker-error', code: 'WORKER_SKILL_PACK_DRIFT' })), {
    status: 'failure',
    code: 'WORKER_SKILL_PACK_DRIFT',
  });
});

test('a Builder the Harness rate limit interrupted completes with its code and the SDK error class; the secret receiver lets the result pass', async t => {
  const completed = await launchWith(t, child =>
    ended(child, started, {
      kind: 'worker-result',
      status: 'interrupted',
      receipt: started.receipt,
      harnessFailure: 'rate-limit',
      sdkError: 'overloaded',
    }),
  );
  assert.deepEqual(
    {
      status: 'status' in completed ? completed.status : null,
      code: 'code' in completed ? completed.code : null,
      sdkError: 'sdkError' in completed ? completed.sdkError : null,
    },
    { status: 'failure', code: 'WORKER_HARNESS_RATE_LIMIT', sdkError: 'overloaded' },
  );
});

test('a Builder the Harness interrupted completes with the code its failure has, and a lack of credits carries no reset to wait for', async t => {
  const codes = {
    'credential-refused': 'WORKER_CREDENTIAL_REFUSED',
    'model-not-found': 'WORKER_MODEL_NOT_FOUND',
    'quota-limit': 'WORKER_HARNESS_QUOTA_LIMIT',
    'credits-exhausted': 'WORKER_HARNESS_CREDITS_EXHAUSTED',
    'rate-limit': 'WORKER_HARNESS_RATE_LIMIT',
    'provider-refused': 'WORKER_PROVIDER_REFUSED',
  } as const;
  for (const [harnessFailure, code] of Object.entries(codes)) {
    const completed = await launchWith(t, child =>
      ended(child, started, {
        kind: 'worker-result',
        status: 'interrupted',
        receipt: started.receipt,
        harnessFailure,
        quotaResetsAt: '2026-12-21T00:00:00.000Z',
      }),
    );
    assert.deepEqual(
      [
        'status' in completed ? completed.status : null,
        'code' in completed ? completed.code : null,
        'quotaResetsAt' in completed ? completed.quotaResetsAt : null,
      ],
      ['failure', code, harnessFailure === 'quota-limit' ? '2026-12-21T00:00:00.000Z' : null],
      harnessFailure,
    );
  }
});

test('#789: a Builder that yields for a boot swap without a session the owner can observe completes `boot-swap` with the concrete reason', async t => {
  const receipt = started.receipt;
  const yielded = { kind: 'worker-result', status: 'boot-swap', receipt, sessionTools: ['ask_user', 'bash', 'ticket_note', 'write'] };
  assert.deepEqual(await launchWith(t, child => ended(child, started, { ...yielded, sessionFile: null })), {
    status: 'boot-swap',
    receipt,
    sessionRefusal: 'SESSION_FILE_NOT_NAMED',
  });
  assert.deepEqual(await launchWith(t, child => ended(child, started, { ...yielded, sessionFile: '/elsewhere/session.jsonl' })), {
    status: 'boot-swap',
    receipt,
    sessionRefusal: 'SESSION_FILE_OUTSIDE_SESSIONS',
  });
});
