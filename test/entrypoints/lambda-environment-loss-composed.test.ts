import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { UsageView, WorkView } from '../../src/control/index.js';
import { recordWorkerLaunch, workerRuntimeDirectory } from '../../src/platform/host/index.js';
import { createSandbox, type LambdaServiceFactory, type LambdaWorkerLauncher, type ReadResult, type ToolCall } from '../../src/sandbox/index.js';
import type { FakeGuest } from '../sandbox/lambda-guest-fake.js';
import { builderGh, executionsOf, lambdaWorld, observationIntervalSeconds, remoteUrl, runComposedControl, tip } from './lambda-composed-fixture.js';

// The loss variants of a Lambda boot, over the shared composed setup (`lambda-composed-fixture.ts`; the journey without loss is
// `lambda-journey-composed.test.ts`). Each scenario keeps only what its loss adds: the environment dying under a running Builder and the
// substitute session that follows it; and a boot Control itself ends as a loss because its work was not published.
// What the scripted worker shows is the MECHANISM: that a real model follows the conduct of the substitute package (never repeats the
// effect, concludes, asks) is the question of the acceptance campaign. The real worker's side of the lifetime signal (the supervisor's
// abort directive) is `test/workers/environment-ended.test.ts`; the latch's own denial code is `test/sandbox/lambda-environment-death.test.ts`.
const unpublished = 'd'.repeat(40),
  concluded = 'e'.repeat(40);
const questionId = '11111111-2222-4333-8444-000000000013';

/** What the substituted worker process leaves on the Host, like the real launch and the SDK: its private directory, named after the
 * invocation by the launch record, and the session file with the usage of the requests made before the environment died. */
async function leaveSession(root: string, context: Parameters<LambdaWorkerLauncher>[0]['context']) {
  const workerDirectory = join(workerRuntimeDirectory(root, context.bootRef), 'w-scripted1');
  await mkdir(join(workerDirectory, 'profile', 'sessions'), { recursive: true, mode: 0o700 });
  await recordWorkerLaunch(workerDirectory, {
    workId: context.workId,
    executionId: context.executionId,
    invocationId: context.invocationId,
    role: context.role,
  });
  const usage = (stopReason: string, n: number) => ({
    type: 'message',
    id: `a${n}`,
    message: {
      role: 'assistant',
      provider: 'p',
      model: 'm',
      stopReason,
      usage:
        n === 1
          ? { input: 30, output: 20, cacheRead: 10, cacheWrite: 0, totalTokens: 60 }
          : { input: 3, output: 2, cacheRead: 1, cacheWrite: 0, totalTokens: 6 },
    },
  });
  await writeFile(
    join(workerDirectory, 'profile', 'sessions', 'session.jsonl'),
    [{ type: 'session', version: 3, id: 'scripted-1', timestamp: 't', cwd: '/workspace' }, usage('stop', 1), usage('aborted', 2)]
      .map(entry => JSON.stringify(entry))
      .join('\n'),
    { mode: 0o600 },
  );
}

