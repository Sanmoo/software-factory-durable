import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { WorkView } from '../../src/control/index.js';
import { launchToolNames, observePreservedSession, workerRuntimeDirectory, type HostSessionRef } from '../../src/platform/host/index.js';
import { createSandbox, type BootRef, type EnvironmentRef, type LambdaWorkerLauncher, type ReadResult, type ToolCall } from '../../src/sandbox/index.js';
import { executionClock } from '../control/budget-doubles.js';
import type { guestFake } from '../sandbox/lambda-guest-fake.js';
import { builderGh, daytonaWorld, executionsOf, remoteUrl, runComposedControl, tip } from './lambda-composed-fixture.js';

// The life of a Daytona boot the Factory did not end, and the planned swap, over the shared composed setup (`lambda-composed-fixture.ts`;
// the journey without either is `daytona-journey-composed.test.ts`): what the boot owner makes of each state Daytona reports for the
// Sandbox of a working Builder, the Loss and the substitute session that continues from the Work branch, and the swap before the boot's
// limit with the durations of the profile. Dublê não comprova fronteira substituída.
const wip = 'e'.repeat(40);

type Guests = ReturnType<typeof guestFake>;
type Command = Guests['world']['commands'][string];
type Launch = { phaseId: string; boot: string; prompt: string };
type Request = Parameters<LambdaWorkerLauncher>[0];
type Turn = (input: {
  launch: Launch;
  request: Request;
  /** One bash call through the owner's tool endpoint; `handler` is what the command does in the guest. */
  bash: (command: string, handler: Command) => Promise<ReadResult>;
  signal: AbortSignal;
  /** Resolves when the Host delivers the `boot-swap` directive to this invocation. */
  swap: Promise<void>;
}) => Promise<{ status: 'success' } | { status: 'failure'; code: string } | { status: 'boot-swap'; session?: HostSessionRef }>;

/** The worker processes: each launch runs the turn of its phase with the tool endpoint the owner bound for it; a phase without one waits. */
function workers(root: string, guests: Guests, turns: Record<string, Turn>) {
  const launched: Launch[] = [];
  const launcher: LambdaWorkerLauncher = async (request, endpoint, signal) => {
    const context = request.context;
    const launch = { phaseId: context.phaseId, boot: context.bootRef, prompt: request.prompt };
    launched.push(launch);
    const tools = createSandbox({ adapter: 'daytona', root, toolEndpoint: endpoint });
    let calls = 0;
    const bash = (command: string, handler: Command) => {
      guests.world.commands[command] = handler;
      return tools.executeTool(context, { callId: `call-${(calls += 1)}`, name: 'bash', command } as ToolCall, () => {}, new AbortController().signal);
    };
    let swapped!: () => void;
    const swap = new Promise<void>(resolve => {
      swapped = resolve;
    });
    const receipt = { workId: context.workId, id: randomUUID() };
    const waits: Turn = () =>
      new Promise(resolve => signal.addEventListener('abort', () => resolve({ status: 'failure', code: 'WORKER_INTERRUPTED' }), { once: true }));
    const completed = (turns[context.phaseId] ?? waits)({ launch, request, bash, signal, swap }).then(end => ({ ...end, receipt }));
    return {
      started: Promise.resolve({ receipt, invocation: { executionId: context.executionId, invocationId: context.invocationId } }),
      completed: completed as Awaited<ReturnType<LambdaWorkerLauncher>>['completed'],
      deliver: async directive => {
        if ((directive as { kind?: string }).kind !== 'boot-swap') return false;
        swapped();
        return true;
      },
    };
  };
  return { launcher, launched };
}

/**
 * The session a Builder invocation leaves on the Host when it yields, as the worker launch observes it: a session file in the private
 * directory of its worker in the boot's runtime tree, with the tool set of its launch.
 */
