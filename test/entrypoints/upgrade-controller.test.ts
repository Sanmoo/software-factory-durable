import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { test } from 'node:test';
import { inspectStorage } from '../../src/control/index.js';
import { remainingMs } from '../runner/budget.js';
import { frozenAt, fromOne, rootWithFormatOne } from './upgrade-storage.fixture.js';

// The controller owner's process boundary against an upgrade: its exit and code before it opens the storage, and the shared lock. The
// upgrade itself is proved in process in upgrade.test.ts.
const node = process.execPath;

test('the controller owner refuses an incomplete upgrade and an unmigrated storage before opening it; the upgrade shares the controller lock', async t => {
  const { root, context } = await rootWithFormatOne(t);
  const controller = 'dist/src/entrypoints/controller.js';
  const ownerRun = () => spawnSync(node, [controller, root], { encoding: 'utf8', timeout: remainingMs() });
  const migrationRequired = ownerRun();
  assert.equal(migrationRequired.status, 2, migrationRequired.stderr);
  assert.equal(JSON.parse(migrationRequired.stderr.trim().split('\n').at(-1)!).code, 'STORAGE_MIGRATION_REQUIRED');
  await frozenAt(context, 'journal', fromOne);
  const before = await inspectStorage(context.storagePath);
  const incomplete = ownerRun();
  assert.equal(incomplete.status, 2);
  assert.equal(JSON.parse(incomplete.stderr.trim().split('\n').at(-1)!).code, 'UPGRADE_INCOMPLETE');
  assert.deepEqual(await inspectStorage(context.storagePath), before, 'storage not opened');
  // The upgrade owner of a development checkout refuses: it is not a release (nothing changed).
  const development = spawnSync(node, [controller, root, 'upgrade', 'status'], { encoding: 'utf8', timeout: remainingMs() });
  assert.equal(development.status, 2);
  assert.equal(JSON.parse(development.stderr.trim().split('\n').at(-1)!).code, 'UPGRADE_TARGET_INVALID');
  // While another owner holds the canonical lock, the upgrade cannot run (no takeover).
  const holder = spawnSync('flock', ['--exclusive', '--nonblock', join(root, 'data', 'control.lock'), node, controller, root, 'upgrade', 'status'], {
    encoding: 'utf8',
    timeout: remainingMs(),
  });
  assert.equal(holder.status, 73, holder.stderr);
});
