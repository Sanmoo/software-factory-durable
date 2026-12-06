import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import net from 'node:net';
import { join } from 'node:path';
import { inventoryRuntime } from '../../src/sandbox/index.js';

// Ticket 26: read-only host inventory over temporary private trees (no command).
test('inventoryRuntime reports cache states, every entry of environments/ and every unclassified run/ entry, and changes nothing', async () => {
  const root = await mkdtemp(join(tmpdir(), 'factory-inventory-'));
  try {
    for (const name of ['environments', 'run', 'data']) await mkdir(join(root, name), { mode: 0o700 });
    await mkdir(join(root, 'environments', `env-${'0'.repeat(64)}`), { mode: 0o700 });
    const own = net.createServer();
    await new Promise<void>(resolve => own.listen(join(root, 'run', 'factory.sock'), resolve));
    await writeFile(join(root, 'run', 'control.sock'), ''); // not a socket: unknown
    await writeFile(join(root, 'run', 'leftover'), '');
    await mkdir(join(root, 'cache', 'git'), { recursive: true, mode: 0o700 });
    await writeFile(join(root, 'cache', 'git', '3.state.json'), JSON.stringify({ version: 1, state: 'mutating' }), { mode: 0o600 });
    await writeFile(join(root, 'cache', 'git', '4.state.json'), JSON.stringify({ version: 1, state: 'idle' }), { mode: 0o600 });
    await writeFile(join(root, 'cache', 'git', '5.state.json'), 'garbage', { mode: 0o600 });
    const before = await readdir(join(root, 'cache', 'git'));
    const listed = await inventoryRuntime(root);
    assert.deepEqual(listed.cache, [
      { repositoryId: 3, state: 'preparing' },
      { repositoryId: 4, state: 'idle' },
      { repositoryId: 5, state: 'unknown' },
    ]);
    assert.deepEqual(
      listed.unknown,
      [`environments/env-${'0'.repeat(64)}`, 'run/control.sock', 'run/leftover'],
      'an own socket is known; a non-socket under its name is not',
    );
    await new Promise(resolve => own.close(resolve));
    assert.deepEqual(await readdir(join(root, 'cache', 'git')), before);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('inventoryRuntime knows a leftover GitHub scratch directory of its own user and keeps every other run/ entry unknown', async () => {
  const root = await mkdtemp(join(tmpdir(), 'factory-inventory-'));
  try {
    await mkdir(join(root, 'run'), { mode: 0o700 });
    await mkdir(join(root, 'run', 'github-abc123', '.local', 'state', 'gh'), { recursive: true, mode: 0o700 });
    await writeFile(join(root, 'run', 'github-abc123', '.local', 'state', 'gh', 'device-id'), 'x');
    await mkdir(join(root, 'run', 'other-entry'), { mode: 0o700 });
    await writeFile(join(root, 'run', 'github-file01'), '');
    await symlink(join(root, 'run', 'github-abc123'), join(root, 'run', 'github-link01'));
    await mkdir(join(root, 'run', 'github-toolong'), { mode: 0o700 });
    const listed = await inventoryRuntime(root);
    assert.deepEqual(listed.unknown, ['run/github-file01', 'run/github-link01', 'run/github-toolong', 'run/other-entry']);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