test('the environment dies under a running Builder: nothing of the agent happens after the confirmed cessation, Control ends the activation as a loss, and the substitute session gets the package, is made to publish by the gate and asks; the answer moves the Work forward', async t => {
  const lambda = await lambdaWorld(t, { body: 'Add docs/FACTORY_SMOKE.md and deploy it.' });
  const { world, fake, guests, watch } = lambda;
  const origin = {
    commits: [tip],
    token: (token: string) => token.startsWith('synthetic-installation-secret-'),
    push: lambda.markerPush,
    tip: lambda.branchTip,
  };
  guests.world.origins[remoteUrl] = origin;
  // ONE ordered log of everything the gate is about: model requests, tool calls, and the instant the SERVICE confirms the cessation.
  const log: string[] = [];
  const service: LambdaServiceFactory = profile => {
    const real = fake.service(profile);
    return {
      ...real,
      microvm: async id => {
        const read = await real.microvm(id);
        if (read.ok && read.value.state === 'TERMINATED' && !log.includes('cessation-confirmed')) log.push('cessation-confirmed');
        return read;
      },
    };
  };

  const launched: { role: string; phaseId: string; boot: string; executionId: string; prompt: string }[] = [];
  const effects: string[] = [];
  let aborted = false;
  let longRunning!: () => void;
  const inLongCommand = new Promise<void>(resolve => {
    longRunning = resolve;
  });
  let lateCall: (() => Promise<ReadResult>) | undefined;
  const commands = guests.world.commands;
  commands['git status'] = () => 0;
  // The effect whose result will never arrive: a long command of a living environment that never ends by itself; the environment dies under it.
  commands['mvn deploy'] = async (_guest, run) => {
    effects.push('deploy-started');
    longRunning();
    await run.disconnected;
    return 0;
  };
  const launcher: LambdaWorkerLauncher = async (request, endpoint, signal, _secrets, relay) => {
    const context = request.context;
    const turn = launched.push({
      role: context.role,
      phaseId: context.phaseId,
      boot: context.bootRef,
      executionId: context.executionId,
      prompt: request.prompt,
    });
    const tools = createSandbox({ root: world.root, toolEndpoint: endpoint });
    let calls = 0;
    const bash = async (command: string, handler?: (guest: FakeGuest, environment: Record<string, string>) => number | Promise<number>) => {
      if (handler) commands[command] = (guest, run) => handler(guest, run.environment);
      if (turn === 1) log.push(`tool-call:${command}`);
      const result = await tools.executeTool(
        context,
        { callId: `call-${turn}-${(calls += 1)}`, name: 'bash', command } as ToolCall,
        () => {},
        new AbortController().signal,
      );
      if (turn === 1) log.push(`tool-result:${result.status === 'success' ? 'success' : result.code}`);
      effects.push(`${context.phaseId}:${command.split(' ').slice(0, 2).join(' ')}:${result.status === 'success' ? 'success' : result.code}`);
      return result;
    };
    const receipt = { workId: context.workId, id: randomUUID() };
    const started = Promise.resolve({ receipt, invocation: { executionId: context.executionId, invocationId: context.invocationId } });
    const done = (completed: Promise<Awaited<ReturnType<LambdaWorkerLauncher>>['completed'] extends Promise<infer R> ? R : never>) => ({
      started,
      completed,
      deliver: async () => false,
    });
    if (turn === 1) {
      await leaveSession(world.root, context);
      signal.addEventListener(
        'abort',
        () => {
          aborted = true;
          log.push('worker-aborted');
        },
        { once: true },
      );
      lateCall = () =>
        tools.executeTool(context, { callId: `late-${(calls += 1)}`, name: 'bash', command: 'git status' } as ToolCall, () => {}, new AbortController().signal);
      // The first Builder's agent loop: each turn is one "model request" and one tool call. It deliberately ignores a failed tool call and
      // goes on: only the end of its lifetime stops it.
      return done(
        (async () => {
          for (const command of ['git status', 'mvn deploy', 'git status', 'git status', 'git status']) {
            if (signal.aborted) break;
            log.push('model-request');
            await bash(command);
          }
          return { status: 'failure' as const, code: 'WORKER_INTERRUPTED' };
        })(),
      );
    }
    if (context.phaseId === 'builder-preservation')
      return done(
        (async () => {
          // The Builder the gate returned the refusal to: the ONE push its instruction names, with the token of its process environment.
          const push =
            /^- Then publish with exactly this command, ALONE as its own bash call \(any other push is refused\): (git -C \/workspace\/checkout push \S+ HEAD:refs\/heads\/(\S+))$/m.exec(
              request.prompt,
            )!;
          await bash(push[1]!, async (guest, environment) => {
            origin.commits.push(guest.repository!.commit);
            return (await builderGh(world.executable, environment.GH_TOKEN ?? '', '/repos/acme/project/git/refs', {
              ref: `refs/heads/${push[2]}`,
              sha: guest.repository!.commit,
            })) === 201
              ? 0
              : 1;
          });
          return { status: 'success' as const, receipt };
        })(),
      );
    if (turn === 2)
      return done(
        (async () => {
          // The SUBSTITUTE, doing what the conduct says: it does not run the deploy again, concludes the page (a commit), and asks.
          await bash('git status');
          await bash('git commit -m page', guest => {
            guest.repository = { ...guest.repository!, commit: concluded };
            return 0;
          });
          const question =
            'The Factory recorded bash call call-1-2 (mvn deploy) as environment-ended. Was the page deployed? May I repeat the deploy, or take it as done?';
          const asked = {
            questionId,
            question,
            context: '',
            sha256: createHash('sha256')
              .update(JSON.stringify({ question, context: '' }))
              .digest('hex'),
            reference: { workId: context.workId, id: randomUUID() },
          };
          const ack = await relay!.question(asked);
          effects.push(`question:${ack.status}`);
          return { status: 'question' as const, receipt, question: { ...asked, acknowledged: ack.status === 'recorded' } };
        })(),
      );
    // After the answer: a new session ends its turn (nothing left that this scenario follows).
    return done(
      (async () => {
        await bash('git status');
        return { status: 'success' as const, receipt };
      })(),
    );
  };

  const { ports, control, running, stop, session, work, settle } = await runComposedControl(t, lambda, {
    launcher,
    service,
    describe: value => ({
      state: value?.execution?.state,
      end: value?.execution?.end,
      held: value?.execution?.held,
      phase: value?.execution?.dispatch.phase,
      impediments: value?.impediments,
      gate: value?.execution?.preservationGate,
      pending: value?.pendingRecovery,
      launched: launched.map(item => item.phaseId),
      log,
      effects,
    }),
  });
  // Control learns that the sandbox watches its environment, and nothing of how: no profile, no interval.
  assert.deepEqual([ports.sandbox.capabilities?.environmentWatch, ports.configuration], [true, null]);
  assert.equal(JSON.stringify(ports.sandbox.capabilities).includes(String(observationIntervalSeconds)), false);
  const executionOf = (value: WorkView | undefined, id: string) => executionsOf(value).find(item => item.executionId === id);

  // 1. The Builder runs and is inside a long command; the environment is alive.
  await settle('started', value => value?.execution?.state === 'started');
  await inLongCommand;
  const first = (await work())!.execution!;
  const workId = (await work())!.work_id;
  const environment = first.dispatch.environment!,
    boot = first.dispatch.boot!;
  const guest = guests.guestOf(fake.account.microvms[0]!.microvmId)!;
  const reads = () => fake.calls.filter(call => call.operation === 'microvm').length;
  const before = reads();
  for (let round = 0; round < 3; round += 1) await watch.tick();
  // The watch asked the service once per interval of the profile, under the call in flight, and a long command ended nothing.
  assert.equal(reads() - before, 3);
  assert.deepEqual([...new Set(watch.intervals())], [observationIntervalSeconds * 1000]);
  assert.deepEqual([(await work())!.execution!.state, aborted, log.filter(entry => entry === 'model-request').length], ['started', false, 2]);
  // The host armed the loss marker holder of this boot when it delivered the Builder's grant: one fixed program as `builder`, the token
  // in its process environment only, the ref named by the Work and the boot.
  const markerRef = `refs/factory/lost/${workId}/${boot}`;
  const armed = guest.executions.filter(item => item.program === 'loss-marker-arm');
  assert.deepEqual(
    armed.map(item => [item.user, item.environmentNames]),
    [['builder', ['FACTORY_GIT_TOKEN', 'GIT_TERMINAL_PROMPT']]],
  );
  assert.deepEqual([guest.lossMarker?.remote, guest.lossMarker?.ref], [remoteUrl, markerRef]);
  assert.equal(armed[0]!.script.includes(guest.lossMarker!.token), false, 'the token is in no script');
  // The Builder committed work it never pushed; the service ends the MicroVM and calls the terminate hook, which takes no parameter.
  guest.repository!.commit = unpublished;
  assert.equal(guests.terminateHook(guest.microvmId), true);
  await Promise.all(lambda.pushes);
  // The MicroVM dies. Its open connection just hangs: nothing tells the host (what the continuity proof observed).
  fake.kill(guest.microvmId, 'MicroVM exceeded maximum lifetime.');
  assert.equal(log.includes('cessation-confirmed'), false);
  await watch.expire();
  const ended = executionOf(await settle('ended', value => executionOf(value, first.executionId)?.end != null), first.executionId)!;

  // THE GATE: nothing of the agent happens after the service confirmed the cessation.
  const confirmedAt = log.indexOf('cessation-confirmed');
  assert.notEqual(confirmedAt, -1, log.join(','));
  const after = log.slice(confirmedAt + 1);
  assert.deepEqual(
    after.filter(entry => entry === 'model-request'),
    [],
    `no model request after the confirmed cessation: ${log.join(',')}`,
  );
  assert.deepEqual(
    after.filter(entry => entry.startsWith('tool-call:')),
    [],
    `no tool call after the confirmed cessation: ${log.join(',')}`,
  );
  // The call in flight was cancelled and answered as "environment ended"; the worker's lifetime was ended by the owner.
  assert.deepEqual(
    after.filter(entry => entry.startsWith('tool-result:')),
    ['tool-result:SANDBOX_ENVIRONMENT_ENDED'],
  );
  assert.equal(aborted, true);
  assert.deepEqual(log.filter(entry => entry === 'model-request').length, 2, 'the loop had three more turns to take and took none');
  // A call a worker still attempts is denied, and nothing reaches the guest. (By now Control has also stopped the boot's owner, so the
  // endpoint itself may be gone.)
  const programs = guest.executions.length;
  const late = await lateCall!();
  assert.equal(late.status === 'failure' && ['SANDBOX_ENVIRONMENT_ENDED', 'TOOL_CHANNEL_CLOSED'].includes(late.code), true, JSON.stringify(late));
  assert.equal(guest.executions.length, programs);

  // Control ended the activation: the Execution is over as a loss, with what the sandbox observed, and nothing else was launched on that boot.
  assert.deepEqual([ended.end?.outcome, ended.end?.code], ['failure', 'SANDBOX_ENVIRONMENT_ENDED']);
  assert.deepEqual([ended.environmentEnd?.boot, ended.environmentEnd?.reason], [boot, 'MicroVM exceeded maximum lifetime.']);
  assert.deepEqual(
    launched.filter(item => item.boot === boot).map(item => [item.role, item.phaseId]),
    [['builder', 'builder-initial']],
  );
  const released = executionOf(await settle('slot released', value => executionOf(value, first.executionId)?.slot.held === false), first.executionId)!;
  assert.equal(released.end?.cessation, 'confirmed');
  // The started command is an uncertain effect of that Execution (the substitute session gets it).
  assert.deepEqual(
    released.indeterminateEffects?.map(effect => [effect.tool, effect.description, effect.outcome]),
    [['bash', 'mvn deploy', 'environment-ended']],
  );
  // The boot's record carries the end and the reason the service gave; nobody asked the service to terminate anything.
  const record = JSON.parse(await readFile(join(world.root, 'lambda', 'works', environment, 'boots', boot, 'boot.json'), 'utf8')) as {
    phase: string;
    end: { reason: string; stateReason: string; terminatedAt: string };
  };
  assert.deepEqual([record.phase, record.end.reason, record.end.stateReason], ['ended', 'loss', 'MicroVM exceeded maximum lifetime.']);
  assert.equal(typeof record.end.terminatedAt, 'string');
  assert.deepEqual(
    fake.mutations.filter(mutation => mutation.operation === 'terminateMicrovm'),
    [],
  );
  assert.equal(watch.pending(), 0, 'the watch of the dead boot is over');
  // The loss is on the Work, from Control's own reads of `origin`: nothing of the Work branch was ever pushed, and the marker ref holds the
  // commit the hook pushed. It is not preservation: nothing was confirmed and the Work has no branch on origin.
  const lostWork = await settle('loss recorded', value => value?.losses?.length === 1);
  const [loss] = lostWork.losses!;
  assert.deepEqual(
    [loss!.executionId, loss!.boot, loss!.reason, loss!.confirmed.commit, loss!.confirmed.source, loss!.session],
    [first.executionId, boot, 'MicroVM exceeded maximum lifetime.', null, 'none', { invocationId: first.invocationId, disposition: 'conserved-as-evidence' }],
  );
  assert.deepEqual([loss!.marker.state, loss!.marker.ref, loss!.marker.state === 'present' && loss!.marker.commit], ['present', markerRef, unpublished]);
  assert.equal(lostWork.preservation, undefined);
  assert.equal(typeof loss!.consumption.executionMs, 'number');
  // The old session's host directory (the boot's worker runtime) is still there: evidence, removed only by the Work's cleanup.
  assert.equal(
    await stat(join(world.root, 'r')).then(
      entry => entry.isDirectory(),
      () => false,
    ),
    true,
  );
  // The lost activation never returned its session, yet what it spent is counted: `factory usage` measures the session its invocation
  // left in the lost boot, as partial (it ended by loss; no hash was recorded), instead of dropping it as not recorded.
  const usage = ((await control.inspect({ kind: 'usage', work_id: workId })) as UsageView).works[0]!;
  const spent = usage.activities.find(item => item.executionId === first.executionId && item.role === 'builder')!;
  assert.deepEqual(
    [spent.measurement, spent.code, spent.entries, spent.failedOrAborted, spent.tokens, spent.session.state],
    ['partial', 'SESSION_ENDED_BY_LOSS', 2, 1, { input: 33, output: 22, cacheRead: 11, cacheWrite: 0, total: 66 }, 'partial'],
  );
  assert.ok(usage.total.tokens!.total >= 66 && usage.total.measurement === 'partial', JSON.stringify(usage.total));

  // 2. The substitute: back through the queue on one operational recovery (its persisted wait jumped, never slept), a new boot, and its
  // activation ends only after the gate accepted what it published.
  session.jumpCalendar = true;
  const asked = await settle(
    'substitute asked',
    value => value?.execution?.executionId !== first.executionId && value?.execution?.end?.outcome === 'question' && !value.execution.slot.held,
  );
  const substitute = asked.execution!;
  assert.deepEqual(
    [substitute.interruption?.reason, substitute.interruption?.code, substitute.charge?.kind, substitute.charge?.state],
    ['OPERATIONAL_RECOVERY', 'SANDBOX_ENVIRONMENT_ENDED', 'recovery', 'consumed'],
  );
  assert.notEqual(substitute.dispatch.boot, boot);
  assert.equal(fake.account.microvms.length, 2);
  // The package, from Control's records. The notice first; then the loss, the boots with their reasons, the uncertain effect the SANDBOX
  // reported for the lost boot, the marker Control read on origin, the consumption, and the conduct.
  const package_ = launched[1]!;
  assert.deepEqual([package_.phaseId, package_.executionId, package_.boot], ['builder-recovery', substitute.executionId, substitute.dispatch.boot]);
  assert.ok(package_.prompt.startsWith('Factory notice (new boot): this environment was RECREATED'), package_.prompt.slice(0, 200));
  assert.ok(package_.prompt.includes('Factory substitute-session package (recovery after a LOSS) for Ticket https://github.com/acme/project/issues/3.'));
  assert.ok(package_.prompt.includes(`LOSS declared by the Factory: the environment of boot ${boot} (Execution ${first.executionId}) ended on its own at `));
  assert.ok(package_.prompt.includes('(reported: MicroVM exceeded maximum lifetime.)'));
  assert.ok(package_.prompt.includes('Last confirmed commit: none.'));
  assert.match(package_.prompt, new RegExp(`- ${boot}: began as start, ended as loss \\(\\d+(\\.\\d+)? \\S+\\)`));
  assert.ok(package_.prompt.includes(`- ${substitute.dispatch.boot}: began as start, not ended (this environment)`));
  assert.ok(package_.prompt.includes(`Loss marker ref: ${markerRef} at ${unpublished}`));
  assert.ok(package_.prompt.includes(`- bash (call call-1-2, boot ${boot}, environment-ended, Execution ${first.executionId}): mvn deploy`), package_.prompt);
  assert.match(
    package_.prompt,
    /Accumulated consumption of this Work \(it does not restart with a loss\): 2 Execution\(s\), .* operational recoveries consumed 1 of 3/,
  );
  assert.match(package_.prompt, /1\. NEVER repeat an effect of uncertain result listed above/);
  assert.match(package_.prompt, /No transcript and no summary of the previous session is part of this package/);
  // As the scripted agent did them: the deploy started exactly once, in the lost boot; the page was concluded.
  assert.equal(effects.filter(entry => entry === 'deploy-started').length, 1);
  // By mechanism: the gate refused the unpublished commit, returned it to the Builder in the same boot, and only then let the activation
  // end. The Work branch on origin holds what the substitute concluded.
  assert.equal(substitute.preservationGate?.occasion, 'substitute-end');
  assert.deepEqual(
    substitute.preservationGate?.attempts.map(item => [item.outcome, item.code, item.commit ?? null]),
    [
      ['refused', 'HEAD_NOT_PUBLISHED', null],
      ['accepted', null, concluded],
    ],
  );
  assert.deepEqual(
    launched.slice(1, 3).map(item => [item.phaseId, item.boot]),
    [
      ['builder-recovery', substitute.dispatch.boot],
      ['builder-preservation', substitute.dispatch.boot],
    ],
  );
  let published: string | undefined;
  await world.update(state => {
    published = state.refs?.[asked.branch!];
  });
  assert.deepEqual([published, asked.preservation?.commit, asked.preservation?.occasion], [concluded, concluded, 'substitute-end']);
  // An ordinary Question, recorded through the relay; and the MicroVM of the substitute was ended before the wait.
  assert.ok(effects.includes('question:recorded'));
  assert.deepEqual(
    asked.impediments.map(item => item.code),
    ['QUESTION_PENDING'],
  );
  assert.deepEqual(
    fake.account.microvms.map(item => item.state),
    ['TERMINATED', 'TERMINATED'],
  );

  // 3. The answer moves the Work forward: a new boot from the published commit, with the answer in its first prompt.
  const receipt = await control.accept({
    request_id: 'answer-1',
    operation: 'answer',
    question_id: questionId,
    text: 'It was deployed: take it as done.',
    origin: 'local-cli',
  });
  assert.equal('outcome' in receipt && receipt.outcome, 'accepted', JSON.stringify(receipt));
  const finished = await settle(
    'resumed and ended',
    value => value?.execution?.executionId !== substitute.executionId && value?.execution?.end?.outcome === 'completed' && !value.execution.slot.held,
  );
  const resumed = launched.at(-1)!;
  assert.equal(resumed.executionId, finished.execution!.executionId);
  assert.ok(resumed.prompt.startsWith('Factory notice (new boot): this environment was RECREATED'));
  assert.ok(resumed.prompt.includes(`Starting commit: ${concluded}`));
  assert.ok(resumed.prompt.includes('It was deployed: take it as done.'));
  assert.equal(effects.filter(entry => entry === 'deploy-started').length, 1, 'the uncertain effect was never repeated');
  assert.equal(executionsOf(finished).length, 3);
  const shown = await control.inspect({ kind: 'show', work_id: workId });
  assert.equal('work' in shown && shown.work.budget?.recoveries.consumed, 1, 'one operational recovery for the loss; none for the resume after the answer');
  stop.abort();
  assert.deepEqual(await running, { kind: 'clean' });
});

