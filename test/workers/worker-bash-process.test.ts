import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { nativeOwner } from '../sandbox/native-owner.fixture.js';
import { piProfileId } from '../../src/contracts/index.js';
import type { ToolContext } from '../../src/sandbox/index.js';
import { remainingMs } from '../runner/budget.js';

// The process boundary only: a session directory failure is an uncaught fault that ends the process with the refusal code alone. The
// spill under the worker's TMPDIR, a spill that cannot be opened and every capture failure that interrupts the session run by import in
// builder-bash-session.test.ts.
test('a session directory that fails under a native Bash call ends the worker process with the refusal code alone', { timeout: remainingMs() }, async t => {
  const context: ToolContext = {
    workId: 'bash-work',
    executionId: 'bash-exec',
    invocationId: 'bash-invocation',
    role: 'builder',
    environmentRef: 'bash-env',
    bootRef: 'bash-boot',
    phaseId: 'bash-phase',
  };
  const secret = 'segredo-🔒-ação';
  const source = Buffer.from('head π synthetic-secret synthetic-key ' + secret + '\ntail π');
  let guestCalls = 0;
  const f = await nativeOwner(context, {
    exec(argv, options) {
      guestCalls++;
      assert.deepEqual(argv, [
        '/usr/bin/env',
        '-i',
        'GIT_AUTHOR_NAME=Software Factory Builder',
        'GIT_AUTHOR_EMAIL=software-factory-builder@users.noreply.invalid',
        'GIT_COMMITTER_NAME=Software Factory Builder',
        'GIT_COMMITTER_EMAIL=software-factory-builder@users.noreply.invalid',
        'PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
        'HOME=/workspace/home',
        '/bin/bash',
        '-c',
        'umask 022; mkdir -p -m 700 "$HOME"; exec /bin/bash -c "$1"',
        'factory-builder',
        "printf 'syn''thetic-se''cret'; printf 'tail π' >&2",
      ]);
      assert.deepEqual(options.env, {});
      assert.equal(options.cwd, '/workspace');
      assert.equal(options.stdout, 'pipe');
      assert.equal(options.stderr, 'pipe');
      assert.equal(options.windowBytes, 65536);
      return {
        async *output() {
          const sessions = join(f.root, 'profile', 'sessions');
          await rename(sessions, sessions + '-held');
          await writeFile(sessions, 'not a directory', { mode: 0o600 });
          for (let offset = 0; offset < source.length; offset += 8191)
            yield {
              stream: offset % 2 ? ('stderr' as const) : ('stdout' as const),
              data: source.subarray(offset, offset + 8191),
            };
        },
        result: Promise.resolve({ exitCode: 0 }),
      };
    },
  });
  t.after(() => f.close());
  for (const value of ['synthetic-key', secret]) f.records.registerSecret(value);
  const directory = join(f.root, 'profile');
  await mkdir(directory, { mode: 0o700 });
  const recordsRoot = join(f.root, 'worker-records');
  for (const path of [join(directory, 'sessions'), recordsRoot, join(f.root, 't'), join(f.root, 'c')]) await mkdir(path, { mode: 0o700 });
  const bootstrap = {
    version: 1,
    context,
    endpoint: f.owner.endpoint,
    recordsRoot,
    knownSecrets: ['synthetic-secret', 'synthetic-key', secret],
    prompt: 'blocked-bash output.',
    profile: {
      id: piProfileId,
      directory,
      systemPrompt: 'Private UTF-8 Bash Builder fixture.',
      providerId: 'offline-fixture',
      modelId: 'reader',
      apiKey: 'synthetic-key',
      provider: {
        api: 'openai-completions',
        baseUrl: 'https://offline.invalid',
        models: [
          {
            id: 'reader',
            name: 'Reader',
            reasoning: false,
            input: ['text'],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: 100000,
            maxTokens: 1000,
          },
        ],
      },
    },
  };
  const child = fork(fileURLToPath(new URL('../../src/entrypoints/worker.js', import.meta.url)), [], {
    execPath: process.execPath,
    execArgv: ['--import', fileURLToPath(new URL('./fixtures/bash-provider-preload.js', import.meta.url))],
    env: { PATH: '', LANG: 'C', LC_ALL: 'C', NODE_DISABLE_COMPILE_CACHE: '1', TMPDIR: join(f.root, 't'), XDG_CACHE_HOME: join(f.root, 'c') },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  t.after(() => {
    if (child.exitCode === null) child.kill();
  });
  const messages: Record<string, unknown>[] = [];
  let output = '';
  child.stdout!.on('data', chunk => {
    output += String(chunk);
  });
  child.stderr!.on('data', chunk => {
    output += String(chunk);
  });
  child.on('message', message => {
    messages.push(message as Record<string, unknown>);
  });
  const exited = once(child, 'exit');
  child.send(bootstrap);
  const [code, signal] = await exited;
  assert.equal(signal, null);
  assert.equal(output, '');
  assert.equal(guestCalls, 1);
  assert.equal(messages.filter(message => message.kind === 'provider-request').length, 1);
  assert.equal(code, 1);
  assert.deepEqual(
    messages.filter(message => message.kind === 'worker-error'),
    [{ kind: 'worker-error', code: 'WORKER_PROCESS_FAILED' }],
  );
  assert.equal(
    messages.some(message => message.kind === 'worker-result'),
    false,
  );
});
