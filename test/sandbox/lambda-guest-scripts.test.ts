import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { channelPrelude, guestPath } from '../../src/sandbox/bash-tools.js';
import { remoteCommand } from '../../src/sandbox/lambda/ssh-transport.js';
import { callEndTrailer, callMarker, endCallOutcome, endCallProgram, toolScript } from '../../src/sandbox/boot/tools.js';
import type { GuestExecRequest } from '../../src/sandbox/lambda/transport.js';
import { ended, killTree, remainingMs, untilHolds } from '../runner/budget.js';

// Real run of 2026-11-22 (V2-21): the REAL guest programs of a dropped call, run by a real bash over real processes. The in-process
// guest of the other Lambda tests answers `end-call` from a table; it cannot show what the shell text does to a process group. Nothing
// here is AWS, ssh or a VM: what `sshd` gives a command (a new session whose leader is the command) is given by `setsid`.

/** One program as the transport delivers it: the remote command line through the user's shell, environment and input on stdin. */
const delivered = (request: GuestExecRequest) => {
  const remote = remoteCommand(request)!;
  return { command: remote.command, stdin: Buffer.from(remote.stdin) };
};
const runProgram = (request: GuestExecRequest) => {
  const { command, stdin } = delivered(request);
  return spawnSync('/bin/bash', ['-c', command], { input: stdin, encoding: 'utf8', timeout: remainingMs() });
};
/** State and process group of a process, from `/proc` (the command name may hold spaces and parentheses). */
const processState = (pid: number): { state: string; group: number } | null => {
  try {
    const fields = readFileSync(`/proc/${pid}/stat`, 'utf8')
      .replace(/^.*\) /s, '')
      .split(' ');
    return { state: fields[0]!, group: Number(fields[2]) };
  } catch {
    return null;
  }
};

/**
 * A dropped call in a stand-in of the guest: the call is the leader of its own session (what `sshd` gives a command), child of `init`,
 * a bash text that starts it with `"$1" < "$2" &` and then either waits for it or never does.
 */