// A boot CONTROL ends with unpublished work. The Builder fails with a commit it never pushed; Control's one check runs the real
// preservation program contract against the guest, the boot is stopped AS A LOSS (so the adapter keeps the loss marker holder armed for the
// terminate hook, `keepMarker`, and records the boot's end as `loss`), and the loss is recorded with the marker Control read on origin. The
// substitute that follows is the scenario above; here only the line of the package that names this cause.
test('a Builder that fails with unpublished work loses the boot visibly: the holder stays armed for the terminate hook, the boot ends as a loss, and the substitute package names the cause', async t => {
  const lambda = await lambdaWorld(t, { body: 'Add docs/FACTORY_SMOKE.md.' });
  const { world, fake, guests } = lambda;
  guests.world.origins[remoteUrl] = {
    commits: [tip],
    token: token => token.startsWith('synthetic-installation-secret-'),
    tip: () => null,
    push: lambda.markerPush,
  };
  // The guest's terminate hook runs when the SERVICE ends the MicroVM: whether a holder was still armed then is what `keepMarker` decides.
  const hooks: { microvmId: string; pushed: boolean }[] = [];
  const service: LambdaServiceFactory = profile => {
    const real = fake.service(profile);
    return {
      ...real,
      terminateMicrovm: async id => {
        hooks.push({ microvmId: id, pushed: guests.terminateHook(id) });
        await Promise.all(lambda.pushes);
        return real.terminateMicrovm(id);
      },
    };
  };
  const launched: { phaseId: string; boot: string; prompt: string }[] = [];
  const launcher: LambdaWorkerLauncher = async (request, _endpoint, signal) => {
    const context = request.context;
    const turn = launched.push({ phaseId: context.phaseId, boot: context.bootRef, prompt: request.prompt });
    const started = Promise.resolve({
      receipt: { workId: context.workId, id: randomUUID() },
      invocation: { executionId: context.executionId, invocationId: context.invocationId },
    });
    if (turn === 1) {
      // The first Builder commits work, never pushes it, and its activation fails (a transient worker failure).
      guests.guestOf(fake.account.microvms[0]!.microvmId)!.repository!.commit = unpublished;
      return { started, completed: Promise.resolve({ status: 'failure' as const, code: 'WORKER_INTERRUPTED' }), deliver: async () => false };
    }
    // The substitute: at work until the test ends.
    const completed = new Promise<{ status: 'failure'; code: string }>(resolve =>
      signal.addEventListener('abort', () => resolve({ status: 'failure', code: 'WORKER_INTERRUPTED' }), { once: true }),
    );
    return { started, completed, deliver: async () => false };
  };
  const { running, stop, session, settle } = await runComposedControl(t, lambda, {
    launcher,
    service,
    describe: value => ({
      state: value?.execution?.state,
      end: value?.execution?.end,
      held: value?.execution?.held,
      losses: value?.losses?.length,
      impediments: value?.impediments,
      launched: launched.map(item => item.phaseId),
    }),
  });
  session.jumpCalendar = true;

  const lost = await settle('loss recorded', value => value?.losses?.length === 1);
  const [loss] = lost.losses!;
  const failed = executionsOf(lost).find(item => item.executionId === loss!.executionId)!;
  const environment = failed.dispatch.environment!,
    boot = failed.dispatch.boot!;
  const first = fake.account.microvms[0]!;
  const guest = guests.guestOf(first.microvmId)!;
  // Control's one check ran the preservation program in the guest and found HEAD unpublished; nobody was asked to correct it.
  assert.deepEqual(
    failed.preservationGate?.attempts.map(item => [item.outcome, item.code]),
    [['refused', 'HEAD_NOT_PUBLISHED']],
  );
  assert.equal(guest.executions.filter(item => item.program === 'preservation-gate').length, 1);
  assert.deepEqual(
    [failed.end?.outcome, failed.end?.code, loss!.cause, loss!.boot, loss!.confirmed.commit],
    ['failure', 'WORKER_INTERRUPTED', 'ended-unpublished', boot, null],
  );
  // `keepMarker`: the holder armed with the Builder's grant was NOT ended before the stop, so the terminate hook of that MicroVM pushed
  // the committed HEAD to the marker ref, and Control read it on origin for the record.
  const lifecycle = guest.executions.filter(item => item.program.startsWith('loss-marker-')).map(item => item.program);
  assert.deepEqual([lifecycle.includes('loss-marker-arm'), lifecycle.at(-1)], [true, 'loss-marker-arm']);
  assert.deepEqual(hooks, [{ microvmId: first.microvmId, pushed: true }]);
  const markerRef = `refs/factory/lost/${lost.work_id}/${boot}`;
  assert.deepEqual([loss!.marker.state, loss!.marker.ref, loss!.marker.state === 'present' && loss!.marker.commit], ['present', markerRef, unpublished]);
  // The adapter's own record of the boot agrees with Control's: ended as a loss, by a stop that was asked as one.
  const record = JSON.parse(await readFile(join(world.root, 'lambda', 'works', environment, 'boots', boot, 'boot.json'), 'utf8')) as {
    phase: string;
    stop: { reason: string };
    end: { reason: string };
  };
  assert.deepEqual([record.phase, record.stop.reason, record.end.reason], ['ended', 'loss', 'loss']);

  // The Work comes back by itself in a NEW boot, and the substitute package names the cause of this loss.
  const resumed = await settle('substitute started', value => value?.execution?.executionId !== failed.executionId && value?.execution?.state === 'started');
  assert.notEqual(resumed.execution!.dispatch.boot, boot);
  assert.deepEqual(
    launched.map(item => item.phaseId),
    ['builder-initial', 'builder-recovery'],
  );
  const package_ = launched[1]!.prompt;
  assert.ok(
    package_.includes(
      `LOSS declared by the Factory: the environment of boot ${boot} (Execution ${failed.executionId}) was ended by the Factory because its work was not published`,
    ),
  );
  assert.ok(package_.includes(`Loss marker ref: ${markerRef} at ${unpublished}`));
  stop.abort();
  await running;
});
