import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { UsageView } from '../../src/control/index.js';
import type { DaytonaSandboxRequest } from '../../src/sandbox/index.js';
import { childProcesses, daytonaWorld, remoteUrl, runComposedControl, tip } from './lambda-composed-fixture.js';
import { head, scriptedWorkers } from './journey-workers.js';

// The Daytona journey, over the shared composed setup (`lambda-composed-fixture.ts`) with the installation's one adapter the `daytona` one:
// the in-memory Daytona organization and the in-process guest behind the preview URL of the bridge port. The same scripted workers as the
// Lambda journey (`journey-workers.ts`). What only this scenario proves: a Work runs end to end on a Daytona Sandbox (Prepare, Start, the
// Builder's and the reviewers' tools over the SSH channel, the preservation gate, Stop that deletes the Sandbox, Remove), with no loss
// marker. Dublê não comprova fronteira substituída.
test('with the Daytona adapter, a Work without external waits goes from the Ticket to its draft PR in ONE Sandbox, deleted at Stop, then Remove', async t => {
  const processes = childProcesses(t);
  const daytona = await daytonaWorld(t, {
    body: 'Add docs/FACTORY_SMOKE.md. Validation: test -f docs/FACTORY_SMOKE.md',
    checks: { checkRuns: { [head]: [] }, statuses: { [head]: [] }, compare: { [`${tip}...${head}`]: { status: 'ahead', ahead_by: 1, behind_by: 0 } } },
  });
  const { world, fake, guests } = daytona;
  const cloneTokens: string[] = [];
  guests.world.origins[remoteUrl] = {
    commits: [tip],
    token: token => {
      cloneTokens.push(token);
      return token.startsWith('synthetic-installation-secret-');
    },
    tip: daytona.branchTip,
  };
  const workers = scriptedWorkers({ root: world.root, gh: daytona.gh, guests });
  const { ports, control, running, stop, time, settle } = await runComposedControl(t, daytona, {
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
  assert.deepEqual([port?.adapter, port?.sandbox.bootDuration, port?.configuration], ['daytona', { maxSeconds: 28200, rotationMarginSeconds: 1800 }, null]);

  const published = await settle('published', value => value?.publication?.state === 'published');
  const executions = [...published.previousExecutions, published.execution!];
  assert.equal(executions.length, 1, 'Builder, reviews, treatment of the finding and the push are ONE Execution');
  const execution = executions[0]!;
  assert.deepEqual([execution.adapter, execution.end?.outcome, execution.end?.cessation, execution.slot.held], ['daytona', 'completed', 'confirmed', false]);

  // One Sandbox for the boot (beside the verification Sandbox of the image), created without a secret and deleted at Stop.
  const boot = execution.dispatch.boot!;
  const created = fake.calls.filter(call => call.operation === 'createSandbox').map(call => call.input as DaytonaSandboxRequest);
  const booted = created.filter(request => request.labels['software-factory-boot'] === boot);
  assert.equal(booted.length, 1);
  assert.deepEqual(Object.keys(booted[0]!.env), ['FACTORY_BOOT_PAYLOAD']);
  assert.doesNotMatch(JSON.stringify(fake.calls), /synthetic-installation-secret-|ghs_|PRIVATE KEY/);
  const sandbox = fake.account.sandboxes.find(item => item.labels['software-factory-boot'] === boot)!;
  assert.equal(sandbox.state, 'destroyed', 'the Sandbox was deleted, and the Slot released only once Daytona reported it gone');
  assert.equal(new Set(workers.launched.map(item => item.boot)).size, 1);

  // The Builder and the reviewers worked over the SSH channel exactly as on Lambda: reviewers as the read-only user with `read` and `bash`.
  const guest = guests.guestOf(sandbox.id)!;
  assert.deepEqual(
    workers.effects.filter(effect => effect.kind.startsWith('reviewer-bash')).map(effect => effect.detail),
    ['success', 'success', 'success', 'success'],
  );
  assert.ok(guest.executions.some(item => item.user === 'reviewer' && item.script.includes('git status')));
  assert.deepEqual(
    workers.effects.filter(effect => effect.kind === 'push' || effect.kind === 'pr').map(effect => effect.detail),
    [{ head, status: 201 }, 201],
  );
  assert.deepEqual(
    execution.preservationGate?.attempts.map(item => [item.outcome, item.code]),
    [
      ['refused', 'WORKSPACE_UNTRACKED'],
      ['accepted', null],
    ],
  );
  // No terminate hook on Daytona: no loss marker holder is ever armed.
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
  // The evidence left the guest before the Sandbox was deleted.
  const environment = execution.dispatch.environment!;
  const record = JSON.parse(await readFile(join(world.root, 'daytona', 'works', environment, 'boots', boot, 'boot.json'), 'utf8')) as {
    phase: string;
    end: { reason: string };
    artifacts: { status: string };
  };
  assert.deepEqual([record.phase, record.end.reason, record.artifacts.status], ['ended', 'end', 'preserved']);

  // Remove reaches the Daytona environment: nothing runs, the host runtime of the boot goes, the Work no longer holds its image.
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
  const removal = JSON.parse(await readFile(join(world.root, 'daytona', 'works', environment, 'removal.json'), 'utf8')) as { boots: string[] };
  assert.deepEqual(removal.boots, [boot]);
  // The Work's consumption is in Sandbox-seconds, from Daytona's creation of its Sandbox to the end the Factory confirmed, still shown after
  // Remove; the build of the key stays counted, and no Work holds the key any more. No spending API, no price.
  const usage = (await control.inspect({ kind: 'usage' })) as UsageView;
  const consumed = usage.works[0]!.boots![0]!;
  const endedAt = (JSON.parse(await readFile(join(world.root, 'daytona', 'works', environment, 'boots', boot, 'boot.json'), 'utf8')) as { end: { at: string } })
    .end.at;
  assert.deepEqual(
    [consumed.adapter, consumed.unit, consumed.seconds, consumed.measured, consumed.unknown, consumed.measurement],
    ['daytona', 'sandbox-seconds', (Date.parse(endedAt) - Date.parse(sandbox.createdAt!)) / 1000, 1, 0, 'complete'],
  );
  assert.deepEqual(
    consumed.items.map(item => [item.boot, item.size, item.startedAt, item.endedAt]),
    [[boot, '2 vCPU / 4 GiB / 10 GiB disk', sandbox.createdAt, endedAt]],
  );
  const [builds] = usage.environmentBuilds ?? [];
  assert.ok(builds?.status === 'reported' && builds.adapter === 'daytona');
  assert.deepEqual(
    builds.keys.map(entry => [entry.name, entry.builds, entry.works, entry.last.outcome]),
    [[fake.account.images[0]!.name, 1, 0, 'created']],
  );
  assert.doesNotMatch(JSON.stringify(usage.works[0]!.boots) + JSON.stringify(usage.environmentBuilds), /usd|dollar|price|cost/i);
  stop.abort();
  assert.deepEqual(await running, { kind: 'clean' });
  assert.deepEqual(processes, [], 'the journey created no process');
});