async function preservedSession(root: string, request: Request) {
  const sessions = join(workerRuntimeDirectory(root, request.context.bootRef), 'w-scripted1', 'profile', 'sessions');
  await mkdir(sessions, { recursive: true, mode: 0o700 });
  const file = join(sessions, 'session.jsonl');
  await writeFile(file, `${JSON.stringify({ type: 'session', version: 3, id: 'scripted-1', timestamp: 't', cwd: '/workspace' })}\n`, { mode: 0o600 });
  return observePreservedSession(root, sessions, file, launchToolNames({ ...request, handoff: request.handoff !== undefined }), request);
}

/** The push of `sha` to the Work branch `branch` with the token of the Builder's process: the branch is created on the GitHub world. */
const pushTo =
  (daytona: Awaited<ReturnType<typeof daytonaWorld>>, branch: string, sha: string): Command =>
  async (guest, run) => {
    guest.repository = { ...guest.repository!, commit: sha };
    daytona.guests.world.origins[remoteUrl]!.commits.push(sha);
    const status = await builderGh(daytona.gh, run.environment.GH_TOKEN ?? '', '/repos/acme/project/git/refs', { ref: `refs/heads/${branch}`, sha });
    return status === 201 ? 0 : 1;
  };

/**
 * A Builder at work in its Sandbox: it pushes a work-in-progress commit to the Work branch with the token of its process (the scripted
 * worker has no push guard; it stands for what a gate published earlier), then starts `mvn deploy`, a command that only the end of its
 * environment ends. `results` are its calls' outcomes, in order.
 */
async function builderAtWork(t: { after(fn: () => Promise<void> | void): void }) {
  const daytona = await daytonaWorld(t, { body: 'Add docs/FACTORY_SMOKE.md and deploy it.' });
  const { world, fake, guests } = daytona;
  guests.world.origins[remoteUrl] = { commits: [tip], token: token => token.startsWith('synthetic-installation-secret-'), tip: daytona.branchTip };
  const results: string[] = [];
  let aborted = false;
  const outcome = (result: ReadResult) => (result.status === 'success' ? 'success' : result.code);
  const scripted = workers(world.root, guests, {
    'builder-initial': async ({ launch, bash, signal }) => {
      signal.addEventListener('abort', () => (aborted = true), { once: true });
      const branch = /branch=(\S+)/.exec(launch.prompt)![1]!;
      results.push(`push:${outcome(await bash(`git -C /workspace/checkout push origin HEAD:refs/heads/${branch}`, pushTo(daytona, branch, wip)))}`);
      const deploy = bash('mvn deploy', async (_guest, run) => {
        results.push('deploy:started');
        await run.disconnected;
        return 0;
      });
      results.push(`deploy:${outcome(await deploy)}`);
      return { status: 'failure', code: 'WORKER_INTERRUPTED' };
    },
  });
  const composed = await runComposedControl(t, daytona, { launcher: scripted.launcher, describe: value => value?.execution });
  await composed.settle('deploy running', () => results.includes('deploy:started'));
  const first = (await composed.work())!.execution!;
  const sandboxOf = (boot: string) => fake.account.sandboxes.find(item => item.labels['software-factory-boot'] === boot)!;
  const sandbox = sandboxOf(first.dispatch.boot!);
  const [port] = composed.ports.sandboxes;
  /** What the composed Sandbox port observes of the first boot now. */
  const observe = () => port!.sandbox.observe!({ environment: first.dispatch.environment! as EnvironmentRef, boot: first.dispatch.boot! as BootRef });
  const deletes = () => fake.calls.filter(call => call.operation === 'deleteSandbox' && call.input === sandbox.id).length;
  return { ...daytona, ...composed, scripted, results, aborted: () => aborted, first, sandbox, sandboxOf, observe, deletes };
}

test('on Daytona, a Sandbox that is started, in between or unreadable ends nothing: the call in flight goes on and no loss is recorded', async t => {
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
  await unchanged('started');
  for (const state of ['starting', 'stopping', 'restoring', 'archiving']) {
    sandbox.state = state;
    assert.equal((await at.observe()).condition, 'indeterminate', state);
    await unchanged(state);
  }
  sandbox.state = 'started';
  fake.account.reachable = false;
  assert.equal((await at.observe()).condition, 'indeterminate', 'the API does not answer');
  await unchanged('the API does not answer');
  fake.account.reachable = true;
  assert.equal((await at.observe()).condition, 'active');
  at.stop.abort();
  assert.deepEqual(await at.running, { kind: 'clean' });
});

