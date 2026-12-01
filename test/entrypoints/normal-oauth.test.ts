import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, test } from 'node:test';
import { ended } from '../runner/budget.js';

// Modes that cut the owner's state mid-request keep a boot each; success and http500 run on the shared boot of normal-activations.
// The worker's decisions (limits, launch schema, secret scan, provider failure labels) are Unit rules.
const modes = ['deadline', 'abort'];

type Chain = { root: string; code: number | null; output: string; audit: string; childPid: number | undefined };
const roots: string[] = [];
after(async () => {
  await Promise.all(roots.map(root => rm(root, { recursive: true, force: true })));
});

async function chain(mode: string): Promise<Chain> {
  const root = await mkdtemp('/tmp/no-');
  roots.push(root);
  const environment = `env-${createHash('sha256').update('producer-ordering-work').digest('hex')}`;
  const child = fork(fileURLToPath(new URL('../../src/entrypoints/adapter.js', import.meta.url)), [root, environment, `boot-${randomUUID()}`], {
    execArgv: ['--experimental-test-module-mocks', '--import', fileURLToPath(new URL('../sandbox/adapter-diagnostics-fixture.js', import.meta.url))],
    env: { ...process.env, ADAPTER_DIAGNOSTIC_FIXTURE_MODE: 'normal-worker', TASK178_OAUTH: mode, NODE_DISABLE_COMPILE_CACHE: '1' },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    detached: true,
  });
  let output = '';
  child.stdout?.on('data', data => {
    output += data;
  });
  child.stderr?.on('data', data => {
    output += data;
  });
  // No fixed per-test timeout: the chain's own end, bounded only by the runner budget (tree killed, last audit stage named).
  const { code } = await ended(child, () => {
    try {
      return readFileSync(join(root, 'audit'), 'utf8').trim().split('\n').slice(-3).join(' | ');
    } catch {
      return 'no audit yet';
    }
  });
  return { root, code, output, audit: existsSync(join(root, 'audit')) ? await readFile(join(root, 'audit'), 'utf8') : '', childPid: child.pid };
}
for (const mode of modes) {
  test(`OAuth public normal activation: ${mode}`, async t => {
    const run = await chain(mode);
    assert.equal(run.code, 0, run.output);
    const { audit } = run;
    const result = JSON.parse(await readFile(join(run.root, 'normal-worker-result.json'), 'utf8'));
    assert.equal(audit.split('\n').filter(x => x === 'worker-spawn').length, 1);
    assert.equal(audit.split('\n').filter(x => x.includes('"kind":"provider-request"')).length, 1);
    assert.equal(audit.split('\n').filter(x => x === 'read').length, 0, 'native tool dispatch limit is before adapter');
    assert.match(audit, /secret-registration-metadata/);
    assert.match(audit, /normal-oauth-passed/);
    assert.doesNotMatch(audit + run.output, /oauth-access-canary|oauth-refresh-canary|unknown-http-secret-body|unknown-abort-secret/);
    assert.notEqual(result.pid, run.childPid);
    t.diagnostic(JSON.stringify({ mode, ...result.counts }));
  });
}
