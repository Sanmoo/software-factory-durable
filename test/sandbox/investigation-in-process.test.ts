// The in-process Investigation Environment port the Control and worker tests compose. It keeps the port's contract
// (bounds per command, stop confirmation, directories removed at the end) without the real mechanisms.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { investigationEnvironmentRoot, investigationUnit, triageOccupantKind } from '../../src/sandbox/index.js';
import { createInProcessInvestigationEnvironment } from './investigation-in-process.js';

const limits = { memoryGiB: 2, processes: 512, commandSeconds: 120 };
const agent = { executable: '/bin/sh', argv: ['-c', 'exec sleep 100000'], env: {} };

async function withRoot(body: (root: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), 'fip-'));
  try {
    await body(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test('in-process port: commands read a mounted clone, write the temporary space, and the directories go at close', () =>
  withRoot(async root => {
    const port = createInProcessInvestigationEnvironment({ root });
    const opened = await port.open(await port.plan('request-1-1'), { limits, agent });
    assert.ok(opened.status === 'success');
    await mkdir(join(opened.mounts, 'api'));
    await writeFile(join(opened.mounts, 'api', 'README.md'), 'hello\n');
    const clone = await port.mountReadOnly('request-1-1', { name: 'api', source: join(opened.mounts, 'api') });
    const shell = await port.shell('request-1-1');
    assert.deepEqual(await shell.exec({ command: 'cat README.md', cwd: clone.path }), { status: 'completed', exitCode: 0, signal: null, output: 'hello\n' });
    assert.deepEqual(await shell.exec({ command: 'echo note > "$TMPDIR/n" && pwd' }), {
      status: 'completed',
      exitCode: 0,
      signal: null,
      output: `${shell.temporary}\n`,
    });
    assert.deepEqual(port.controls.active(), ['request-1-1']);

    assert.deepEqual(await port.close(opened.record), { cessationConfirmed: false, code: 'INVESTIGATION_UNIT_ACTIVE' });
    assert.deepEqual(await port.stop(opened.record), { cessationConfirmed: true, evidence: 'unit-inactive' });
    assert.deepEqual(await shell.exec({ command: 'echo late' }), { status: 'failed', code: 'INVESTIGATION_COMMAND_UNAVAILABLE', output: '' });
    assert.deepEqual(await port.close(opened.record), { cessationConfirmed: true, evidence: 'unit-inactive' });
    assert.deepEqual(await readdir(root), []);
    assert.deepEqual(port.controls.calls(), ['open request-1-1', 'stop request-1-1']);
  }));

test('in-process port: a command past its time fails alone and large output is cut with a notice', () =>
  withRoot(async root => {
    const port = createInProcessInvestigationEnvironment({ root });
    const opened = await port.open(await port.plan('request-2-1'), { limits: { ...limits, commandSeconds: 0.2, outputBytes: 10 }, agent });
    assert.ok(opened.status === 'success');
    const shell = await port.shell('request-2-1');
    assert.deepEqual(await shell.exec({ command: 'echo started; exec sleep 100000' }), {
      status: 'failed',
      code: 'INVESTIGATION_COMMAND_TIMEOUT',
      output: 'started\n',
    });
    assert.deepEqual(await shell.exec({ command: 'printf %s 0123456789abcdef' }), {
      status: 'completed',
      exitCode: 0,
      signal: null,
      output: '0123456789',
      notice: 'OUTPUT_TRUNCATED: kept the first 10 of 16 bytes',
    });
    assert.deepEqual(await port.stop(opened.record), { cessationConfirmed: true, evidence: 'unit-inactive' });
  }));

test('in-process port: a withheld stop, a silent manager and a divergent invocation never confirm; a Host reboot does', () =>
  withRoot(async root => {
    const port = createInProcessInvestigationEnvironment({ root });
    const opened = await port.open(await port.plan('request-3-1'), { limits, agent });
    assert.ok(opened.status === 'success');
    const { record } = opened;

    assert.deepEqual(await port.stop({ ...record, invocation: 'f'.repeat(32) }), { cessationConfirmed: false, code: 'INVESTIGATION_INVOCATION_MISMATCH' });
    port.controls.managerAnswers(false);
    assert.deepEqual(await port.stop(record), { cessationConfirmed: false, code: 'INVESTIGATION_MANAGER_UNAVAILABLE' });
    assert.deepEqual(port.controls.active(), ['request-3-1'], 'nothing was stopped without the manager');
    port.controls.managerAnswers(true);

    port.controls.withholdStopConfirmation();
    assert.deepEqual(await port.stop(record), { cessationConfirmed: false, code: 'INVESTIGATION_CGROUP_POPULATED' });
    assert.deepEqual(await port.observe(record), { cessationConfirmed: false, code: 'INVESTIGATION_CGROUP_POPULATED' });
    assert.deepEqual(await port.close(record), { cessationConfirmed: false, code: 'INVESTIGATION_CGROUP_POPULATED' });
    assert.deepEqual(await readdir(root), ['request-3-1']);
    port.controls.releaseStopConfirmation();
    assert.deepEqual(await port.observe(record), { cessationConfirmed: true, evidence: 'unit-inactive' });

    const second = await port.open(await port.plan('request-3-2'), { limits, agent });
    assert.ok(second.status === 'success');
    port.controls.withholdStopConfirmation();
    port.controls.rebootHost();
    assert.deepEqual(await port.observe(second.record), { cessationConfirmed: true, evidence: 'host-rebooted' });
    assert.deepEqual(port.controls.active(), []);
  }));

test('in-process port: an attempt of another occupant opens with its own unit, mounts a Host directory that is not a clone, and neither type reaches the other', () =>
  withRoot(async factoryRoot => {
    const roots = {
      triage: investigationEnvironmentRoot(triageOccupantKind, factoryRoot),
      retrospection: investigationEnvironmentRoot('retrospection', factoryRoot),
    };
    for (const root of Object.values(roots)) await mkdir(root, { recursive: true });
    // One Host, two occupants: the same boot, as the real port reads.
    const boot = 'in-process-one-host';
    const triage = createInProcessInvestigationEnvironment({ root: roots.triage, boot });
    const retrospection = createInProcessInvestigationEnvironment({ occupantKind: 'retrospection', root: roots.retrospection, boot });
    // The same reference under the two kinds of occupant: each kind names its own unit, and its own attempt directory.
    const reference = 't1-1-0a1b2c3d';
    assert.throws(() => investigationUnit('Triage', reference), /INVESTIGATION_OCCUPANT_INVALID/, 'a kind travels in a unit name');
    assert.throws(() => investigationUnit('retrospection', 'not a reference'), /INVESTIGATION_ATTEMPT_INVALID/);
    const triageOpened = await triage.open(await triage.plan(reference), { limits, agent });
    const otherOpened = await retrospection.open(await retrospection.plan(reference), { limits, agent });
    assert.ok(triageOpened.status === 'success' && otherOpened.status === 'success');
    try {
      assert.deepEqual(
        [triage.occupantKind, triageOpened.record.unit, retrospection.occupantKind, otherOpened.record.unit],
        [triageOccupantKind, `factory-triage-${reference}.service`, 'retrospection', `factory-retrospection-${reference}.service`],
      );
      assert.deepEqual([await readdir(roots.triage), await readdir(roots.retrospection)], [[reference], [reference]]);

      // A Host directory that is not a clone: the caller names it, and the commands get the path they see.
      const sessions = join(factoryRoot, 'sessions', 'work-1');
      await mkdir(sessions, { recursive: true });
      await writeFile(join(sessions, 'session.jsonl'), 'one turn\n');
      const mounted = await retrospection.mountReadOnly(reference, { name: 'work-1', source: sessions });
      const shell = await retrospection.shell(reference);
      assert.deepEqual(await shell.exec({ command: 'cat session.jsonl', cwd: mounted.path }), {
        status: 'completed',
        exitCode: 0,
        signal: null,
        output: 'one turn\n',
      });

      // The stop and the close of one type never reach the unit of the other.
      assert.deepEqual(await retrospection.stop(triageOpened.record), { cessationConfirmed: false, code: 'INVESTIGATION_INVOCATION_MISMATCH' });
      assert.deepEqual(await retrospection.close(triageOpened.record), { cessationConfirmed: false, code: 'INVESTIGATION_INVOCATION_MISMATCH' });
      assert.deepEqual(triage.controls.active(), [reference], 'the Triage attempt goes on');
      assert.deepEqual(await triage.stop(triageOpened.record), { cessationConfirmed: true, evidence: 'unit-inactive' });
      assert.deepEqual(await triage.close(triageOpened.record), { cessationConfirmed: true, evidence: 'unit-inactive' });
      assert.deepEqual([await readdir(roots.triage), await readdir(roots.retrospection)], [[], [reference]], 'only its own directory went');
      assert.deepEqual(retrospection.controls.active(), [reference], 'the other occupant goes on');
      assert.deepEqual(await retrospection.stop(otherOpened.record), { cessationConfirmed: true, evidence: 'unit-inactive' });
      assert.deepEqual(await retrospection.close(otherOpened.record), { cessationConfirmed: true, evidence: 'unit-inactive' });
      assert.deepEqual(await readdir(roots.retrospection), []);
    } finally {
      // A failed assertion must not leave an agent of either occupant running.
      for (const [port, record] of [
        [triage, triageOpened.record],
        [retrospection, otherOpened.record],
      ] as const)
        await port.stop(record).catch(() => {});
    }
  }));
