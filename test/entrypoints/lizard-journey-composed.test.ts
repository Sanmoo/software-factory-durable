import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { UsageView } from '../../src/control/index.js';
import type { LizardSandboxRequest } from '../../src/sandbox/index.js';
import { childProcesses, lizardWorld, remoteUrl, runComposedControl, tip } from './composed-fixture.js';
import { head, scriptedWorkers } from './journey-workers.js';

// The Lizard journey, over the shared composed setup (`composed-fixture.ts`) with the installation's one adapter the `lizard` one: the
// in-memory Lizard account and the in-process guest behind the hostname of the published bridge port. The same scripted workers as the
// Lambda and Daytona journeys (`journey-workers.ts`). What only this scenario proves: a Work runs end to end on a Lizard Sandbox (Prepare
// that builds and verifies the snapshot, Start that restores it and prepares the rootfs over the native exec, the Builder's and the
// reviewers' tools over the SSH channel, the preservation gate, Stop that deletes the Sandbox, Remove), with no loss marker.
// Dublê não comprova fronteira substituída.
test('with the Lizard adapter, a Work without external waits goes from the Ticket to its draft PR in ONE Sandbox, deleted at Stop, then Remove', async t => {
  const processes = childProcesses(t);
  const lizard = await lizardWorld(t, {
    body: 'Add docs/FACTORY_SMOKE.md. Validation: test -f docs/FACTORY_SMOKE.md',
    checks: { checkRuns: { [head]: [] }, statuses: { [head]: [] }, compare: { [`${tip}...${head}`]: { status: 'ahead', ahead_by: 1, behind_by: 0 } } },
  });
  const { world, fake, guests } = lizard;
  guests.world.origins[remoteUrl] = {
    commits: [tip],
    token: token => token.startsWith('synthetic-installation-secret-'),
    tip: lizard.branchTip,
  };
  const workers = scriptedWorkers({ root: world.root, gh: lizard.gh, guests });
  const { ports, control, running, stop, time, settle } = await runComposedControl(t, lizard, {
    launcher: workers.launcher,
    describe: value => ({
      held: value?.execution?.held,
      end: value?.execution?.end,
      phase: value?.execution?.dispatch.phase,
      impediments: value?.impediments,
      publication: value?.publication && { state: value.publication.state, reasons: value.publication.reasons },
      launched: workers.launched.map(item => `${item.role}:${item.phaseId}`),
      effects: workers.effects,
    }),
  });
  const [port] = ports.sandboxes;
  assert.deepEqual([port?.adapter, port?.sandbox.bootDuration, port?.configuration], ['lizard', { maxSeconds: 28200, rotationMarginSeconds: 1800 }, null]);

  const published = await settle('published', value => value?.publication?.state === 'published');
  const executions = [...published.previousExecutions, published.execution!];
  assert.equal(executions.length, 1, 'Builder, reviews, treatment of the finding and the push are ONE Execution');
  const execution = executions[0]!;
  assert.deepEqual([execution.adapter, execution.end?.outcome, execution.end?.cessation, execution.slot.held], ['lizard', 'completed', 'confirmed', false]);

  // One Sandbox for the boot (beside the build and verification Sandboxes of the snapshot), restored from that snapshot, created without
  // a secret and deleted at Stop.
  const boot = execution.dispatch.boot!;
  const created = fake.calls.filter(call => call.operation === 'createSandbox').map(call => call.input as LizardSandboxRequest);
  const booted = created.filter(request => request.metadata['software-factory-boot'] === boot);
  assert.equal(booted.length, 1);
  const snapshot = fake.account.snapshots[0]!;
  assert.deepEqual([booted[0]!.template, booted[0]!.snapshotId, booted[0]!.size, booted[0]!.deleteAfterSeconds], ['base', snapshot.id, 'small', 28200 + 300]);
  assert.deepEqual(Object.keys(booted[0]!), ['template', 'snapshotId', 'size', 'region', 'metadata', 'deleteAfterSeconds']);
  assert.doesNotMatch(JSON.stringify(fake.calls), /synthetic-installation-secret-|ghs_|PRIVATE KEY/);
  const sandbox = fake.account.sandboxes.find(item => item.metadata['software-factory-boot'] === boot)!;
  assert.equal(sandbox.state, 'deleted', 'the Sandbox was deleted, and the Slot released only once Lizard reported it gone');
  assert.equal(new Set(workers.launched.map(item => item.boot)).size, 1);

  // The native exec prepared the rootfs in order and detached the agent in the chroot; only the bridge port was published.
  const argv = fake.calls
    .filter(call => call.operation === 'run' && (call.input as { sandboxId: string }).sandboxId === sandbox.id)
    .map(call => (call.input as { argv: string[] }).argv);
  assert.deepEqual(argv.slice(0, 6), [
    ['mount', '--bind', '/img/rootfs', '/img/rootfs'],
    ['mount', '-t', 'proc', 'proc', '/img/rootfs/proc'],
    ['mount', '--rbind', '/sys', '/img/rootfs/sys'],
    ['mount', '--rbind', '/dev', '/img/rootfs/dev'],
    ['mount', '-t', 'cgroup2', 'cgroup2', '/img/rootfs/sys/fs/cgroup'],
    ['cp', '/etc/resolv.conf', '/img/rootfs/etc/resolv.conf'],
  ]);
  // Then the stop-vm-daemons command of the preparation (its content is proved in `test/sandbox/lizard-chroot.test.ts`), and the agent.
  assert.deepEqual(argv[6]!.slice(0, 2), ['/bin/sh', '-c']);
  assert.match(argv[7]!.join(' '), /setsid chroot \/img\/rootfs \/opt\/factory\/factory-agent boot/);
  assert.deepEqual([...new Set(fake.calls.filter(call => call.operation === 'exposePort').map(call => (call.input as { port: number }).port))], [8022]);

  // The Builder and the reviewers worked over the SSH channel exactly as on Lambda and Daytona: reviewers as the read-only user, with
  // `read` and `bash`.
  const guest = guests.guestOf(sandbox.id)!;
  assert.deepEqual(
    workers.effects.filter(effect => effect.kind.startsWith('reviewer-bash')).map(effect => effect.detail),
    ['success', 'success', 'success', 'success'],
  );
  assert.ok(guest.executions.some(item => item.user === 'reviewer' && item.script.includes('git status')));
  assert.deepEqual(
    execution.preservationGate?.attempts.map(item => [item.outcome, item.code]),
    [
      ['refused', 'WORKSPACE_UNTRACKED'],
      ['accepted', null],
    ],
  );
  // No terminate hook on Lizard: no loss marker holder is ever armed, and the guest ran the same programs as on the other adapters.
  assert.deepEqual([...new Set(guest.executions.map(item => item.program))].sort(), [
    'artifact-seed',
    'boot-ready',
    'clone',
    'collect-artifacts',
    'evidence',
    'preservation-gate',
    'proposal-identity',
    'tool',
  ]);
  assert.equal(guest.lossMarkerArmed, 0);
  // The access token of the port is read from Lizard for every connection and written nowhere on the host.
  const tokens = fake.account.exposedPorts.map(exposed => exposed.token);
  assert.ok(tokens.length > 0);
  for (const file of (await readdir(world.root, { recursive: true })).filter(name => name.endsWith('.json')))
    assert.doesNotMatch(await readFile(join(world.root, file), 'utf8'), new RegExp(tokens.join('|')), file);
  assert.deepEqual(
    workers.effects.filter(effect => effect.kind === 'push' || effect.kind === 'pr').map(effect => effect.detail),
    [{ head, status: 201 }, 201],
  );
  // The evidence left the guest before the Sandbox was deleted.
  const environment = execution.dispatch.environment!;
  const record = JSON.parse(await readFile(join(world.root, 'lizard', 'works', environment, 'boots', boot, 'boot.json'), 'utf8')) as {
    phase: string;
    startedAt: string;
    end: { reason: string; at: string };
    artifacts: { status: string };
  };
  assert.deepEqual([record.phase, record.end.reason, record.artifacts.status], ['ended', 'end', 'preserved']);

  // Remove reaches the Lizard environment: nothing runs, the host runtime of the boot goes, the Work no longer holds its snapshot.
  await time.sleeping();
  const cleanup = { workId: published.work_id, workDisposition: 'delivered' as const, confirmed: true as const, evidencePreserved: true as const };
  assert.deepEqual(await ports.cleanup!.remove({ environment: environment as never, cleanup }), {
    status: 'success',
    resources: [
      { resource: 'disk', status: 'absent' },
      { resource: 'workspace', status: 'absent' },
      { resource: 'artifacts', status: 'absent' },
      { resource: 'runtime', status: 'removed' },
    ],
  });
  const removal = JSON.parse(await readFile(join(world.root, 'lizard', 'works', environment, 'removal.json'), 'utf8')) as { boots: string[] };
  assert.deepEqual(removal.boots, [boot]);
  // The consumption of a Lizard boot is measured in Sandbox-seconds, from the account's own instant to the end the host confirmed; the build
  // of the environment key stays in the ledger, and no Work holds it once Remove took the environment away.
  const usage = (await control.inspect({ kind: 'usage' })) as UsageView;
  const consumed = usage.works[0]!.boots![0]!;
  assert.deepEqual(
    [consumed.adapter, consumed.unit, consumed.seconds, consumed.measured, consumed.unknown, consumed.measurement],
    ['lizard', 'sandbox-seconds', (Date.parse(record.end.at) - Date.parse(record.startedAt)) / 1000, 1, 0, 'complete'],
  );
  assert.deepEqual(
    consumed.items.map(item => [item.boot, item.begin, item.end, item.size, item.startedAt, item.endedAt]),
    [[boot, 'start', 'end', 'small', record.startedAt, record.end.at]],
  );
  const [builds] = usage.environmentBuilds ?? [];
  assert.ok(builds?.status === 'reported' && builds.adapter === 'lizard');
  assert.deepEqual(
    builds.keys.map(entry => [entry.name, entry.builds, entry.works, entry.last.outcome]),
    [[snapshot.name, 1, 0, 'created']],
  );
  stop.abort();
  assert.deepEqual(await running, { kind: 'clean' });
  assert.deepEqual(processes, [], 'the journey created no process');
});
