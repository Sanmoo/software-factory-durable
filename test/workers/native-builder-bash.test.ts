import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createSandbox, type ToolContext, type ToolProjection } from '../../src/sandbox/index.js';
import { nativeOwner } from '../sandbox/native-owner.fixture.js';
import { builderBash } from '../../src/workers/bash.js';
import { toolProjection } from '../../src/workers/worker-process.js';
import { allowedPush } from '../../src/workers/push-policy.js';
import { bashCommandMaxLength } from '../../src/contracts/index.js';

const context: ToolContext = {
  workId: 'bash-work',
  executionId: 'bash-exec',
  invocationId: 'bash-invocation',
  role: 'builder',
  environmentRef: 'bash-env',
  bootRef: 'bash-boot',
  phaseId: 'bash-phase',
};

test('native Bash custom exec streams ordered protected UTF-8 fragments including finish tail', async t => {
  const source = Buffer.from('α synthetic-secret stderr π tail');
  let streamFinished = false;
  let liveUpdate = false;
  const f = await nativeOwner(context, {
    exec(argv, options) {
      assert.deepEqual(
        argv,
        [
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
          'model command is data',
        ],
        "fixed Factory commit identity, never the model's or a human's",
      );
      assert.deepEqual(options.env, {});
      assert.equal(options.cwd, '/workspace');
      assert.equal(options.stderr, 'pipe');
      return {
        async *output() {
          for (let i = 0; i < source.length; i++)
            yield {
              stream: i % 2 ? ('stderr' as const) : ('stdout' as const),
              data: source.subarray(i, i + 1),
            };
          streamFinished = true;
        },
        result: Promise.resolve({ exitCode: 7 }),
      };
    },
  });
  t.after(() => f.close());
  const sentinel = join(f.root, 'host-model-sentinel');
  await writeFile(sentinel, 'untouched', { mode: 0o600 });
  const updates: string[] = [];
  const native = builderBash(context, createSandbox({ adapter: 'lambda', root: f.root, toolEndpoint: f.owner.endpoint }));
  const result = await native.execute(
    'bash-call',
    { command: 'model command is data' },
    undefined,
    update => {
      updates.push(JSON.stringify(update));
      if (!streamFinished && update.content.some(block => block.type === 'text' && block.text.length > 0)) liveUpdate = true;
    },
    { cwd: sentinel } as never,
  );
  assert.equal(await readFile(sentinel, 'utf8'), 'untouched');
  const text = JSON.stringify(result);
  assert.ok(text.includes('α █ stderr π tail'));
  assert.equal(text.includes('synthetic-secret'), false);
  assert.equal(updates.join('').includes('synthetic-secret'), false);
  assert.equal(liveUpdate, true);
  assert.equal(result.isError, true);
  assert.equal((result.structuredContent as { exit_code: number }).exit_code, 7);
});

test('native UTF-8/secret source literal fragments survive EVERY byte cut across stdout/stderr and finish tail', async t => {
  const secret = 'segredo-🔒-ação';
  const source = Buffer.from('α ' + secret + ' π ' + secret);
  let cut = 0;
  const f = await nativeOwner(context, {
    exec() {
      return {
        async *output() {
          yield { stream: 'stdout' as const, data: source.subarray(0, cut) };
          yield { stream: 'stderr' as const, data: source.subarray(cut) };
        },
        result: Promise.resolve({ exitCode: 0 }),
      };
    },
  });
  t.after(() => f.close());
  f.records.registerSecret(secret);
  const native = builderBash(context, createSandbox({ adapter: 'lambda', root: f.root, toolEndpoint: f.owner.endpoint }));
  for (cut = 0; cut <= source.length; cut++) {
    const result = await native.execute(`cut-${cut}`, { command: "printf 'seg''redo'" }, undefined, undefined, {} as never);
    assert.equal((result.structuredContent as { output: string }).output, 'α █ π █', `cut ${cut}`);
  }
  for (const entry of await readdir(f.root, { recursive: true, withFileTypes: true })) {
    if (entry.isFile()) assert.equal((await readFile(join(entry.parentPath, entry.name))).includes(Buffer.from(secret)), false);
  }
});

