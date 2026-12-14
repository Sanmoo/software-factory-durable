import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { openControl, type ControlStatus } from '../../src/control/index.js';
import { openStore } from '../../src/control/durable/store.js';
import { installation } from '../../src/control/durable/documents.js';
import { githubDoubles, manualClock, scope, type Remote } from './doubles.js';
import { remainingMs, untilHolds } from '../runner/budget.js';

// The automatic pause a former Release recorded for an application of a Factory definition no longer exists: it is discarded at the start of
// the controller, and the installation it belonged to is not paused by it.

test('the automatic pause a former Release recorded is discarded at the start, and the installation is not paused', { timeout: remainingMs() }, async t => {
  const remote: Remote = { pulls: {}, issues: [] };
  const github = githubDoubles(remote);
  const dir = await mkdtemp(join(tmpdir(), 'factory-definition-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const storagePath = join(dir, 'control.sqlite');
  // A storage the former Release stopped with the automatic pause of an application recorded on it.
  const before = await openControl({ storagePath, runtimeInventory: 'empty' });
  const stopping = new AbortController();
  const ended = before.run(stopping.signal);
  stopping.abort();
  await ended;
  const store = await openStore(storagePath);
  await store.session.commit(async tx => {
    const document = await tx.doc(installation);
    (document as unknown as { factoryDefinitionPause?: unknown }).factoryDefinitionPause = { commit: '3'.repeat(40) };
  }, BACKGROUND_CONTEXT);
  await store.close();

  const time = manualClock();
  const control = await openControl({
    storagePath,
    runtimeInventory: 'empty',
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
    if (!stop.signal.aborted) stop.abort();
    await running;
  });
  await untilHolds('the controller answers', async () => 'controller_run_id' in (await control.inspect({ kind: 'status' })), 5);
  const status = (await control.inspect({ kind: 'status' })) as ControlStatus;
  assert.equal(status.paused, false, 'the pause a former Release left for an application is discarded at the start');
  stop.abort();
  await running;
  const after = await openStore(storagePath);
  t.after(() => after.close().catch(() => {}));
  const kept = await after.session.snapshot(installation, BACKGROUND_CONTEXT);
  assert.equal('factoryDefinitionPause' in (kept as unknown as Record<string, unknown>), false, 'nothing of it stays in the storage');
});
