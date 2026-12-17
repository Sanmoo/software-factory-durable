import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openStore } from './flow-storage.js';
import { admitTicket, initialize, recordDependencies } from '../../src/control/durable/admission.js';
import { readWork } from '../../src/control/durable/work-record.js';
import { admitExecution } from '../../src/control/durable/execution.js';
import { recordPhaseEvent } from '../../src/control/durable/execution-phases.js';
import { reconcileBoot } from '../../src/control/durable/recovery.js';
import { observePreservation } from '../../src/control/durable/conductor.js';
import type { AdapterExecutionPorts } from '../../src/control/types.js';
import type { BootRef, EnvironmentRef } from '../../src/sandbox/index.js';
import { scope, ticket } from './doubles.js';
import { readHost, recoveryDoubles, workerWritesSettled } from './recovery-doubles.js';

// Integration level: real Pi Durable/SQLite records and the file-backed sandbox double of the recovery doubles, handed to Control as the
// only configured adapter (`kept`). The Execution under test ran on `retired`, an adapter the configuration no longer lists: what the
// Sandbox knows of it is unavailable, never read through the configured adapter. NOT evidence of a real VM.
const request = { ticket: 'https://github.com/acme/project/issues/1', repository: 'acme/project', base: 'main', branch: 'factory/1-x', policies: {} };
const grant = {
  role: 'builder' as const,
  purpose: 'builder-start' as const,
  repository: 'acme/project',
  repositoryId: 3,
  installationId: 2,
  permissions: { contents: 'read' as const },
  issuedAt: 'a',
  expiresAt: 'b',
};

async function harness(t: { after(fn: () => Promise<void>): void }) {
  const dir = await mkdtemp(join(tmpdir(), 'factory-recorded-sandbox-'));
  const opened = await openStore(join(dir, 'c.sqlite'));
  t.after(async () => {
    await opened.close();
    await workerWritesSettled(dir);
    await rm(dir, { recursive: true, force: true });
  });
  const { session } = opened;
  await initialize(session);
  const doubles = recoveryDoubles(dir, [], { world: { pulls: {}, issues: [] }, observe: true });
  const ports: AdapterExecutionPorts = { ...doubles.ports, sandboxes: doubles.ports.sandboxes.map(item => ({ ...item, adapter: 'kept' })) };
  /** A Work whose Execution booted on `adapter` and whose activation was confirmed, with no start receipt: interrupted. */
  const interrupted = async (adapter: string) => {
    const admitted = await admitTicket(session, {
      ticket: ticket(1),
      repository: { repository: 'acme/project', repositoryId: 3, base: 'main' },
      observedAt: new Date().toISOString(),
      label: { id: 55, name: 'ready-for-agent' },
      publication: { observedAt: new Date().toISOString(), limitations: [] },
    });
    assert.ok(admitted.kind === 'admitted');
    const { work_id } = admitted;
    const now = new Date().toISOString();
    await recordDependencies(session, work_id, {
      evaluationId: 'ev-a1',
      attemptId: 'a1',
      source: 'github-rest',
      observedAt: now,
      evaluatedAt: now,
      access: [],
      completeness: 'complete',
      conclusion: 'satisfied',
      blockers: [],
      reasons: [],
      limitations: [],
    });
    const reserved = await admitExecution(session, { work_id, attemptId: 'a1', adapters: [{ adapter, capacity: 1 }], authorizationObservedAt: 'now', request });
    assert.ok(reserved.kind === 'reserved');
    const { executionId } = reserved.execution;
    await recordPhaseEvent(session, work_id, executionId, {
      phase: 'prepare',
      event: { kind: 'prepared' },
      execution: current => {
        current.dispatch.environment = 'env-retired';
      },
    });
    await recordPhaseEvent(session, work_id, executionId, {
      phase: 'start',
      event: { kind: 'booted' },
      execution: current => {
        current.dispatch.boot = 'boot-retired';
      },
    });
    const confirmed = await recordPhaseEvent(session, work_id, executionId, {
      phase: 'credential',
      event: { kind: 'credential-confirmed', resume: false },
      activation: { attemptId: 'a1', credential: grant, promptSha256: 'sha-1', session: null, bootNotice: null },
    });
    assert.equal(confirmed.kind, 'recorded');
    return { work_id, executionId };
  };
  const sandboxCalls = () => readHost(dir).log.filter(item => ['observe', 'stop', 'preservation-gate', 'channel-report', 'usage'].includes(item.kind));
  return { session, ports, interrupted, sandboxCalls };
}

test('the boot reconciliation of an Execution on a retired adapter never throws: its cessation is unconfirmed, naming the adapter not configured, and nothing is stopped or claimed lost through another adapter', async t => {
  const h = await harness(t);
  const { work_id, executionId } = await h.interrupted('retired');

  const view = await reconcileBoot({ session: h.session, ports: h.ports, controllerRunId: 'run-1', inventory: 'empty', live: () => false });

  assert.deepEqual([view.reconciled, view.ceased, view.unconfirmed], [1, 0, 1]);
  const work = (await readWork(h.session, work_id))!;
  assert.equal(work.execution!.executionId, executionId);
  const recovery = work.execution!.recovery!.at(-1)!;
  assert.deepEqual(recovery.cessation, { result: 'unconfirmed', basis: 'adapter-not-configured', environment: 'env-retired', boot: 'boot-retired' });
  assert.equal(work.losses?.length ?? 0, 0, 'what an unobservable boot held is never claimed lost');
  assert.deepEqual(h.sandboxCalls(), [], 'the configured adapter never sees the boot of the retired one');
});

test('the preservation observation of an Execution on a retired adapter is unavailable, naming the adapter not configured, without asking another adapter', async t => {
  const h = await harness(t);
  const work = { repository: { repository: 'acme/project', repositoryId: 3, base: 'main' } };
  const at = { environment: 'env-retired' as EnvironmentRef, boot: 'boot-retired' as BootRef, branch: request.branch };

  assert.deepEqual(await observePreservation(h.ports, [scope], work, { ...at, adapter: 'retired' }), {
    status: 'unavailable',
    code: 'SANDBOX_ADAPTER_NOT_CONFIGURED',
  });
  assert.deepEqual(await observePreservation(h.ports, [scope], work, { ...at, adapter: undefined }), {
    status: 'unavailable',
    code: 'SANDBOX_ADAPTER_NOT_RECORDED',
  });
  assert.deepEqual(h.sandboxCalls(), []);
});
