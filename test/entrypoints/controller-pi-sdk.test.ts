import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readdir, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { prepareControllerLock } from '../../src/platform/host/index.js';
import { remainingMs } from '../runner/budget.js';
import { prepareController } from './controller-configuration.js';

// The owner loads the pi SDK only when a Pi session opens, never at its start; a missing SDK still refuses the start, before the storage
// opens, as when the owner loaded it. The owner runs under flock as the launcher runs it, with the main file of the SDK absent for it.
const owner = resolve('dist/src/entrypoints/controller/owner.js');
const absentPiSdk = resolve('dist/test/workers/pi-sdk-index-absent.js');

test('the controller refuses to start, before the storage opens, when the main file of the pi SDK is absent', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'factory-owner-pi-sdk-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  await prepareController(root);
  const lock = join(root, 'data', 'control.lock');
  await prepareControllerLock(lock);
  const result = spawnSync('flock', ['--exclusive', '--nonblock', '--no-fork', lock, process.execPath, '--import', absentPiSdk, owner, root], {
    encoding: 'utf8',
    timeout: remainingMs(),
    env: { PATH: process.env.PATH ?? '', LANG: 'C', LC_ALL: 'C' },
  });
  assert.equal(result.status, 3, result.stderr);
  const failure = JSON.parse(result.stderr.trim().split('\n').at(-1)!);
  assert.deepEqual([failure.code, failure.cause], ['CONTROLLER_START_FAILED', 'PI_SDK_UNRESOLVED']);
  assert.deepEqual((await readdir(join(root, 'data'))).sort(), ['control.lock']);
  assert.deepEqual(await readdir(join(root, 'run')), []);
});
