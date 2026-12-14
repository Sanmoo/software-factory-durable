import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { workerProfileRoots } from '../../src/workers/triager-session.js';

test('an installation that never ran a Work keeps the credential store apart from the Triage and Retro profiles only', async t => {
  const root = await mkdtemp(join(tmpdir(), 'factory-roots-'));
  t.after(() => rm(root, { recursive: true }));
  await mkdir(join(root, 'triage'));
  assert.deepEqual(workerProfileRoots(root), [join(root, 'triage')]);
  await mkdir(join(root, 'r'));
  assert.deepEqual(workerProfileRoots(root), [join(root, 'r'), join(root, 'triage')]);
  await mkdir(join(root, 'retro'));
  assert.deepEqual(workerProfileRoots(root), [join(root, 'r'), join(root, 'triage'), join(root, 'retro')]);
});
