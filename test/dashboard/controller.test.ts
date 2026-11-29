import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chmod, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { controllerClient } from '../../src/dashboard/controller.js';
import { ControllerError } from '../../src/dashboard/observation.js';

// A raw socket in the controller's place that takes the query and never answers; the deadline is the test's to fire.
test('a query whose deadline fires is unavailable, while a controller that hangs up is incompatible', async t => {
  const root = await mkdtemp(join(tmpdir(), 'painel-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'run'), { mode: 0o700 });
  const endpoint = join(root, 'run', 'control.sock');
  let expire = () => {};
  let hangUp = false;
  const socket = await new Promise<Server>(done => {
    const server = createServer(connection =>
      connection.once('data', () => {
        if (hangUp) connection.destroy();
        else expire();
      }),
    ).listen(endpoint, () => done(server));
  });
  t.after(() => new Promise<void>(done => socket.close(() => done())));
  await chmod(endpoint, 0o600);
  const client = controllerClient(endpoint, fire => {
    expire = fire;
    return () => {};
  });
  const state = (expected: string) => (error: unknown) => error instanceof ControllerError && error.state === expected;
  await assert.rejects(client.inspect({ kind: 'status' }, null), state('unavailable'));
  hangUp = true;
  await assert.rejects(client.inspect({ kind: 'status' }, null), state('incompatible'));
  await assert.rejects(controllerClient(join(root, 'run', 'missing.sock')).inspect({ kind: 'status' }, null), state('unavailable'));
});
