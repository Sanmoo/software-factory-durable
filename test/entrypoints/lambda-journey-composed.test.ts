import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { UsageView } from '../../src/control/index.js';
import { bootMicrovms } from '../sandbox/lambda-guest-fake.js';
import { childProcesses, lambdaWorld, remoteUrl, runComposedControl, tip } from './composed-fixture.js';
import { head, scriptedWorkers } from './journey-workers.js';

// The Lambda journey, over the shared composed setup (`composed-fixture.ts`): a Work without external waits goes from its Ticket to
// its draft PR in one boot. The worker processes are scripted (`journey-workers.ts`) through the same owner endpoint, tool endpoint and
// notifications a real worker uses. What only this scenario proves: the happy path of a boot (reviews, preservation gate, same-boot publication, evidence,
// Stop, Remove, usage). The loss is `lambda-environment-loss-composed.test.ts`. Dublê não comprova fronteira substituída.

test('with the Lambda adapter, a Work without external waits goes from the Ticket to its draft PR in ONE boot of the production composition, then Stop and Remove', async t => {
  const processes = childProcesses(t);
  const lambda = await lambdaWorld(t, {
    body: 'Add docs/FACTORY_SMOKE.md. Validation: test -f docs/FACTORY_SMOKE.md',
    checks: { checkRuns: { [head]: [] }, statuses: { [head]: [] }, compare: { [`${tip}...${head}`]: { status: 'ahead', ahead_by: 1, behind_by: 0 } } },
  });
  const { world, fake, guests } = lambda;
  // `origin` accepts the reduced installation token the host mints for the clone (one per start), never a fixed secret of the guest.
  const cloneTokens: string[] = [];
  guests.world.origins[remoteUrl] = {
    commits: [tip],
    token: token => {
      cloneTokens.push(token);
      return token.startsWith('synthetic-installation-secret-');
    },
    tip: lambda.branchTip,
  };
  const workers = scriptedWorkers({ root: world.root, gh: lambda.gh, guests });
  const { ports, control, running, stop, time, settle } = await runComposedControl(t, lambda, {
    launcher: workers.launcher,
    describe: value => ({
      held: value?.execution?.held,
      end: value?.execution?.end,
      phase: value?.execution?.dispatch.phase,
      impediments: value?.impediments,
      publication: value?.publication && { state: value.publication.state, reasons: value.publication.reasons },
      verification: value?.execution?.review?.verification,
      launched: workers.launched.map(item => `${item.role}:${item.phaseId}`),
      effects: workers.effects,
    }),
  });
  // Control receives the boot duration only; the adapter's profile never reaches it.
  const [port] = ports.sandboxes;
  assert.deepEqual([port?.sandbox.bootDuration, port?.configuration], [{ maxSeconds: 28200, rotationMarginSeconds: 1800 }, null]);

  const published = await settle('published', value => value?.publication?.state === 'published');
  const executions = [...published.previousExecutions, published.execution!];
  assert.equal(executions.length, 1, 'Builder, reviews, treatment of the finding and the push are ONE Execution');
  const execution = executions[0]!;
  // Stop confirmed cessation BEFORE the Slot was released.
  assert.deepEqual([execution.end?.outcome, execution.end?.cessation, execution.slot.held], ['completed', 'confirmed', false]);
  assert.deepEqual(
    bootMicrovms(fake).map(microvm => microvm.state),
    ['TERMINATED'],
    'one MicroVM for the whole journey, ended by the service',
  );
  // Everything ran in the SAME boot, with no checkpoint between the Builder and the reviewers.
  assert.deepEqual(
    workers.launched.filter(item => item.role === 'builder').map(item => item.phaseId),
    ['builder-initial', 'builder-publication', 'builder-preservation'],
  );
  assert.equal(new Set(workers.launched.map(item => item.boot)).size, 1);
  assert.deepEqual(
    workers.launched
      .filter(item => item.role !== 'builder')
      .map(item => item.role)
      .sort(),
    ['spec', 'spec', 'standards', 'standards'],
    'two review rounds: the proposal, then the fix',
  );
  // Reviews of standards and spec, the finding and its treatment, verified by Control.
  assert.deepEqual(
    [execution.review!.verification!.status, execution.review!.verification!.treatments],
    [
      'verified',
      [
        {
          round: 1,
          role: 'spec',
          findingId: 'S1',
          outcome: 'fixed',
          basis: 'requirement',
          summary: 'The page does not state its validation.',
          justification: 'Added the validation line.',
          divergences: [],
        },
      ],
    ],
  );
  // The review identity was computed in the guest by the fixed host-run program, before and after each round.
  const guest = guests.guestOf(bootMicrovms(fake)[0]!.microvmId)!;
  const programs = guest.executions.map(item => item.program);
  assert.equal(programs.filter(name => name === 'proposal-identity').length >= 4, true, programs.join(','));
  assert.deepEqual([...new Set(guest.executions.filter(item => item.program === 'proposal-identity').map(item => item.user))], ['builder']);
  // The reviewers ran as the read-only user, with `read` and `bash`.
  assert.deepEqual(
    workers.effects.filter(effect => effect.kind.startsWith('reviewer-bash')).map(effect => effect.detail),
    ['success', 'success', 'success', 'success'],
  );
  assert.ok(guest.executions.some(item => item.user === 'reviewer' && item.script.includes('git status')));
  assert.equal(
    workers.effects.filter(effect => effect.kind.startsWith('read:')).every(effect => effect.detail === '/workspace/checkout/docs/FACTORY_SMOKE.md'),
    true,
  );
  // The clone happened IN the guest, from `origin`, at the commit Control read there, with a reduced credential that never stayed anywhere.
  assert.deepEqual([execution.request.baseCommit, execution.origin?.startCommit, execution.origin?.atStart], [tip, tip, { state: 'absent' }]);
  // One reduced credential for the clone and one for each `ls-remote` of the preservation gate (two checks), each revoked after its use.
  assert.equal(cloneTokens.length, 3);
  assert.deepEqual(
    guest.executions.filter(item => item.program === 'clone').map(item => item.environmentNames),
    [['FACTORY_GIT_TOKEN', 'GIT_TERMINAL_PROMPT']],
  );
  assert.equal(
    [...guest.files].some(([, content]) => cloneTokens.some(token => content.includes(token))),
    false,
    'no credential in a guest file',
  );
  // Before the boot ended for the waits on GitHub, the gate ran IN the guest (fixed program, as the Builder user,
  // credential only in its environment, never in its text). It refused the leftover file, the refusal went back to the Builder in the same
  // boot with the one fast-forward push allowed, and only the accepted gate let the MicroVM be terminated. The confirmed commit is on the Work.
  const gates = guest.executions.filter(item => item.program === 'preservation-gate');
  assert.deepEqual(
    gates.map(item => [item.user, item.environmentNames]),
    [
      ['builder', ['FACTORY_GIT_TOKEN', 'GIT_TERMINAL_PROMPT']],
      ['builder', ['FACTORY_GIT_TOKEN', 'GIT_TERMINAL_PROMPT']],
    ],
  );
  assert.equal(
    gates.some(item => cloneTokens.some(token => item.script.includes(token))),
    false,
  );
  assert.deepEqual(
    execution.preservationGate?.attempts.map(item => [item.outcome, item.code, item.commit ?? null, item.correction?.status ?? null]),
    [
      ['refused', 'WORKSPACE_UNTRACKED', null, 'completed'],
      ['accepted', null, head, null],
    ],
  );
  assert.deepEqual(
    [published.preservation?.commit, published.preservation?.occasion, published.preservation?.boot],
    [head, 'ci-wait', execution.dispatch.boot],
  );
  const preserving = workers.launched.find(item => item.phaseId === 'builder-preservation')!;
  assert.deepEqual(preserving.pushPolicy, { branch: published.branch, head, expected: null, remote: remoteUrl, wip: true });
  assert.match(preserving.prompt, /does not authorize committing secrets/);
  assert.equal(programs.lastIndexOf('preservation-gate') < programs.indexOf('collect-artifacts'), true, 'the gate precedes the stop');
  // The skill pack reached the guest of this boot.
  assert.equal(
    [...guest.files.keys()].some(path => path.startsWith(`/artifacts/${execution.request.skillPack!.name}/`) && path.endsWith('/manifest.json')),
    true,
  );
  // The same-boot publication: the Builder pushed exactly the verified commit and opened ONE draft PR, with the Execution's own write grant.
  assert.deepEqual(
    workers.effects.filter(effect => effect.kind === 'push' || effect.kind === 'pr').map(effect => effect.detail),
    [{ head, status: 201 }, 201],
  );
  assert.equal(execution.credential?.purpose, 'builder-publish');
  const publishing = workers.launched.find(item => item.phaseId === 'builder-publication')!;
  assert.deepEqual(publishing.pushPolicy, { branch: published.branch, head, remote: remoteUrl, expected: null, visualEvidenceWork: published.work_id });
  // The working Builder may publish work in progress at any time, with the one unforced push of HEAD.
  assert.deepEqual(workers.launched.find(item => item.phaseId === 'builder-initial')!.pushPolicy, {
    branch: published.branch,
    head: tip,
    expected: null,
    remote: remoteUrl,
    wip: true,
  });
  assert.deepEqual(
    [published.publication!.verified!.head, published.publication!.pullRequest?.headSha, published.publication!.pullRequest?.draft],
    [head, head, true],
  );
  assert.deepEqual(
    published.publication!.attempts!.map(item => item.executionId),
    [execution.executionId],
  );
  // No workspace on the host and no mounted bare cache; no checkpoint other than the Git remote.
  const entries = await readdir(world.root);
  assert.equal(entries.includes('environments') || entries.includes('cache'), false, entries.join(','));
  // The loss marker holder follows the Builder's grant: armed at each delivery, ended at each withdrawal.
  assert.deepEqual([...new Set(programs)].sort(), [
    'artifact-seed',
    'boot-ready',
    'clone',
    'collect-artifacts',
    'evidence',
    'loss-marker-arm',
    'loss-marker-disarm',
    'preservation-gate',
    'proposal-identity',
    'tool',
  ]);
  // The boot ended by a requested Stop with no holder left: its terminate hook has nothing to trigger, so a normal end leaves no marker ref.
  assert.equal(guest.lossMarker, null);
  assert.deepEqual([...new Set(guest.executions.filter(item => item.program.startsWith('loss-marker-')).map(item => item.user))], ['builder']);
  assert.equal(
    guest.executions.filter(item => item.program === 'loss-marker-arm').every(item => item.environmentNames.includes('FACTORY_GIT_TOKEN')),
    true,
  );
  assert.deepEqual([...new Set(fake.mutations.map(mutation => mutation.operation))].sort(), [
    'createImage',
    'putBuildArtifact',
    'runMicrovm',
    'terminateMicrovm',
  ]);
  // The evidence was collected over the channel BEFORE the stop, into the protected Records of the Work.
  const environment = execution.dispatch.environment!,
    boot = execution.dispatch.boot!;
  const record = JSON.parse(await readFile(join(world.root, 'lambda', 'works', environment, 'boots', boot, 'boot.json'), 'utf8')) as {
    phase: string;
    end: { reason: string };
    artifacts: { status: string; reference: { id: string; files: number } };
  };
  assert.deepEqual([record.phase, record.end.reason, record.artifacts.status, record.artifacts.reference.files], ['ended', 'end', 'preserved', 5]);
  const evidence = join(world.root, published.work_id, 'evidence', record.artifacts.reference.id, 'files');
  assert.deepEqual((await readdir(evidence)).sort(), ['review', 'spec']);
  assert.equal(await readFile(join(evidence, 'spec', 'v1', 'ticket.json'), 'utf8'), '{"body":"Add docs/FACTORY_SMOKE.md"}');

  // Remove: nothing is left running; the host runtime of the boot goes, the removal is recorded, branch and PR are untouched.
  // The Control is still running: the pass that published goes on reading the PR, its checks and the Ticket. Remove is judged once that
  // pass ended and the poller sleeps on the manual clock, or one of those reads lands in the window and is taken for a request of Remove.
  await time.sleeping();
  const before = await world.trace();
  const cleanup = { workId: published.work_id, workDisposition: 'delivered' as const, confirmed: true as const, evidencePreserved: true as const };
  assert.deepEqual(await ports.cleanup!.preserve({ workId: published.work_id, environment: environment as never }), { status: 'absent' });
  assert.deepEqual(await ports.cleanup!.remove({ environment: environment as never, cleanup }), {
    status: 'success',
    resources: [
      { resource: 'disk', status: 'absent' },
      { resource: 'workspace', status: 'absent' },
      { resource: 'artifacts', status: 'absent' },
      { resource: 'runtime', status: 'removed' },
    ],
  });
  const removal = JSON.parse(await readFile(join(world.root, 'lambda', 'works', environment, 'removal.json'), 'utf8')) as { workId: string; boots: string[] };
  assert.deepEqual([removal.workId, removal.boots], [published.work_id, [boot]]);
  assert.deepEqual((await world.trace()).length, before.length, 'Remove made no GitHub request');
  let refs: Record<string, string> = {};
  await world.update(state => {
    refs = { ...state.refs };
  });
  assert.deepEqual(refs, { [published.branch!]: head }, 'the Work branch stays where the Builder pushed it');
  // The Work's consumption is the service's own seconds of its boot, still shown after Remove, next to tokens and budgets.
  const microvm = bootMicrovms(fake)[0]!;
  const usage = (await control.inspect({ kind: 'usage' })) as UsageView;
  const consumed = usage.works[0]!.boots![0]!;
  assert.deepEqual(
    [consumed.adapter, consumed.unit, consumed.seconds, consumed.measured, consumed.unknown, consumed.lowerBound, consumed.measurement],
    ['lambda', 'microvm-seconds', (microvm.terminatedAt! - microvm.startedAt) / 1000, 1, 0, false, 'complete'],
  );
  assert.deepEqual(
    consumed.items.map(item => [item.boot, item.begin, item.end, item.size, item.startedAt, item.endedAt]),
    [[boot, 'start', 'end', '4096 MiB / 2 vCPU (baseline 1024 MiB)', new Date(microvm.startedAt).toISOString(), new Date(microvm.terminatedAt!).toISOString()]],
  );
  // Remove deleted the environment's `image.json`: the build of the key stays in the ledger, and no Work holds the key any more.
  const imageKey = (JSON.parse((await readFile(join(world.root, 'lambda', 'image-builds.jsonl'), 'utf8')).split('\n')[0]!) as { key: string }).key;
  const [builds] = usage.environmentBuilds ?? [];
  assert.ok(builds?.status === 'reported' && builds.adapter === 'lambda');
  assert.deepEqual(
    builds.keys.map(entry => [entry.key, entry.builds, entry.works, entry.last.outcome]),
    [[imageKey, 1, 0, 'created']],
  );
  assert.doesNotMatch(JSON.stringify(usage.works[0]!.boots) + JSON.stringify(usage.environmentBuilds), /usd|dollar|price|cost/i);
  stop.abort();
  assert.deepEqual(await running, { kind: 'clean' });
  assert.deepEqual(processes, [], 'the journey created no process: GitHub answered inside the test process');
});