/** How a Sandbox ends without the Factory asking, and whether the Factory deletes it before it confirms the end (never one Daytona is removing). */
const unasked = [
  {
    label: 'deleted from outside (Daytona no longer finds it)',
    end: (fake: { deleteFromOutside(id: string): void }, id: string) => fake.deleteFromOutside(id),
    deletes: 0,
  },
  { label: 'being destroyed', state: 'destroying', deletes: 0 },
  { label: 'stopped', state: 'stopped', deletes: 1 },
  { label: 'in error', state: 'error', deletes: 1 },
] as const;

for (const how of unasked)
  test(`on Daytona, a Sandbox ${how.label} without a stop asked is a Loss: the call in flight ends as the environment's end, and the Slot is released once Daytona no longer has it`, async t => {
    const at = await builderAtWork(t);
    const { fake, sandbox, watch } = at;
    if ('end' in how) how.end(fake, sandbox.id);
    else Object.assign(sandbox, { state: how.state, changedAt: fake.account.clock.now });
    await watch.expire();
    const executionOf = (value: WorkView | undefined) => executionsOf(value).find(item => item.executionId === at.first.executionId);
    const lost = await at.settle('loss recorded', value => value?.losses?.length === 1 && executionOf(value)?.slot.held === false);
    const ended = executionOf(lost)!;
    assert.deepEqual([ended.end?.outcome, ended.end?.code, ended.end?.cessation], ['failure', 'SANDBOX_ENVIRONMENT_ENDED', 'confirmed']);
    // The call in flight was answered as the environment's end and the worker's lifetime was ended, as on Lambda.
    assert.deepEqual(at.results, ['push:success', 'deploy:started', 'deploy:SANDBOX_ENVIRONMENT_ENDED']);
    assert.equal(at.aborted(), true);
    assert.deepEqual(
      ended.indeterminateEffects?.map(effect => [effect.tool, effect.description, effect.outcome]),
      [['bash', 'mvn deploy', 'environment-ended']],
    );
    // The Factory deleted what still existed and Daytona was not removing, before it confirmed the end; Daytona no longer has the Sandbox.
    assert.deepEqual([sandbox.state, at.deletes()], ['destroyed', how.deletes]);
    const record = JSON.parse(
      await readFile(join(at.world.root, 'daytona', 'works', at.first.dispatch.environment!, 'boots', at.first.dispatch.boot!, 'boot.json'), 'utf8'),
    ) as { phase: string; end: { reason: string } };
    assert.deepEqual([record.phase, record.end.reason], ['ended', 'loss']);
    // No terminate hook on Daytona: no loss marker; what survived is the Work branch on origin.
    const [loss] = lost.losses!;
    assert.deepEqual([loss!.boot, loss!.marker.state, loss!.confirmed.commit], [at.first.dispatch.boot, 'absent', wip]);
    at.stop.abort();
    assert.deepEqual(await at.running, { kind: 'clean' });
  });

