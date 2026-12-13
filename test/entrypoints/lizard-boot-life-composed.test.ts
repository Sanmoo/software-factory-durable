import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { WorkView } from '../../src/control/index.js';
import type { BootRef, EnvironmentRef, ReadResult } from '../../src/sandbox/index.js';
import { executionClock } from '../control/budget-doubles.js';
import { bootLifeWorkers, preservedSession, publishTo, workBranchPush } from './boot-life-workers.js';
import { executionsOf, lizardWorld, remoteUrl, runComposedControl, tip } from './composed-fixture.js';

// The life of a Lizard boot the Factory did not end, and the planned swap, over the shared composed setup (`composed-fixture.ts`; the
// journey without either is `lizard-journey-composed.test.ts`): what the boot owner makes of each state Lizard reports for the Sandbox of a
// working Builder, the Loss (no loss marker: a Lizard Sandbox has no terminate hook) and the substitute session that continues from the
// Work branch, and the swap before the boot's limit with the durations of the profile. Dublê não comprova fronteira substituída.
const wip = 'e'.repeat(40);

/** The in-memory Lizard account of a world, as the scenarios end its Sandboxes with. */
type LizardFake = Awaited<ReturnType<typeof lizardWorld>>['fake'];

/**
 * A Builder at work in its Lizard Sandbox: it publishes a work-in-progress commit to the Work branch with the token of its process (the
 * scripted worker has no gate; it stands for what a gate published earlier), then starts `mvn deploy`, a command that only the end of its
 * environment ends. `results` are its calls' outcomes, in order.
 */
async function builderAtWork(t: { after(fn: () => Promise<void> | void): void }) {
  const lizard = await lizardWorld(t, { body: 'Add docs/FACTORY_SMOKE.md and deploy it.' });
  const { world, fake, guests } = lizard;
  guests.world.origins[remoteUrl] = { commits: [tip], token: token => token.startsWith('synthetic-installation-secret-'), tip: lizard.branchTip };
  const results: string[] = [];
  let aborted = false;
  const outcome = (result: ReadResult) => (result.status === 'success' ? 'success' : result.code);
  const scripted = bootLifeWorkers(world.root, guests, 'lizard', {
    'builder-initial': async ({ launch, bash, signal }) => {
      signal.addEventListener('abort', () => (aborted = true), { once: true });
      const branch = /branch=(\S+)/.exec(launch.prompt)![1]!;
      results.push(`push:${outcome(await bash(workBranchPush(branch), publishTo(lizard, branch, wip)))}`);
      const deploy = bash('mvn deploy', async (_guest, run) => {
        results.push('deploy:started');
        await run.disconnected;
        return 0;
      });
      results.push(`deploy:${outcome(await deploy)}`);
      return { status: 'failure', code: 'WORKER_INTERRUPTED' };
    },
  });
  const composed = await runComposedControl(t, lizard, { launcher: scripted.launcher, describe: value => value?.execution });
  await composed.settle('deploy running', () => results.includes('deploy:started'));
  const first = (await composed.work())!.execution!;
  const sandboxOf = (boot: string) => fake.account.sandboxes.find(item => item.metadata['software-factory-boot'] === boot)!;
  const sandbox = sandboxOf(first.dispatch.boot!);
  const [port] = composed.ports.sandboxes;
  /** What the composed Sandbox port observes of the first boot now. */
  const observe = () => port!.sandbox.observe!({ environment: first.dispatch.environment! as EnvironmentRef, boot: first.dispatch.boot! as BootRef });
  const deletes = () => fake.calls.filter(call => call.operation === 'deleteSandbox' && call.input === sandbox.id).length;
  return { ...lizard, ...composed, scripted, results, aborted: () => aborted, first, sandbox, sandboxOf, observe, deletes };
}