async function droppedCall(t: TestContext, init: string, command = (_directory: string) => 'echo started; sleep 100000 & wait') {
  const directory = await mkdtemp(join(tmpdir(), 'factory-lambda-guest-scripts-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const call = randomUUID();
  t.after(() => rm(callMarker(call), { force: true }));
  // The Builder's Bash program exactly as the adapter sends it: marker, fixed prelude, the command with a child of its own.
  const tool = delivered({
    program: 'tool',
    script: toolScript(
      ['/bin/bash', '-c', channelPrelude, 'factory-builder', command(directory), `PATH=${guestPath}`, `HOME=${join(directory, 'home')}`],
      directory,
      call,
    ),
  });
  const input = join(directory, 'stdin');
  await writeFile(input, tool.stdin);
  const parent = spawn('/bin/bash', ['-c', init, 'guest-init', tool.command, input], { detached: true, stdio: ['pipe', 'pipe', 'inherit'] });
  const parentEnd = ended(parent, () => 'the stand-in of the guest init');
  let leader: number | undefined = undefined;
  t.after(() => {
    if (leader)
      try {
        process.kill(-leader, 'SIGKILL');
      } catch {
        /* already gone */
      }
    killTree(parent);
  });
  const [first] = (await once(parent.stdout, 'data')) as [Buffer];
  assert.equal(first.toString(), 'started\n');
  leader = Number(await readFile(callMarker(call), 'utf8'));
  const before = processState(leader);
  assert.ok(
    before && before.group === leader && before.state !== 'Z',
    `the marker names the living leader of the call's own process group: ${JSON.stringify(before)}`,
  );
  return { call, leader, parent, parentEnd, directory };
}

test('end-call ends the group of a dropped call whose members nobody reaps: zombies are not a living call', async t => {
  // A guest whose PID 1 never waits (the hook agent before the init): here that parent is `cat`, which lives until its input closes.
  const { call, leader, parent, parentEnd } = await droppedCall(t, 'setsid /bin/bash -c "$1" < "$2" & exec cat > /dev/null');

  const end = runProgram(endCallProgram(call));
  assert.deepEqual([end.status, end.stdout, end.stderr], [0, 'call-ended\n', '']);
  assert.equal(endCallOutcome(end.stdout), 'call-ended');
  // The scenario was the real one: the leader is dead and unreaped, which `kill -0` reports as alive.
  assert.equal(processState(leader)?.state, 'Z');
  assert.doesNotThrow(() => process.kill(-leader, 0), 'a signal to the group of zombies still succeeds');
  assert.equal(existsSync(callMarker(call)), false);
  // Nothing is left to end: asked again, the call is one that is not registered.
  assert.deepEqual([runProgram(endCallProgram(call)).stdout], ['call-not-started\n']);
  parent.stdin.end();
  await parentEnd;
});

test('end-call ends the group of a dropped call whose parent reaps it, as the init of the guest does: no zombie, same answer', async t => {
  const { call, leader, parentEnd } = await droppedCall(t, 'setsid /bin/bash -c "$1" < "$2" & wait');

  const end = runProgram(endCallProgram(call));
  assert.deepEqual([end.status, end.stdout, end.stderr], [0, 'call-ended\n', '']);
  // The parent ends only after it has reaped the killed leader: nothing of the call is left, not even a zombie.
  await parentEnd;
  assert.equal(processState(leader), null);
  assert.equal(existsSync(callMarker(call)), false);
});

test('end-call asks the call to stop before killing it, ends what it started in the background and leaves alive only what it isolated with setsid', async t => {
  const { call, leader, directory, parentEnd } = await droppedCall(
    t,
    'setsid /bin/bash -c "$1" < "$2" & wait',
    directory =>
      `trap 'echo cleaned > ${directory}/cleaned; exit 0' TERM; sleep 100001 & echo $! > ${directory}/background; setsid sleep 100002 > /dev/null 2>&1 < /dev/null & echo $! > ${directory}/isolated; ` +
      'echo started; wait',
  );
  const background = Number(await readFile(join(directory, 'background'), 'utf8'));
  const isolated = Number(await readFile(join(directory, 'isolated'), 'utf8'));
  t.after(() => {
    try {
      process.kill(isolated, 'SIGKILL');
    } catch {
      /* already gone */
    }
  });
  assert.equal(processState(background)?.group, leader);
  // `$!` is the forked child, still in the leader's group until the `setsid` it runs has left it: wait for that, never assume it.
  await untilHolds('the isolated process left the group of the call', () => {
    const group = processState(isolated)?.group;
    return group !== undefined && group !== leader;
  });

  const end = runProgram(endCallProgram(call));
  assert.deepEqual([end.status, end.stdout], [0, 'call-ended\n']);
  await parentEnd;
  assert.equal(existsSync(join(directory, 'cleaned')), true, 'the call cleaned up on TERM before any KILL');
  assert.ok([undefined, 'Z'].includes(processState(background)?.state), 'the background process of the call no longer runs');
  assert.ok(!['Z', 'X', undefined].includes(processState(isolated)?.state), 'the process isolated with setsid still runs');
});

test('end-call answers for a call that never registered and refuses a marker that names no process group', async t => {
  const never = runProgram(endCallProgram(randomUUID()));
  assert.deepEqual([never.status, never.stdout], [0, 'call-not-started\n']);
  for (const content of ['', 'abc\n', '1\n', '12 34\n']) {
    const call = randomUUID();
    t.after(() => rm(callMarker(call), { force: true }));
    await writeFile(callMarker(call), content);
    assert.equal(runProgram(endCallProgram(call)).status, 6, JSON.stringify(content));
    assert.equal(existsSync(callMarker(call)), true);
  }
  assert.equal(endCallOutcome('call-alive\n'), 'call-alive');
  assert.equal(endCallOutcome('ghs_notAWordOfTheProgram\ncall-ended\n'), undefined);
});

test('the fixed tool script waits for its program instead of replacing itself with it, and reports the exit status after the program output', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'factory-lambda-guest-scripts-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const call = randomUUID();
  t.after(() => rm(callMarker(call), { force: true }));
  const script = toolScript(['/bin/bash', '-c', 'printf "one\\ntwo\\n"; exit 3', 'factory-builder'], directory, call);
  assert.doesNotMatch(script, /&& exec /, 'the shell stays to report the end of the main process');
  const ran = runProgram({ program: 'tool', script });
  assert.equal(ran.status, 3, 'the status of the script is the status of the main process');
  assert.equal(ran.stdout, `one\ntwo\n${callEndTrailer(call, 3)}`);
  assert.equal(ran.stderr, '');
});

test('a command that leaves a process in the background returns its trailer at the main process, and that process keeps running and writing to the capture', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'factory-lambda-guest-scripts-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const call = randomUUID();
  t.after(() => rm(callMarker(call), { force: true }));
  const pidFile = join(directory, 'background.pid');
  // The form of the report: a subshell in the background that keeps the capture descriptors, then the main process ends.
  const script = toolScript(
    ['/bin/bash', '-c', `( sleep 1; echo late; sleep 100006 ) & echo $! > ${pidFile}; echo started`, 'factory-builder'],
    directory,
    call,
  );
  const child = spawn('/bin/bash', ['-c', script], { detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(() => killTree(child));
  const pieces: Buffer[] = [];
  child.stdout.on('data', (chunk: Buffer) => pieces.push(chunk));
  const text = () => Buffer.concat(pieces).toString();
  await untilHolds('the trailer of the main process', () => text().includes(callEndTrailer(call, 0)));
  // The end of the main process is known while the capture is still open, and it holds only what the command wrote before it.
  assert.equal(child.exitCode, 0);
  assert.equal(text(), `started\n${callEndTrailer(call, 0)}`);
  // The process the command left behind still runs and still writes to the capture it inherited, after the result.
  await untilHolds('the background process wrote to the capture', () => text().includes('late\n'));
  const pid = Number(await readFile(pidFile, 'utf8'));
  assert.ok(!['Z', 'X'].includes(processState(pid)?.state ?? 'X'), 'the process the command left in the background still runs');
  assert.equal(text(), `started\n${callEndTrailer(call, 0)}late\n`);
});