test('on Daytona, the substitute session after a Loss continues from the Work branch, in a new Sandbox, with the uncertain call in its package', async t => {
  const at = await builderAtWork(t);
  at.fake.deleteFromOutside(at.sandbox.id);
  await at.watch.expire();
  at.session.jumpCalendar = true;
  await at.settle('substitute launched', () => at.scripted.launched.some(item => item.phaseId === 'builder-recovery'));
  const substitute = at.scripted.launched.find(item => item.phaseId === 'builder-recovery')!;
  assert.notEqual(substitute.boot, at.first.dispatch.boot);
  const replacement = at.sandboxOf(substitute.boot);
  assert.notEqual(replacement.id, at.sandbox.id);
  // Its checkout starts at the commit the lost Builder pushed to the Work branch: nothing of the lost Sandbox's disk.
  assert.equal(at.guests.guestOf(replacement.id)!.repository!.commit, wip);
  assert.ok(substitute.prompt.includes('Factory substitute-session package (recovery after a LOSS)'), substitute.prompt.slice(0, 200));
  assert.ok(substitute.prompt.includes(`Last confirmed commit: ${wip} (the tip of`));
  assert.ok(substitute.prompt.includes('Loss marker ref: none'));
  assert.match(substitute.prompt, new RegExp(`- bash \\(call call-2, boot ${at.first.dispatch.boot}, environment-ended, [^)]*\\): mvn deploy\n`));
  at.stop.abort();
  assert.deepEqual(await at.running, { kind: 'clean' });
});

test("on Daytona, the planned swap comes from Control's boot calendar with the durations of the profile: the work in progress is published, the Sandbox deleted, and the same session continues in a new Sandbox from it", async t => {
  const maxBootSeconds = 1200,
    rotationMarginSeconds = 300;
  const daytona = await daytonaWorld(t, { body: 'Add docs/FACTORY_SMOKE.md' }, { maxBootSeconds, rotationMarginSeconds });
  const { world, fake, guests } = daytona;
  guests.world.origins[remoteUrl] = { commits: [tip], token: token => token.startsWith('synthetic-installation-secret-'), tip: daytona.branchTip };
  const mono = executionClock();
  let working = false;
  const scripted = workers(world.root, guests, {
    // The working session yields at the Host's directive, with nothing concluded.
    'builder-initial': async ({ request, swap }) => {
      working = true;
      await swap;
      return { status: 'boot-swap', session: (await preservedSession(world.root, request))! };
    },
    // The notice: it publishes the work in progress with the ONE push the notice names.
    'builder-swap-notice': async ({ launch, bash }) => {
      const push =
        /^- Then publish with exactly this command, ALONE as its own bash call \(any other push is refused\): (git -C \/workspace\/checkout push \S+ HEAD:refs\/heads\/(\S+))$/m.exec(
          launch.prompt,
        )!;
      await bash(push[1]!, pushTo(daytona, push[2]!, wip));
      return { status: 'success' };
    },
  });
  const { ports, settle, stop, running } = await runComposedControl(t, daytona, {
    launcher: scripted.launcher,
    describe: value => [value?.execution?.state, value?.execution?.swaps, scripted.launched.map(item => item.phaseId)],
    executionClock: mono.clock,
  });
  assert.deepEqual(ports.sandboxes[0]?.sandbox.bootDuration, { maxSeconds: maxBootSeconds, rotationMarginSeconds });
  const before = await settle('Builder working', value => value?.execution?.state === 'started' && working && mono.sleepers() > 0);
  const first = before.execution!;
  const sandboxOf = (boot: string) => fake.account.sandboxes.find(item => item.labels['software-factory-boot'] === boot)!;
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
  assert.equal(old.state, 'destroyed');
  assert.ok(old.changedAt <= Date.parse(replacement.createdAt!), 'never two Sandboxes of the Work at once');
  assert.equal(guests.guestOf(replacement.id)!.repository!.commit, wip);
  assert.deepEqual(
    execution.swaps?.map(swap => [swap.fromBoot, swap.outcome?.status, swap.outcome?.commit, swap.outcome?.toBoot]),
    [[first.dispatch.boot, 'swapped', wip, next.boot]],
  );
  assert.deepEqual([continued.losses ?? [], execution.interruption ?? null], [[], null]);
  const record = JSON.parse(
    await readFile(join(world.root, 'daytona', 'works', first.dispatch.environment!, 'boots', first.dispatch.boot!, 'boot.json'), 'utf8'),
  ) as { phase: string; end: { reason: string } };
  assert.deepEqual([record.phase, record.end.reason], ['ended', 'planned-swap']);
  stop.abort();
  assert.deepEqual(await running, { kind: 'clean' });
});
