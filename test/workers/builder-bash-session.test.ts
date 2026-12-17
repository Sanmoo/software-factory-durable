import assert from 'node:assert/strict';
import { mkdir, readFile, readdir, rmdir, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { SessionManager } from '#factory-pi';
import { nativeOwner } from '../sandbox/native-owner.fixture.js';
import type { ToolContext } from '../../src/sandbox/index.js';
import { bashCommandMaxLength } from '../../src/contracts/index.js';
import { toolProjection } from '../../src/workers/worker-process.js';
import { offlineProvider, offlineSession } from './offline-session.fixture.js';

// A Builder session's native Bash, by import: its protected Host spill, a spill that cannot be opened, and every capture failure that
// interrupts the session without a next model turn. The forked worker keeps the spill under its inherited TMPDIR and the uncaught failure (worker-bash-process.test.ts).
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
const secrets = ['synthetic-secret', 'synthetic-key', secret];
const command = "printf 'syn''thetic-se''cret'; printf 'tail π' >&2";

const titles = {
  complete: 'spills its whole output to the protected Host temporary directory',
  'temp-failure': 'whose spill cannot be opened tells the model the full output was not saved, and the session goes on',
};
for (const mode of ['complete', 'temp-failure', 'binary', 'capture-failure', 'transport-loss'] as const)
  test(`a Builder session's native Bash ${mode === 'complete' || mode === 'temp-failure' ? titles[mode] : `${mode} interrupts the session without a next model turn`}`, async t => {
    const blocked = mode !== 'complete' && mode !== 'temp-failure';
    const source = Buffer.from('head π synthetic-secret synthetic-key ' + secret + '\n' + 'filtered output\n'.repeat(80000) + 'tail π');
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
          command,
        ]);
        assert.deepEqual(options.env, {});
        assert.equal(options.cwd, '/workspace');
        assert.equal(options.stdout, 'pipe');
        assert.equal(options.stderr, 'pipe');
        assert.equal(options.windowBytes, 65536);
        return {
          async *output() {
            if (mode === 'capture-failure') {
              const evidence = join(f.root, 'records', context.workId, 'evidence');
              for (const id of await readdir(evidence)) await mkdir(join(evidence, id, 'complete.json'), { mode: 0o700 });
            }
            if (mode === 'temp-failure') {
              await rmdir(temporary);
              await writeFile(temporary, 'not a directory', { mode: 0o600 });
            }
            if (mode === 'binary') {
              yield { stream: 'stdout' as const, data: Buffer.from([255]) };
              return;
            }
            if (mode === 'transport-loss') throw new Error('synthetic-secret synthetic-key ' + secret);
            for (let offset = 0; offset < source.length; offset += 8191)
              yield { stream: offset % 2 ? ('stderr' as const) : ('stdout' as const), data: source.subarray(offset, offset + 8191) };
          },
          result: Promise.resolve({ exitCode: 0 }),
        };
      },
    });
    t.after(() => f.close());
    for (const value of ['synthetic-key', secret]) f.records.registerSecret(value);
    // The SDK spills into the process temporary directory, the worker's private TMPDIR.
    const temporary = join(f.root, 't');
    await mkdir(temporary, { mode: 0o700 });
    const previous = process.env.TMPDIR;
    process.env.TMPDIR = temporary;
    t.after(() => {
      if (previous === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = previous;
    });
    let next = '';
    const provider = offlineProvider(t, (body, request) => {
      assert.doesNotMatch(body, /synthetic-secret|synthetic-key|segredo-🔒-ação/);
      assert.match(body, /"name":"bash"/);
      assert.match(body, /"name":"write"/);
      assert.doesNotMatch(body, /"name":"(?:read|edit)"/);
      if (request === 2) assert.match(body, /tail π/);
      if (request === 2) next = body;
      return request === 1 ? { toolCalls: [{ id: 'bash-run', name: 'bash', arguments: { command } }] } : { text: 'Offline Bash complete.' };
    });
    const session = await offlineSession(f, context, secrets);
    const result = await session.activate('Run Bash output.');
    assert.equal(guestCalls, 1);
    assert.equal(provider.requests(), blocked ? 1 : 2);
    assert.equal(result.status, blocked ? 'interrupted' : 'completed');
    assert.equal('cause' in result, false, 'an interruption whose cause the Host does not know carries none');
    const reopened = SessionManager.open(String(result.sessionFile), join(session.directory, 'sessions'));
    const tools = reopened.buildSessionContext().messages.filter(message => message.role === 'toolResult');
    assert.equal(tools.length, 1);
    if (mode === 'temp-failure') {
      assert.match(next, /The full output was not saved: repeat the command with a smaller selection/);
      assert.doesNotMatch(next, /Full output:|Could not save|ENOTDIR/);
    }
    if (mode === 'complete') {
      assert.match(JSON.stringify(tools), /tail π/);
      const spill = (await readdir(temporary, { recursive: true, withFileTypes: true })).filter(entry => entry.isFile());
      assert.equal(spill.length, 1);
      const path = join(spill[0]!.parentPath, spill[0]!.name);
      assert.equal((await stat(path)).mode & 0o777, 0o600);
      const full = await readFile(path, 'utf8');
      assert.ok(Buffer.byteLength(full) > 1024 * 1024);
      assert.match(full, /head π █ █ █/);
      assert.match(full, /tail π$/);
      assert.match(JSON.stringify(tools), /Full output:/);
    }
    for (const entry of await readdir(f.root, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const bytes = await readFile(join(entry.parentPath, entry.name));
      for (const value of secrets) assert.equal(bytes.includes(Buffer.from(value)), false, entry.name);
    }
    for (const value of secrets) assert.equal(JSON.stringify(result).includes(value), false);
  });

