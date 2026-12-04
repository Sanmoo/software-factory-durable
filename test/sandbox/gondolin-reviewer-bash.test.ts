import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { nativeOwner } from './native-owner.fixture.js';
import type { GuestOwner, ToolContext } from '../../src/sandbox/read-tools.js';
import { gondolinReviewerHome, gondolinReviewerPrelude, gondolinReviewerUid } from '../../src/sandbox/bash-tools.js';
import { gondolinCapabilities } from '../../src/sandbox/configuration.js';

// I-local: real owner transport and Records; the VM exec is a double that records what the guest would run. Not evidence of a real guest:
// the switch itself needs a real Gondolin guest.
const context = (role: ToolContext['role']): ToolContext => ({
  workId: 'work-352',
  executionId: 'execution-352',
  invocationId: `${role}-352`,
  role,
  environmentRef: 'environment-352',
  bootRef: 'boot-352',
  phaseId: 'phase-352',
});

function recordingGuest(exitCode = 0) {
  const runs: { argv: string[]; env: Record<string, string> | undefined; stdin: unknown; cwd: string | undefined }[] = [];
  const vm: GuestOwner = {
    exec(argv, options) {
      runs.push({ argv, env: options.env, stdin: options.stdin, cwd: options.cwd });
      return {
        async *output() {
          yield { stream: 'stdout' as const, data: Buffer.from('out\n') };
        },
        result: Promise.resolve({ exitCode }),
      };
    },
  };
  return { vm, runs };
}

const bash = (command: string, callId: string) => ({ name: 'bash' as const, command, callId });

test('on Gondolin the reviewer command leaves with the fixed switch prelude and the Builder command without it', async t => {
  for (const role of ['standards', 'spec'] as const) {
    const guest = recordingGuest();
    const f = await nativeOwner(context(role), guest.vm, { reviewerBash: true });
    t.after(() => f.close());
    const tools = await f.connect();
    const result = await tools.executeTool(bash('git log --oneline -3', `${role}-1`), () => {});
    assert.equal(result.status, 'success', JSON.stringify(result));
    assert.deepEqual(guest.runs, [
      {
        argv: ['/usr/bin/env', '-i', '/usr/bin/python3', '-I', '-S', '-c', gondolinReviewerPrelude, 'factory-reviewer', 'git log --oneline -3'],
        env: {},
        stdin: '',
        cwd: '/workspace',
      },
    ]);
  }

  const guest = recordingGuest();
  const f = await nativeOwner(context('builder'), guest.vm);
  t.after(() => f.close());
  const tools = await f.connect();
  assert.equal((await tools.executeTool(bash('make test', 'builder-1'), () => {})).status, 'success');
  const [argv] = guest.runs.map(run => run.argv);
  assert.deepEqual(argv!.slice(0, 2), ['/usr/bin/env', '-i']);
  assert.ok(argv!.includes('/bin/bash') && !argv!.includes('/usr/bin/python3') && !argv!.includes(gondolinReviewerPrelude), argv!.join(' '));
  assert.deepEqual(argv!.slice(-4), ['-c', 'umask 022; mkdir -p -m 700 "$HOME"; exec /bin/bash -c "$1"', 'factory-builder', 'make test']);
});

test('the Gondolin reviewer prelude switches to the fixed unprivileged user, with no credential, no commit identity, the checkout safe for git and its own HOME', () => {
  // The model never chooses the user: the uid and the environment are constants of the program, and the command is its last argument.
  assert.equal(gondolinReviewerUid, 65534);
  assert.match(gondolinReviewerPrelude, /^os\.setgroups\(\[\]\)\nos\.setgid\(65534\)\nos\.setuid\(65534\)$/m);
  assert.match(gondolinReviewerPrelude, /os\.execve\("\/bin\/bash", \["\/bin\/bash", "-c", sys\.argv\[2\]\], /);
  const environment = JSON.parse(/os\.execve\([^\n]*?, (\{.*\})\)$/.exec(gondolinReviewerPrelude)![1]!) as Record<string, string>;
  assert.deepEqual(environment, {
    PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
    HOME: gondolinReviewerHome,
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'safe.directory',
    GIT_CONFIG_VALUE_0: '/workspace/checkout',
  });
  assert.doesNotMatch(gondolinReviewerPrelude, /GH_TOKEN|GIT_AUTHOR|GIT_COMMITTER|credential/);
  // The guest interpreter accepts the program (compiled only: switching users needs the guest's root).
  const compiled = spawnSync('python3', ['-I', '-S', '-c', 'import sys; compile(sys.argv[1], "prelude", "exec")', gondolinReviewerPrelude], {
    encoding: 'utf8',
  });
  assert.equal(compiled.status, 0, compiled.stderr);
  assert.equal(gondolinCapabilities.reviewerBash, true);
});

test('a reviewer command on Gondolin that fails or whose channel drops is an answer, and the reviewer read goes on', async t => {
  let first = true;
  const reads: string[] = [];
  const vm: GuestOwner = {
    exec(argv) {
      if (argv.includes('factory-reviewer')) {
        const lost = first;
        first = false;
        return {
          async *output() {},
          result: lost ? Promise.reject(new Error('channel lost')) : Promise.resolve({ exitCode: 2 }),
        };
      }
      reads.push(argv[5]!);
      return {
        async *output() {
          yield { stream: 'stdout' as const, data: Buffer.from('export const a = 1;\n') };
        },
        result: Promise.resolve({ exitCode: 0 }),
      };
    },
  };
  const f = await nativeOwner(context('standards'), vm, { reviewerBash: true });
  t.after(() => f.close());
  const tools = await f.connect();
  assert.equal((await tools.executeTool(bash('rg -n pattern', 'standards-lost'), () => {})).status, 'failure');
  const failed = await tools.executeTool(bash('grep -r absent .', 'standards-failed'), () => {});
  assert.equal(failed.status === 'success' && 'exitCode' in failed && failed.exitCode, 2, JSON.stringify(failed));
  const read = await tools.executeTool({ name: 'read', operation: 'capture', path: '/workspace/checkout/a.ts', callId: 'standards-read' });
  assert.equal(read.status, 'success', JSON.stringify(read));
  assert.deepEqual(reads, ['/workspace/checkout/a.ts']);
});
