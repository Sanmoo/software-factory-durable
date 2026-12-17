import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { rootfsPreparation } from '../../src/sandbox/lizard/chroot.js';
import { ended } from '../runner/budget.js';

/** One executable of the PATH of the shell: the sandbox's tools, as this host can be them. */
async function standIn(path: string, body: string) {
  await writeFile(path, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
}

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