test('native tail and 1MiB structured readFullOutput use REAL protected HOST spill, not guest paths', async t => {
  const source = Buffer.from('head synthetic-secret\n' + 'protected output\n'.repeat(75000) + 'tail π');
  const f = await nativeOwner(context, {
    exec() {
      return {
        async *output() {
          for (let i = 0; i < source.length; i += 65536)
            yield {
              stream: 'stdout' as const,
              data: source.subarray(i, i + 65536),
            };
        },
        result: Promise.resolve({ exitCode: 0 }),
      };
    },
  });
  t.after(() => f.close());
  const previous = process.env.TMPDIR;
  process.env.TMPDIR = f.root;
  t.after(() => {
    if (previous === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previous;
  });
  const native = builderBash(context, createSandbox({ adapter: 'lambda', root: f.root, toolEndpoint: f.owner.endpoint }));
  const result = await native.execute('spill', { command: 'output only' }, undefined, undefined, {} as never);
  const structured = result.structuredContent as { output: string; truncated: boolean; full_output_path: string; exit_code: number };
  assert.equal(structured.exit_code, 0);
  assert.equal(structured.truncated, true);
  assert.match(structured.output, /^head █/);
  assert.match(structured.output, /bytes omitted/);
  assert.match(structured.output, /tail π$/);
  assert.ok(Buffer.byteLength(structured.output) <= 1024 * 1024 + 100);
  const details = result.details as { fullOutputPath: string; truncation: { truncated: boolean } };
  assert.equal(details.truncation.truncated, true);
  assert.equal(details.fullOutputPath, structured.full_output_path);
  assert.ok(details.fullOutputPath.startsWith(f.root + '/'));
  assert.equal((await stat(details.fullOutputPath)).mode & 0o777, 0o600);
  const full = await readFile(details.fullOutputPath, 'utf8');
  assert.equal(full, source.toString().replace('synthetic-secret', '█'));
});

for (const mode of ['null-exit', 'timeout', 'abort', 'callback-failure'] as const)
  test(`native Bash ${mode} revokes future calls; effects remain UNKNOWN`, async t => {
    let calls = 0;
    let abortRequested = false;
    const cancellation = new AbortController();
    const f = await nativeOwner(context, {
      exec(_argv, options) {
        calls++;
        const stopped = new Promise<void>(resolve =>
          options.signal.addEventListener(
            'abort',
            () => {
              abortRequested = true;
              resolve();
            },
            { once: true },
          ),
        );
        return {
          async *output() {
            if (mode === 'timeout' || mode === 'abort') {
              if (mode === 'abort') cancellation.abort();
              await stopped;
            } else yield { stream: 'stdout' as const, data: Buffer.from('safe output\n'.repeat(500)) };
          },
          result: Promise.resolve({ exitCode: mode === 'null-exit' ? null : 0 }),
        };
      },
    });
    t.after(() => f.close());
    let critical = 0;
    const native = builderBash(context, createSandbox({ adapter: 'lambda', root: f.root, toolEndpoint: f.owner.endpoint }), () => {
      critical++;
    });
    await assert.rejects(
      native.execute(
        'critical',
        { command: 'effect', ...(mode === 'timeout' ? { timeout: 0.01 } : {}) },
        cancellation.signal,
        mode === 'callback-failure'
          ? update => {
              if (JSON.stringify(update).includes('safe output')) throw new Error('synthetic-secret');
            }
          : undefined,
        {} as never,
      ),
      mode === 'timeout' ? /Command timed out/ : mode === 'abort' ? /Command aborted/ : /BASH_EFFECTS_OR_CAPTURE_UNKNOWN/,
    );
    assert.ok(critical > 0);
    await assert.rejects(native.execute('dependent', { command: 'never retry' }, undefined, undefined, {} as never), /BASH_INVOCATION_REVOKED/);
    assert.equal(calls, 1);
    if (mode === 'timeout') assert.equal(abortRequested, true, 'abort requested; external double proves no physical cessation');
  });

test('ticket 46: a timeout stays critical (no guest cessation exists) but the session abort it causes does not mask the timeout', async t => {
  // An exec without `terminate` only rejects the host session on abort: the guest process is never signalled, so cessation cannot be confirmed.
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
  // As in the Worker session: critical() aborts the session, which aborts this tool's signal.
  const session = new AbortController();
  let critical = 0;
  const causes: unknown[] = [];
  const native = builderBash(context, createSandbox({ adapter: 'lambda', root: f.root, toolEndpoint: f.owner.endpoint }), cause => {
    critical++;
    causes.push(cause);
    session.abort();
  });
  await assert.rejects(
    native.execute('build', { command: './gradlew test', timeout: 0.01 }, session.signal, undefined, {} as never),
    /^Error: Command timed out after 0\.01 seconds \(effects unknown\)$/,
  );
  assert.ok(critical > 0);
  // The Host's own cause of the interruption reaches the session: the command, the requested timeout and the measured duration.
  const [cause] = causes.filter(item => item !== undefined) as { kind: string; command: string; timeoutSeconds: number; durationMs: number }[];
  assert.deepEqual({ ...cause, durationMs: 0 }, { kind: 'command-timeout', command: './gradlew test', timeoutSeconds: 0.01, durationMs: 0 });
  assert.ok(Number.isInteger(cause!.durationMs) && cause!.durationMs >= 10, `measured ${cause!.durationMs} ms`);
});

test('a command that leaves a process in the background returns when its main process ends, taking the output already under way', async t => {
  const later = new Promise<void>(resolve => setTimeout(resolve, 200).unref());
  const f = await nativeOwner(context, {
    exec() {
      return {
        async *output() {
          yield { stream: 'stdout' as const, data: Buffer.from('main output') };
          // The main process ended; a background process that inherited the capture descriptors is still writing to it.
          await later;
          yield { stream: 'stderr' as const, data: Buffer.from('background output') };
          await new Promise(() => {});
        },
        result: Promise.resolve({ exitCode: 0 }),
      };
    },
  });
  t.after(() => f.close());
  const native = builderBash(context, createSandbox({ adapter: 'lambda', root: f.root, toolEndpoint: f.owner.endpoint }));
  const started = performance.now();
  const result = await native.execute('background', { command: 'sleep 60 & echo main output' }, undefined, undefined, {} as never);
  assert.ok(performance.now() - started < 10_000, `returned in ${Math.round(performance.now() - started)} ms`);
  assert.match(JSON.stringify(result), /main output[^]*background output/);
});

test('Bash role forging, stale phase/boot and administrative names cannot reach the VM', async t => {
  const f = await nativeOwner(context, {
    exec() {
      assert.fail('unauthorized guest execution');
    },
  });
  t.after(() => f.close());
  const sandbox = createSandbox({ adapter: 'lambda', root: f.root, toolEndpoint: f.owner.endpoint });
  const call = { name: 'bash' as const, command: 'denied', callId: 'deny' };
  for (const forged of [
    { ...context, role: 'standards' as const },
    { ...context, phaseId: 'stale' },
    { ...context, bootRef: 'stale' },
  ]) {
    assert.equal((await sandbox.executeTool(forged, call)).status, 'failure');
  }
  assert.equal((await sandbox.executeTool(context, { ...call, name: 'stop' } as never)).status, 'failure');
});

for (const role of ['standards', 'spec'] as const)
  test(`a ${role} binding claimed as a Builder is stale and does not reach the VM`, async t => {
    const reviewer = { ...context, role };
    const f = await nativeOwner(reviewer, {
      exec() {
        assert.fail('unauthorized guest execution');
      },
    });
    t.after(() => f.close());
    const sandbox = createSandbox({ adapter: 'lambda', root: f.root, toolEndpoint: f.owner.endpoint });
    const call = { name: 'bash' as const, command: 'must not run', callId: 'role-deny' };
    assert.deepEqual(await sandbox.executeTool({ ...reviewer, role: 'builder' }, call), { status: 'failure', code: 'STALE_TOOL_CONTEXT' });
  });

/** A guest that can end a program: the first command prints a line and runs until it is ended; every later command succeeds at once. */
async function endingOwner(confirmed: boolean) {
  const guest = { calls: 0, terminations: 0 };
  const f = await nativeOwner(context, {
    exec() {
      guest.calls++;
      if (guest.calls > 1)
        return {
          async *output() {
            yield { stream: 'stdout' as const, data: Buffer.from('next command ran\n') };
          },
          result: Promise.resolve({ exitCode: 0 }),
        };
      let end!: () => void;
      const ended = new Promise<void>(resolve => {
        end = resolve;
      });
      return {
        async *output() {
          yield { stream: 'stdout' as const, data: Buffer.from('partial test output\n') };
          await ended;
        },
        result: ended.then(() => ({ exitCode: null })),
        async terminate() {
          guest.terminations++;
          end();
          return confirmed;
        },
      };
    },
  });
  return { f, guest };
}

test('a command that outlives its timeout and is confirmed ended answers an error with the timeout, the duration and its partial output; the session goes on', async t => {
  const { f, guest } = await endingOwner(true);
  t.after(() => f.close());
  const causes: unknown[] = [];
  const native = builderBash(
    context,
    createSandbox({ adapter: 'lambda', root: f.root, toolEndpoint: f.owner.endpoint }),
    cause => causes.push(cause ?? 'critical'),
    false,
  );
  await assert.rejects(native.execute('hung', { command: 'npm test', timeout: 0.05 }, undefined, undefined, {} as never), (error: Error) => {
    assert.match(error.message, /partial test output/);
    assert.match(error.message, /Command timed out after 0\.05 seconds/);
    assert.match(error.message, /ran [0-9.]+ s/);
    assert.match(error.message, /ended with everything it started, except processes isolated with setsid/);
    return true;
  });
  assert.equal(guest.terminations, 1);
  assert.deepEqual(causes, []);
  const next = await native.execute('next', { command: 'git status' }, undefined, undefined, {} as never);
  assert.match(JSON.stringify(next.content), /next command ran/);
  assert.equal(guest.calls, 2);
});

test('a command that outlives its timeout and whose end is not confirmed still interrupts the session with the command-timeout cause', async t => {
  const { f, guest } = await endingOwner(false);
  t.after(() => f.close());
  const causes: unknown[] = [];
  const native = builderBash(context, createSandbox({ adapter: 'lambda', root: f.root, toolEndpoint: f.owner.endpoint }), cause => causes.push(cause));
  await assert.rejects(
    native.execute('hung', { command: 'npm test', timeout: 0.05 }, undefined, undefined, {} as never),
    /^Error: Command timed out after 0\.05 seconds \(effects unknown\)$/,
  );
  assert.equal(guest.terminations, 1);
  assert.equal((causes.find(cause => cause !== undefined) as { kind: string }).kind, 'command-timeout');
  await assert.rejects(native.execute('next', { command: 'git status' }, undefined, undefined, {} as never), /BASH_INVOCATION_REVOKED/);
  assert.equal(guest.calls, 1);
});

test('native Bash rejects invalid timeouts before guest execution', async t => {
  const f = await nativeOwner(context, {
    exec() {
      assert.fail('invalid timeout reached guest');
    },
  });
  t.after(() => f.close());
  const native = builderBash(context, createSandbox({ adapter: 'lambda', root: f.root, toolEndpoint: f.owner.endpoint }));
  for (const timeout of [0, -1, NaN, Infinity, 2147483.648]) {
    await assert.rejects(native.execute('bad-timeout', { command: 'anything', timeout }, undefined, undefined, {} as never), /Invalid timeout/);
  }
});

// Ticket 21 review HIGH: the Builder Host refuses any push but the exact leased one BEFORE the guest sees it (no effect, not critical).
test('the Builder Bash tool refuses a recaptured lease or a ref API write without reaching the guest; the invocation stays usable', async () => {
  const sent: string[] = [];
  let critical = false;
  const sandbox = {
    async executeTool(_context: ToolContext, call: { command?: string }) {
      sent.push(call.command ?? '');
      return { status: 'failure', code: 'INVALID_TOOL_CALL' };
    },
  } as unknown as ToolProjection;
  const policy = { branch: 'factory/3-0b9c6a52', expected: 'd'.repeat(40), head: 'e'.repeat(40) };
  const tool = builderBash(
    context,
    sandbox,
    () => {
      critical = true;
    },
    false,
    policy,
  );
  const recaptured = allowedPush({ ...policy, expected: '1'.repeat(40) });
  await assert.rejects(
    tool.execute('c1', { command: recaptured }, undefined, undefined, undefined as never),
    /PUSH_POLICY_DENIED: refused LOCALLY.*The only push allowed is exactly/,
  );
  await assert.rejects(
    tool.execute(
      'c2',
      { command: `gh api -X PATCH repos/a/b/git/refs/heads/${policy.branch} -f sha=${policy.head} -F force=true` },
      undefined,
      undefined,
      undefined as never,
    ),
    /PUSH_POLICY_DENIED/,
  );
  assert.deepEqual([sent, critical], [[], false], 'nothing reached the guest; not a critical failure');
  const none = builderBash(context, sandbox, () => {}, false);
  await assert.rejects(none.execute('c3', { command: allowedPush(policy) }, undefined, undefined, undefined as never), /no push is allowed/);
  assert.deepEqual(sent, []);
});

// The hosted worker's projection sends to the same owner server as connectReadTools; the server classifies an over-limit Bash call.
test('the hosted worker projection refuses a Bash command over the length limit as a call error; the next call runs', async t => {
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
  let critical = 0;
  const native = builderBash(context, projection.sandbox, () => {
    critical++;
  });
  const longest = ':'.repeat(bashCommandMaxLength);
  await assert.rejects(native.execute('too-long', { command: longest + ':' }, undefined, undefined, {} as never), (error: Error) => {
    assert.match(error.message, /^BASH_COMMAND_TOO_LONG: /);
    assert.match(error.message, new RegExp(`${bashCommandMaxLength + 1} characters, over the limit of ${bashCommandMaxLength}`));
    assert.match(error.message, /cat >> /);
    assert.doesNotMatch(error.message, /EFFECTS|UNKNOWN/);
    return true;
  });
  assert.deepEqual(commands, []);
  assert.equal(critical, 0);
  const next = await native.execute('longest', { command: longest }, undefined, undefined, {} as never);
  assert.match(JSON.stringify(next.content), /ran/);
  assert.deepEqual(commands, [longest]);
  assert.equal(critical, 0);
  assert.deepEqual(await projection.sandbox.executeTool(context, { name: 'bash', command: 'echo', timeout: -1, callId: 'invalid-timeout' } as never), {
    status: 'failure',
    code: 'INVALID_TOOL_CALL',
  });
  assert.equal(critical, 0);
});

// A command over the limit is refused before the Host sends it, as an error of this call only; the session goes on.
test('a Bash command over the length limit is refused without reaching the guest or the session; the next call runs', async t => {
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
  t.after(() => f.close());
  let critical = 0;
  const native = builderBash(context, createSandbox({ adapter: 'lambda', root: f.root, toolEndpoint: f.owner.endpoint }), () => {
    critical++;
  });
  assert.match(native.description, new RegExp(`${bashCommandMaxLength} characters`));
  const longest = ':'.repeat(bashCommandMaxLength);
  await native.execute('longest', { command: longest }, undefined, undefined, {} as never);
  assert.deepEqual(commands, [longest]);
  await assert.rejects(native.execute('too-long', { command: longest + ':' }, undefined, undefined, {} as never), (error: Error) => {
    assert.match(error.message, /^BASH_COMMAND_TOO_LONG: /);
    assert.match(error.message, new RegExp(`${bashCommandMaxLength + 1} characters, over the limit of ${bashCommandMaxLength}`));
    assert.match(error.message, /cat >> /);
    assert.doesNotMatch(error.message, /EFFECTS|UNKNOWN|write tool/);
    return true;
  });
  assert.equal(critical, 0);
  assert.deepEqual(commands, [longest]);
  const next = await native.execute('next', { command: 'git status' }, undefined, undefined, {} as never);
  assert.match(JSON.stringify(next.content), /ran/);
  assert.deepEqual(commands, [longest, 'git status']);
  assert.equal(critical, 0);
});
