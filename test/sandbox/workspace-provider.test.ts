import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chmod, lstat, mkdir, mkdtemp, open, readlink, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createWorkspaceProvider } from '../../src/sandbox/workspace-provider.js';

/** The part of the SDK's RealFSProvider the workspace provider wraps: plain host calls under one root, as the SDK makes them. */
class HostProvider {
  constructor(readonly root: string) {}
  lstat = (path: string) => lstat(join(this.root, path));
  lstatSync = () => assert.fail('sync lstat not used');
  readlink = (path: string) => readlink(join(this.root, path));
  readlinkSync = () => assert.fail('sync readlink not used');
  realpath = (path: string) => realpath(join(this.root, path));
  realpathSync = () => assert.fail('sync realpath not used');
  open = (path: string, flags: string, mode?: number) => open(join(this.root, path), flags, mode);
  mkdir = (path: string, options?: { mode?: number }) => mkdir(join(this.root, path), options);
  chmod = (path: string, mode: number) => chmod(join(this.root, path), mode);
}

test('under the controller umask, what the guest creates through the VFS keeps its own mode, without group/other write or setuid', async t => {
  const root = await mkdtemp(join(tmpdir(), 'wp-'));
  const previous = process.umask(0o077);
  t.after(async () => {
    process.umask(previous);
    await rm(root, { recursive: true, force: true });
  });
  const provider = createWorkspaceProvider(HostProvider as never, root);
  const mode = async (path: string) => (await lstat(join(root, path))).mode & 0o7777;

  await provider.mkdir('/shared', { mode: 0o755 });
  await provider.mkdir('/private', { mode: 0o700 });
  await provider.mkdir('/open', { mode: 0o777 });
  await (await provider.open('/shared/file.txt', 'w', 0o644)).close();
  await (await provider.open('/shared/tool', 'w', 0o775)).close();
  assert.deepEqual(await Promise.all(['/shared', '/private', '/open', '/shared/file.txt', '/shared/tool'].map(mode)), [0o755, 0o700, 0o755, 0o644, 0o755]);

  // An existing file keeps its mode, whatever the create asks for; an open without a create mode changes nothing.
  await writeFile(join(root, 'kept.txt'), 'x', { mode: 0o600 });
  await (await provider.open('/kept.txt', 'w', 0o644)).close();
  await (await provider.open('/shared/file.txt', 'r+')).close();
  assert.deepEqual([await mode('/kept.txt'), await mode('/shared/file.txt')], [0o600, 0o644]);

  // A guest chmod never grants group/other write either.
  await provider.chmod('/shared/file.txt', 0o666);
  assert.equal(await mode('/shared/file.txt'), 0o644);
  // Nor a program that runs as its owner whoever starts it.
  await provider.chmod('/shared/tool', 0o6755);
  await (await provider.open('/shared/setuid', 'w', 0o4755)).close();
  assert.deepEqual([await mode('/shared/tool'), await mode('/shared/setuid')], [0o755, 0o755]);
});