test("on Lizard, the planned swap comes from Control's boot calendar with the durations of the profile: the work in progress is published, the Sandbox deleted, and the same session continues in a new Sandbox from it", async t => {
  const maxBootSeconds = 1200,
    rotationMarginSeconds = 300;
  const lizard = await lizardWorld(t, { body: 'Add docs/FACTORY_SMOKE.md' }, { maxBootSeconds, rotationMarginSeconds });
  const { world, fake, guests } = lizard;
  guests.world.origins[remoteUrl] = { commits: [tip], token: token => token.startsWith('synthetic-installation-secret-'), tip: lizard.branchTip };
  const mono = executionClock();
  let working = false;
  const scripted = bootLifeWorkers(world.root, guests, 'lizard', {
    // The working session yields at the Host's directive, with nothing concluded.
    'builder-initial': async ({ request, swap }) => {
      working = true;
      await swap;
      return { status: 'boot-swap', session: (await preservedSession(world.root, request))! };
    },
    // The notice: it publishes the work in progress with the ONE command the notice names.
    'builder-swap-notice': async ({ launch, bash }) => {
      const command =
        /^- Then publish with exactly this command, ALONE as its own bash call \(any other push is refused\): (git -C \/workspace\/checkout push \S+ HEAD:refs\/heads\/(\S+))$/m.exec(
          launch.prompt,
        )!;
      await bash(command[1]!, publishTo(lizard, command[2]!, wip));
      return { status: 'success' };
    },
  });
  const { ports, settle, stop, running } = await runComposedControl(t, lizard, {
    launcher: scripted.launcher,
    describe: value => [value?.execution?.state, value?.execution?.swaps, scripted.launched.map(item => item.phaseId)],
    executionClock: mono.clock,
  });
  assert.deepEqual(ports.sandboxes[0]?.sandbox.bootDuration, { maxSeconds: maxBootSeconds, rotationMarginSeconds });
  const before = await settle('Builder working', value => value?.execution?.state === 'started' && working && mono.sleepers() > 0);
  const first = before.execution!;
  const sandboxOf = (boot: string) => fake.account.sandboxes.find(item => item.metadata['software-factory-boot'] === boot)!;
  // Inside the margin nothing is asked of the Builder.
  mono.advance((maxBootSeconds - rotationMarginSeconds) * 1000 - 1000);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(
    scripted.launched.map(item => item.phaseId),
    ['builder-initial'],
  );
  mono.advance(1000);
  const continued = await settle('continued in the new boot', () => scripted.launched.some(item => item.phaseId === 'builder-continuation'));
  const execution = continued.execution!;
  const next = scripted.launched.find(item => item.phaseId === 'builder-continuation')!;
  // The same Execution and Slot, in a new Sandbox; the first one was deleted before the new one was created, and no recovery was spent.
  assert.deepEqual([continued.previousExecutions.length, execution.executionId, execution.slot.reservedAt], [0, first.executionId, first.slot.reservedAt]);
  assert.deepEqual(
    scripted.launched.map(item => [item.phaseId, item.boot === first.dispatch.boot]),
    [
      ['builder-initial', true],
      ['builder-swap-notice', true],
      ['builder-continuation', false],
    ],
  );
  assert.equal(execution.dispatch.boot, next.boot);
  const [old, replacement] = [sandboxOf(first.dispatch.boot!), sandboxOf(next.boot)];
  assert.equal(old.state, 'deleted');
  assert.ok(old.changedAt <= Date.parse(replacement.startedAt!), 'never two Sandboxes of the Work at once');
  assert.equal(guests.guestOf(replacement.id)!.repository!.commit, wip);
  assert.deepEqual(
    execution.swaps?.map(swap => [swap.fromBoot, swap.outcome?.status, swap.outcome?.commit, swap.outcome?.toBoot]),
    [[first.dispatch.boot, 'swapped', wip, next.boot]],
  );
  assert.deepEqual([continued.losses ?? [], execution.interruption ?? null], [[], null]);
  const record = JSON.parse(
    await readFile(join(world.root, 'lizard', 'works', first.dispatch.environment!, 'boots', first.dispatch.boot!, 'boot.json'), 'utf8'),
  ) as { phase: string; end: { reason: string } };
  assert.deepEqual([record.phase, record.end.reason], ['ended', 'planned-swap']);
  stop.abort();
  assert.deepEqual(await running, { kind: 'clean' });
});

test('on Lizard, a Sandbox that is starting, paused or unreadable ends nothing: the call in flight goes on and no loss is recorded', async t => {
  const at = await builderAtWork(t);
  const { fake, sandbox, watch } = at;
  const unchanged = async (label: string) => {
    for (let round = 0; round < 2; round += 1) await watch.tick();
    const execution = (await at.work())!.execution!;
    assert.deepEqual(
      [execution.executionId, execution.state, execution.end ?? null, (await at.work())!.losses ?? [], at.results, at.aborted(), at.deletes()],
      [at.first.executionId, 'started', null, [], ['push:success', 'deploy:started'], false, 0],
      label,
    );
  };
  assert.equal((await at.observe()).condition, 'active');
  await unchanged('running');
  // A Sandbox Lizard is still bringing up counts as alive; one in between (paused, stopping) is never read as a death.
  Object.assign(sandbox, { state: 'starting', changedAt: fake.account.clock.now });
  assert.equal((await at.observe()).condition, 'active', 'starting');
  await unchanged('starting');
  for (const state of ['paused', 'stopping']) {
    Object.assign(sandbox, { state, changedAt: fake.account.clock.now });
    assert.equal((await at.observe()).condition, 'indeterminate', state);
    await unchanged(state);
  }
  sandbox.state = 'running';
  fake.account.reachable = false;
  assert.equal((await at.observe()).condition, 'indeterminate', 'the API does not answer');
  await unchanged('the API does not answer');
  fake.account.reachable = true;
  assert.equal((await at.observe()).condition, 'active');
  at.stop.abort();
  assert.deepEqual(await at.running, { kind: 'clean' });
});

