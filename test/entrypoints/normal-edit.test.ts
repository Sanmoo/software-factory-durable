import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, test } from 'node:test';
import { ended } from '../runner/budget.js';

// Two boots: `complete` edits and commits through the owner; `eof` cuts the worker's IPC during the capture, so it keeps its own boot.
// The Edit decisions (tool offer, source bound, refusals, mismatch, uncertainty) are proven by the worker, sandbox and Unit tests.
const modes = ['complete', 'eof'];

type Chain = { root: string; code: number | null; output: string; audit: string[] };
const roots: string[] = [];
after(async () => {
  await Promise.all(roots.map(root => rm(root, { recursive: true, force: true })));
});

async function chain(modes: string): Promise<Chain> {
  const root = await mkdtemp('/tmp/ne-');
  roots.push(root);
  const environment = `env-${createHash('sha256').update('producer-ordering-work').digest('hex')}`;
  const child = fork(fileURLToPath(new URL('../../src/entrypoints/adapter.js', import.meta.url)), [root, environment, `boot-${randomUUID()}`], {
    execArgv: ['--experimental-test-module-mocks', '--import', fileURLToPath(new URL('../sandbox/adapter-diagnostics-fixture.js', import.meta.url))],
    env: { ...process.env, ADAPTER_DIAGNOSTIC_FIXTURE_MODE: 'normal-worker', TASK114_EDIT: modes, NODE_DISABLE_COMPILE_CACHE: '1' },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    detached: true,
  });
  let output = '';
  child.stdout!.on('data', data => {
    output += data;
  });
  child.stderr!.on('data', data => {
    output += data;
  });
  // No fixed 15 s per-test timeout (expired at ci load 18): the chain's own end, bounded by the runner budget.
  const { code } = await ended(child, () => {
    try {
      return readFileSync(join(root, 'audit'), 'utf8').trim().split('\n').slice(-3).join(' | ');
    } catch {
      return 'no audit yet';
    }
  });
  return { root, code, output, audit: existsSync(join(root, 'audit')) ? (await readFile(join(root, 'audit'), 'utf8')).trim().split('\n') : [] };
}
for (const mode of modes) {
  test(`normal public Host -> owner -> new Node native Edit: ${mode}`, async () => {
    const run = await chain(mode);
    assert.equal(run.code, 0, run.output + '\n' + run.audit.join('\n'));
    const { audit } = run;
    const complete = mode === 'complete';
    assert.equal(audit.filter(x => x === 'worker-spawn').length, 1);
    assert.equal(audit.filter(x => x.includes('"kind":"provider-request"')).length, complete ? 2 : 1);
    assert.equal(audit.filter(x => x.includes('"kind":"provider-validated"')).length, audit.filter(x => x.includes('"kind":"provider-request"')).length);
    assert.equal(audit.filter(x => x === 'edit-capture').length, 1);
    assert.equal(audit.filter(x => x === 'edit-create').length, complete ? 1 : 0);
    assert.equal(audit.filter(x => x === 'edit-commit').length, complete ? 1 : 0);
    if (complete) assert.equal(await readFile(join(run.root, 'edit-result'), 'utf8'), '\ufeffnew\r\nsafe █\r\n');
    assert.ok(audit.includes('normal-edit-passed'));
    assert.equal(audit.filter(line => line === 'close').length, 1, 'the boot is closed once');
    assert.doesNotMatch(run.output, /synthetic-secret|synthetic-key/);
  });
}
