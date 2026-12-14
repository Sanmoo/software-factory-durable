import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { agentBoot, bootRootfs, type BootPayload } from '../../src/sandbox/lizard/chroot.js';
import { ended } from '../runner/budget.js';

// The boot of the rootfs, run the way the Sandbox runs it: a real `/bin/sh` parses the command line the adapter generates, with the tools
// of the sandbox and the Factory agent replaced by stand-ins of this host. Nothing here is a dublê of the adapter: only of what it calls.
const payload: BootPayload = { builder: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIC7hZmq3xK1eF8f0oQ2w', boot: 'boot-1e1f8d2a-0000-4000-8000-000000000000' };

/** One executable of the PATH of the shell: the sandbox's tools, as this host can be them. */
async function standIn(path: string, body: string) {
  await writeFile(path, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
}

async function world(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), 'factory-lizard-chroot-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const bin = join(directory, 'bin');
  const rootfs = join(directory, 'rootfs');
  await mkdir(bin, { recursive: true });
  await mkdir(rootfs, { recursive: true });
  // `setsid` detaches what it was given and `chroot` drops the rootfs word before it runs the agent: one line each, as the sandbox's do.
  await standIn(join(bin, 'setsid'), 'exec "$@"');
  await standIn(join(bin, 'chroot'), 'shift; exec "$@"');
  const agent = join(directory, 'factory-agent');
  const log = join(directory, 'factory-boot.log');
  /**
   * One step in this host's `/bin/sh`, with the stand-ins first on its PATH: its exit code, its stdout and its stderr. The bound is what
   * remains of the runner's budget, and what the command left behind in its group is killed at the end, never waited for.
   */
  const shell = async (argv: readonly string[]) => {
    const child = spawn(argv[0]!, argv.slice(1), { env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ''}` }, detached: true });
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (data: Buffer) => (stdout += data.toString('utf8')));
    child.stderr?.on('data', (data: Buffer) => (stderr += data.toString('utf8')));
    const exit = await ended(child, () => 'the command that boots the agent');
    return { exitCode: exit.code ?? 1, stdout, stderr };
  };
  /**
   * The native exec of the sandbox: the steps that prepare the rootfs are the sandbox's own (this host mounts nothing), and the step that
   * starts the agent is the command line under test, run on this host's shell.
   */
  const nativeExec = (argv: readonly string[]) =>
    argv[0] === '/bin/sh' && argv.at(-1)?.includes('FACTORY_BOOT_PAYLOAD')
      ? shell(argv).then(value => ({ ok: true as const, value }))
      : Promise.resolve({ ok: true as const, value: { exitCode: 0, stdout: '', stderr: '' } });
  return { directory, bin, rootfs, agent, log, shell, nativeExec };
}

test('the agent boot hands the payload to the agent as the environment of a real shell, whatever quotes it holds', async t => {
  const { directory, rootfs, agent, log, shell } = await world(t);
  // A payload with the apostrophe, the space and the double quote that a shell breaks a bare word with.
  const awkward: BootPayload = { builder: `${payload.builder} 'quoted' "quoted"`, boot: `${payload.boot} a b` };
  const received = join(directory, 'received.json');
  // The stand-in takes what the adapter's command line gives it and lives far past the window the step watches it: the step's success
  // never rests on a race, and the end of the shell kills what it left behind.
  await standIn(agent, `printf '%s' "$FACTORY_BOOT_PAYLOAD" > '${received}'\nexec sleep 30`);
  const step = agentBoot(awkward, rootfs, { agent, log });
  assert.equal(step.name, 'agent-boot');
  const ran = await shell(step.argv);
  // The agent stayed up: the step that detached it answered with success, and what it received is the payload, byte for byte.
  assert.equal(ran.exitCode, 0, ran.stderr);
  assert.equal(await readFile(received, 'utf8'), JSON.stringify(awkward));
  assert.deepEqual(JSON.parse(await readFile(received, 'utf8')), awkward);
});

test('the agent boot fails when the agent is not there or leaves at once, with what the boot log says', async t => {
  const { directory, rootfs, agent, log, nativeExec } = await world(t);
  const absent = await bootRootfs(nativeExec, { payload, rootfs, agent: join(directory, 'not-there'), log });
  assert.equal(absent.ok, false, JSON.stringify(absent));
  if (absent.ok) return;
  assert.equal(absent.code, 'SANDBOX_ROOTFS_PREPARATION_FAILED');
  assert.match(absent.detail, /^agent-boot: /);
  assert.match(absent.detail, /not found/);
  // An agent that starts and dies right away leaves the same failure, with its own words.
  await standIn(agent, `echo 'factory-agent: the boot refused the payload' >&2\nexit 1`);
  const left = await bootRootfs(nativeExec, { payload, rootfs, agent, log });
  assert.equal(left.ok, false, JSON.stringify(left));
  if (left.ok) return;
  assert.equal(left.code, 'SANDBOX_ROOTFS_PREPARATION_FAILED');
  assert.match(left.detail, /^agent-boot: /);
  assert.match(left.detail, /the boot refused the payload/);
});