test('a hosted Builder session refuses a command over the length limit without interruption and runs the next command', async t => {
  const commands: string[] = [];
  const f = await nativeOwner(context, {
    exec(argv) {
      commands.push(argv.at(-1)!);
      return {
        async *output() {
          yield { stream: 'stdout' as const, data: Buffer.from('ran\n') };
        },
        result: Promise.resolve({ exitCode: 0 }),
      };
    },
  });
  const projection = await toolProjection(f.owner.endpoint, context, f.authority.signal);
  t.after(async () => {
    projection.close();
    await f.close();
  });
  const longest = ':'.repeat(bashCommandMaxLength);
  const provider = offlineProvider(t, (body, request) => {
    assert.doesNotMatch(body, /synthetic-secret|synthetic-key|segredo-🔒-ação/);
    if (request === 1) return { toolCalls: [{ id: 'bash-too-long', name: 'bash', arguments: { command: longest + ':' } }] };
    if (request === 2) {
      assert.match(body, /BASH_COMMAND_TOO_LONG:/);
      assert.match(body, /nothing ran and the session goes on/);
      assert.match(body, /cat >> /);
      assert.doesNotMatch(body, /BASH_EFFECTS_OR_CAPTURE_UNKNOWN/);
      return { toolCalls: [{ id: 'bash-longest', name: 'bash', arguments: { command: longest } }] };
    }
    assert.match(body, /ran\\n/);
    return { text: 'Offline long command complete.' };
  });
  const session = await offlineSession(f, context, secrets, { sandbox: projection.sandbox });
  const result = await session.activate('Run a long Bash command.');
  assert.equal(provider.requests(), 3);
  assert.deepEqual(commands, [longest]);
  assert.equal(result.status, 'completed');
  assert.equal('cause' in result, false);
  const reopened = SessionManager.open(String(result.sessionFile), join(session.directory, 'sessions'));
  const tools = reopened.buildSessionContext().messages.filter(message => message.role === 'toolResult');
  assert.equal(tools.length, 2);
  assert.match(JSON.stringify(tools[0]), /BASH_COMMAND_TOO_LONG:/);
  assert.match(JSON.stringify(tools[1]), /ran/);
});

test('a command timeout interrupts the Builder session with its cause: the command secret-filtered and cut at a fixed bound, the timeout and the duration', async t => {
  const f = await nativeOwner(context, {
    exec(_argv, options) {
      const stopped = new Promise<void>(resolve => options.signal.addEventListener('abort', () => resolve(), { once: true }));
      return {
        async *output() {
          await stopped;
        },
        result: Promise.resolve({ exitCode: 0 }),
      };
    },
  });
  t.after(() => f.close());
  const long = `GITHUB_TOKEN=${secret} ./gradlew test ` + 'x'.repeat(600);
  const commandSeconds = 0.01; // the bash tool's own command limit, made to expire: not a wait of this test
  offlineProvider(t, () => ({ toolCalls: [{ id: 'bash-build', name: 'bash', arguments: { command: long, timeout: commandSeconds } }] }));
  const session = await offlineSession(f, context, secrets);
  const result = (await session.activate('Build.')) as { status: string; cause?: { command: string; durationMs: number } };
  assert.equal(result.status, 'interrupted');
  const filtered = `GITHUB_TOKEN=█ ./gradlew test ${'x'.repeat(600)}`.slice(0, 512);
  assert.deepEqual({ ...result.cause, durationMs: 0 }, { kind: 'command-timeout', command: filtered, timeoutSeconds: 0.01, durationMs: 0 });
  assert.ok(result.cause!.durationMs >= 10);
  for (const value of secrets) assert.equal(JSON.stringify(result).includes(value), false);
});