/** How a Lizard Sandbox ends without the Factory asking, and whether the Factory deletes it before it confirms the end (never one Lizard already deleted). */
type Unasked = {
  label: string;
  /** Ends the Sandbox from outside the Factory (Lizard itself, the Operator, or the deadline Lizard deletes it at). */
  end?: (fake: LizardFake, id: string) => void;
  /** A state Lizard reports that will never run again, with Lizard still holding the Sandbox. */
  state?: string;
  deletes: number;
};
const unasked: Unasked[] = [
  {
    label: 'deleted from outside (Lizard no longer finds it)',
    end: (fake, id) => fake.deleteFromOutside(id),
    deletes: 0,
  },
  {
    label: 'past the deadline Lizard deletes it at',
    end: (fake, id) => {
      const sandbox = fake.account.sandboxes.find(item => item.id === id)!;
      fake.advance(Math.ceil((sandbox.deleteAt - fake.account.clock.now) / 1000));
    },
    deletes: 0,
  },
  { label: 'stopped', state: 'stopped', deletes: 1 },
  { label: 'in error', state: 'error', deletes: 1 },
];

for (const how of unasked)
  test(`on Lizard, a Sandbox ${how.label} without a stop asked is a Loss: the call in flight ends as the environment's end, and the Slot is released once Lizard no longer has it`, async t => {
    const at = await builderAtWork(t);
    const { fake, sandbox, watch } = at;
    if (how.end) how.end(fake, sandbox.id);
    else Object.assign(sandbox, { state: how.state, changedAt: fake.account.clock.now });
    await watch.expire();
    const executionOf = (value: WorkView | undefined) => executionsOf(value).find(item => item.executionId === at.first.executionId);
    const lost = await at.settle('loss recorded', value => value?.losses?.length === 1 && executionOf(value)?.slot.held === false);
    const ended = executionOf(lost)!;
    assert.deepEqual([ended.end?.outcome, ended.end?.code, ended.end?.cessation], ['failure', 'SANDBOX_ENVIRONMENT_ENDED', 'confirmed']);
    // The call in flight was answered as the environment's end and the worker's lifetime was ended, as on the other adapters.
    assert.deepEqual(at.results, ['push:success', 'deploy:started', 'deploy:SANDBOX_ENVIRONMENT_ENDED']);
    assert.equal(at.aborted(), true);
    assert.deepEqual(
      ended.indeterminateEffects?.map(effect => [effect.tool, effect.description, effect.outcome]),
      [['bash', 'mvn deploy', 'environment-ended']],
    );
    // The Factory deleted what still existed and Lizard was not removing, before it confirmed the end; Lizard no longer has the Sandbox.
    assert.deepEqual([sandbox.state, at.deletes()], ['deleted', how.deletes]);
    const record = JSON.parse(
      await readFile(join(at.world.root, 'lizard', 'works', at.first.dispatch.environment!, 'boots', at.first.dispatch.boot!, 'boot.json'), 'utf8'),
    ) as { phase: string; end: { reason: string } };
    assert.deepEqual([record.phase, record.end.reason], ['ended', 'loss']);
    // No terminate hook in a Lizard Sandbox: no loss marker; what survived is the Work branch on origin.
    const [loss] = lost.losses!;
    assert.deepEqual([loss!.boot, loss!.marker.state, loss!.confirmed.commit], [at.first.dispatch.boot, 'absent', wip]);
    at.stop.abort();
    assert.deepEqual(await at.running, { kind: 'clean' });
  });

test('on Lizard, the substitute session after a Loss continues from the Work branch, in a new Sandbox, with the uncertain call in its package', async t => {
  const at = await builderAtWork(t);
  at.fake.deleteFromOutside(at.sandbox.id);
  await at.watch.expire();
  at.session.jumpCalendar = true;
  await at.settle('substitute launched', () => at.scripted.launched.some(item => item.phaseId === 'builder-recovery'));
  const substitute = at.scripted.launched.find(item => item.phaseId === 'builder-recovery')!;
  assert.notEqual(substitute.boot, at.first.dispatch.boot);
  const replacement = at.sandboxOf(substitute.boot);
  assert.notEqual(replacement.id, at.sandbox.id);
  // Its checkout starts at the commit the lost Builder published to the Work branch: nothing of the lost Sandbox's disk.
  assert.equal(at.guests.guestOf(replacement.id)!.repository!.commit, wip);
  assert.ok(substitute.prompt.includes('Factory substitute-session package (recovery after a LOSS)'), substitute.prompt.slice(0, 200));
  assert.ok(substitute.prompt.includes(`Last confirmed commit: ${wip} (the tip of`));
  assert.ok(substitute.prompt.includes('Loss marker ref: none'));
  assert.match(substitute.prompt, new RegExp(`- bash \\(call call-2, boot ${at.first.dispatch.boot}, environment-ended, [^)]*\\): mvn deploy\n`));
  at.stop.abort();
  assert.deepEqual(await at.running, { kind: 'clean' });
});
