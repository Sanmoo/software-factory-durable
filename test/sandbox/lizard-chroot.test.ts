import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { agentBoot, bootRootfs, rootfsPreparation, type BootPayload } from '../../src/sandbox/lizard/chroot.js';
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

const stopStep = () => rootfsPreparation().find(step => step.name === 'stop-vm-daemons')!;

/**
 * The stop-vm-daemons command line in a confined `/bin/sh` (bubblewrap), with no network and a process table of its own: either a fake
 * `/proc` of the VM's daemons and sockets, or the fresh table of the confinement with stand-in daemon processes already alive.
 */
async function confinedStop(
  t: TestContext,
  options: {
    /** Fake `/proc/<pid>/comm` entries, pid to kernel process name. */
    processes?: Record<string, string>;
    /** Fake `/proc/net/tcp` (and `tcp6`) rows after the header. */
    tcp?: string[];
    tcp6?: string[];
    /** A stand-in `rc-service` that records its calls and stops the fakes of pid 878 (sshd) and 900 (dockerd). */
    service?: boolean;
    /** Stand-in processes, one copy of `sleep` pivoting on its own name and rewritten elsewhere, alive before the step runs. */
    realProcesses?: string[];
    /** A stand-in `sleep` that returns at once, for a command whose waits are not the subject. */
    instantSleep?: boolean;
  } = {},
) {
  const directory = await mkdtemp(join(tmpdir(), 'factory-lizard-stop-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const bin = join(directory, 'bin');
  const proc = join(directory, 'proc');
  await mkdir(bin, { recursive: true });
  const script = stopStep().argv[2]!;
  await writeFile(join(directory, 'stop.sh'), script);
  const calls = join(directory, 'rc-service.calls');
  const header = '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode';
  if (!options.realProcesses) {
    await mkdir(join(proc, 'net'), { recursive: true });
    await writeFile(join(proc, 'net', 'tcp'), [header, ...(options.tcp ?? [])].join('\n') + '\n');
    await writeFile(join(proc, 'net', 'tcp6'), [header, ...(options.tcp6 ?? [])].join('\n') + '\n');
    for (const [pid, name] of Object.entries(options.processes ?? {})) {
      await mkdir(join(proc, pid), { recursive: true });
      await writeFile(join(proc, pid, 'comm'), `${name}\n`);
    }
  }
  if (options.service)
    await standIn(
      join(bin, 'rc-service'),
      `echo "$*" >> '${calls}'\ncase "$1 $2" in 'sshd stop') rm -rf '${proc}/878' ;; 'docker stop') rm -rf '${proc}/900' ;; esac\nexit 0`,
    );
  if (options.instantSleep) await standIn(join(bin, 'sleep'), 'exit 0');
  const args = ['--ro-bind', '/', '/', '--dev-bind', '/dev', '/dev', '--bind', directory, directory, '--unshare-pid', '--unshare-net'];
  let command: string;
  if (options.realProcesses) {
    const names = options.realProcesses;
    for (const name of names) await copyFile('/bin/sleep', join(bin, name));
    args.push('--proc', '/proc');
    const vars = names.map((_, index) => `p${index}`);
    const starts = names.map((name, index) => `'${join(bin, name)}' 30 & ${vars[index]}=$!`);
    // Wait until the kernel has named each process after its executable, before the command sees the table.
    const ready = names.map((name, index) => `while [ "$(cat /proc/\$${vars[index]}/comm 2>/dev/null)" != '${name}' ]; do sleep 0.01; done`);
    const alive = vars.map(variable => `[ -e /proc/\$${variable} ] && left=1`).join('; ');
    command = `${starts.join('; ')}; ${ready.join('; ')}; /bin/sh '${join(directory, 'stop.sh')}'; rc=$?; left=0; ${alive}; [ "$left" = 0 ] || exit 99; exit $rc`;
  } else {
    args.push('--bind', proc, '/proc');
    command = script;
  }
  const child = spawn('bwrap', [...args, '/bin/sh', '-c', command], {
    env: { PATH: `${bin}:/usr/bin:/bin` },
    detached: true,
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let stderr = '';
  child.stderr?.on('data', (data: Buffer) => (stderr += data.toString('utf8')));
  const exit = await ended(child, () => 'the stop-vm-daemons command');
  return { exitCode: exit.code ?? 1, stderr, calls: await readFile(calls, 'utf8').catch(() => '') };
}

test('the stop-vm-daemons step is one short shell command that stops the daemons by kernel name and checks port 22', () => {
  const steps = rootfsPreparation('/img/rootfs');
  assert.deepEqual(
    steps.map(step => step.name),
    ['bind-rootfs', 'mount-proc', 'mount-sys', 'mount-dev', 'mount-cgroup2', 'resolv-conf', 'stop-vm-daemons'],
  );
  const step = steps.at(-1)!;
  assert.deepEqual(step.argv.slice(0, 2), ['/bin/sh', '-c']);
  assert.equal(step.argv.length, 3);
  const script = step.argv[2]!;
  // The VM's sshd rewrites its own title, so the step never matches the title with `pkill`: it stops the OpenRC service, finds each
  // daemon by the kernel name of its process (`/proc/<pid>/comm`) and checks the VM's port 22 in `/proc/net/tcp` before it succeeds.
  assert.doesNotMatch(script, /pkill/);
  assert.match(script, /rc-service/);
  assert.match(script, /\/comm/);
  assert.match(script, /\/proc\/net\/tcp/);
  assert.match(script, /sshd/);
  assert.match(script, /dockerd/);
});

test('a stop-vm-daemons step the Sandbox refuses ends the boot with its reason and never starts the agent', async t => {
  const { rootfs, agent, log } = await world(t);
  const stop = stopStep();
  const ran: string[][] = [];
  const nativeExec = (argv: readonly string[]) => {
    ran.push([...argv]);
    if (argv.join('\0') === stop.argv.join('\0'))
      return Promise.resolve({
        ok: true as const,
        value: { exitCode: 1, stdout: '', stderr: 'port 22 is still listening after stopping the VM sshd (0.0.0.0:22)\n' },
      });
    return Promise.resolve({ ok: true as const, value: { exitCode: 0, stdout: '', stderr: '' } });
  };
  const result = await bootRootfs(nativeExec, { payload, rootfs, agent, log });
  assert.equal(result.ok, false, JSON.stringify(result));
  if (result.ok) return;
  assert.equal(result.code, 'SANDBOX_ROOTFS_PREPARATION_FAILED');
  assert.equal(result.detail, 'stop-vm-daemons: exit 1 port 22 is still listening after stopping the VM sshd (0.0.0.0:22)');
  // The failed step is the last preparation one, and the agent never started after it.
  assert.equal(ran.length, 7);
  assert.equal(ran.at(-1)!.join('\0'), stop.argv.join('\0'));
  assert.ok(!ran.some(argv => argv.join(' ').includes('FACTORY_BOOT_PAYLOAD')));
});

test('the stop-vm-daemons step stops the VM sshd and dockerd through their OpenRC services', async t => {
  const ran = await confinedStop(t, { processes: { '878': 'sshd', '900': 'dockerd' }, service: true });
  assert.equal(ran.exitCode, 0, ran.stderr);
  assert.equal(ran.stderr, '');
  assert.deepEqual(ran.calls.trim().split('\n'), ['sshd stop', 'docker stop']);
});

test('the stop-vm-daemons step fails with the reason on stderr when port 22 is still listening', async t => {
  const held = await confinedStop(t, {
    tcp: [
      '   0: 00000000:0016 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 100 1 0 10 0 0 10 0',
      '   1: 0100007F:0016 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 101 1 0 10 0 0 10 0',
    ],
    tcp6: [
      '   0: 00000000000000000000000000000000:0016 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 102 1 0 10 0 0 10 0',
    ],
  });
  assert.notEqual(held.exitCode, 0);
  assert.match(held.stderr, /port 22 is still listening after stopping the VM sshd \(0\.0\.0\.0:22, 127\.0\.0\.1:22, \[::\]:22\)/);
});

test('the stop-vm-daemons step fails when the VM sshd process survives, naming its pid', async t => {
  const alive = await confinedStop(t, { processes: { '879': 'sshd' }, instantSleep: true });
  assert.notEqual(alive.exitCode, 0);
  assert.match(alive.stderr, /the VM sshd is still running \(pid 879\)/);
});

test('the stop-vm-daemons step passes with no VM daemon, even beside the bridge port and the link-local socat on port 22', async t => {
  const idle = await confinedStop(t, {
    tcp: [
      '   0: 1500FEA9:0016 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 100 1 0 10 0 0 10 0',
      '   1: 00000000:1F56 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 101 1 0 10 0 0 10 0',
      '   2: 0100007F:0016 0100007F:C350 01 00000000:00000000 00:00000000 00000000     0        0 102 1 0 10 0 0 10 0',
    ],
  });
  assert.equal(idle.exitCode, 0, idle.stderr);
  assert.equal(idle.stderr, '');
});

test('the stop-vm-daemons step stops a VM sshd and dockerd whose titles do not name them, by kernel process name', async t => {
  const ran = await confinedStop(t, { realProcesses: ['sshd', 'dockerd'] });
  assert.equal(ran.exitCode, 0, ran.stderr);
  assert.equal(ran.stderr, '');
});
