import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, test } from 'node:test';
import { ended } from '../runner/budget.js';

// The normal activations whose owner state survives them share ONE public adapter→owner boot and its one VM; each activation is a
// new worker Node. Modes that abort or cut the owner's state keep their own boot (normal-oauth, normal-edit).
const activations: Record<string, { spawns: number; requests: number; events: Record<string, number> }> = {
  // Read nativo, STALE_TOOL_CONTEXT and a second child whose critical Records failure does not free its identity.
  worker: { spawns: 2, requests: 2, events: { read: 4, '"kind":"worker-started"': 1, '"kind":"worker-error"': 1 } },
  // Write mkdir/create/overwrite, WRITE_ROLE_DENIED.
  builder: {
    spawns: 1,
    requests: 2,
    events: { 'write-mkdir': 1, 'write-create': 2, 'write-overwrite': 2, read: 0, '"kind":"worker-started"': 1, '"kind":"worker-error"': 0 },
  },
  // Bash on the same owner VM: host spill, JSONL reopen, BASH_ROLE_DENIED.
  bash: { spawns: 1, requests: 2, events: { bash: 1, read: 0, '"kind":"worker-started"': 1, '"kind":"worker-error"': 0 } },
  // Native Edit capture→commit (BOM, CRLF, multibyte).
  'edit-complete': { spawns: 1, requests: 2, events: { 'edit-capture': 1, 'edit-create': 1, 'edit-commit': 1, '"kind":"provider-validated"': 2 } },
  // OAuth: ACK before auth, protected start, no token leak; http500 is the provider failure over the SDK's real HTTP.
  'oauth-success': { spawns: 1, requests: 2, events: { read: 1, 'secret-registration-metadata': 1 } },
  'oauth-http500': { spawns: 1, requests: 1, events: { read: 0, 'secret-registration-metadata': 1 } },
};
const names = Object.keys(activations);

type Boot = { root: string; code: number | null; output: string; audit: string[]; childPid: number | undefined };
let root: string | undefined;
after(async () => {
  if (root) await rm(root, { recursive: true, force: true });
});

async function bootOnce(): Promise<Boot> {
  root = await mkdtemp('/tmp/na-');
  const environment = `env-${createHash('sha256').update('producer-ordering-work').digest('hex')}`;
  const child = fork(fileURLToPath(new URL('../../src/entrypoints/adapter.js', import.meta.url)), [root, environment, `boot-${randomUUID()}`], {
    execArgv: ['--experimental-test-module-mocks', '--import', fileURLToPath(new URL('../sandbox/adapter-diagnostics-fixture.js', import.meta.url))],
    // No inherited environment and an empty PATH: nothing personal reaches the chain.
    env: {
      PATH: '',
      NODE_DISABLE_COMPILE_CACHE: '1',
      ADAPTER_DIAGNOSTIC_FIXTURE_MODE: 'normal-worker',
      NORMAL_ACTIVATIONS: names.join(','),
      ...(process.env.FACTORY_TEST_DEADLINE ? { FACTORY_TEST_DEADLINE: process.env.FACTORY_TEST_DEADLINE } : {}),
    },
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
  const audit = () => (existsSync(join(root!, 'audit')) ? readFileSync(join(root!, 'audit'), 'utf8').trim().split('\n') : []);
  // No fixed timeout: the chain's own end, bounded only by the runner budget (tree killed, last audit stage named).
  const { code } = await ended(child, () => audit().slice(-3).join(' | ') || 'no audit yet');
  return { root, code, output, audit: audit(), childPid: child.pid };
}
let shared: Promise<Boot> | undefined;

for (const name of names) {
  test(`public normal activation on the shared boot: ${name}`, async () => {
    const run = await (shared ??= bootOnce());
    const error = join(run.root, `mode-error-${name}`);
    assert.equal(existsSync(error), false, (existsSync(error) ? readFileSync(error, 'utf8') : run.output) + run.audit.join('\n'));
    const begin = run.audit.indexOf(`mode-begin:${name}`),
      end = run.audit.indexOf(`mode-end:${name}`);
    assert.ok(begin >= 0 && end > begin, run.output);
    // Only this activation's lines of the shared boot's audit.
    const lines = run.audit.slice(begin + 1, end);
    const count = (event: string) => lines.filter(line => (event.startsWith('"') ? line.includes(event) : line === event)).length;
    const expected = activations[name]!;
    assert.equal(count('worker-spawn'), expected.spawns);
    assert.equal(count('"kind":"provider-request"'), expected.requests);
    for (const [event, times] of Object.entries(expected.events)) assert.equal(count(event), times, event);
    assert.equal(count(`normal-${name.split('-')[0]}-passed`), 1);
    if (name === 'edit-complete') assert.equal(await readFile(join(run.root, 'edit-result'), 'utf8'), '﻿new\r\nsafe █\r\n');
    const result = JSON.parse(await readFile(join(run.root, `normal-worker-result-${name}.json`), 'utf8'));
    assert.notEqual(result.pid, run.childPid);
  });
}

test('the shared normal boot keeps one VM and ends cleanly after its last activation', async () => {
  const run = await (shared ??= bootOnce());
  assert.equal(run.code, 0, run.output);
  assert.equal(run.audit.filter(line => line === 'vm-create').length, 1, 'every activation uses the same owner VM');
  assert.equal(run.audit.filter(line => line === 'close').length, 1, 'the boot is closed once');
  assert.ok(run.audit.indexOf('close') > run.audit.indexOf(`mode-end:${names.at(-1)}`), 'after every activation');
  const spawns = Object.values(activations).reduce((sum, activation) => sum + activation.spawns, 0);
  assert.equal(run.audit.filter(line => line === 'worker-spawn').length, spawns, 'one new worker Node per activation');
  assert.doesNotMatch(
    run.audit.join('\n') + run.output,
    /synthetic-secret|synthetic-key|segredo-🔒-ação|oauth-access-canary|oauth-refresh-canary|unknown-http-secret-body/,
  );
});
