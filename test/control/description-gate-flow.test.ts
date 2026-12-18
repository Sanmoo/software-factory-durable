import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openControl } from './flow-storage.js';
import type { ConfiguredRepository, Control, ExecutionView, ListView, ShowView, UsageView, WorkView } from '../../src/control/types.js';
import { githubDoubles, manualClock, remoteIssue, scope, type Remote } from './doubles.js';
import { observedPull } from './readiness-seed.js';
import {
  correctBody,
  executionDoubles,
  instructedMarker,
  publishOwnWithBody,
  sessionRef,
  usageDouble,
  type Activation,
  type Script,
} from './publication-doubles.js';
import { untilHolds } from '../runner/budget.js';

// Flow level: real Control + Pi Durable + temporary SQLite with the real review rounds and end-of-Execution verification. Doubled: GitHub,
// clock, the Sandbox, the Workers (scripted Builder and reviewers) and credentials. The Description gate of the publication of the boot:
// a refusal goes back to the Builder that published, and three refusals in a row block the Work as any other refused description does.
const head = 'd'.repeat(40),
  repaired = 'e'.repeat(40),
  advanced = '9'.repeat(40);
/** What GitHub reports of the own PR #4 at `sha`: mergeability, base tip, rules and their results. */
function observe(remote: Remote, sha: string, extra: Parameters<typeof observedPull>[0] = {}) {
  const branch = Object.keys(remote.refs ?? {}).find(name => name.startsWith('factory/'))!;
  const observed = observedPull({ headSha: sha, recheckHead: sha, ...extra });
  observed.pullRequest = {
    ...observed.pullRequest,
    pullRequestId: 9004,
    nodeId: 'PR_node4',
    number: 4,
    url: 'https://github.com/acme/project/pull/4',
    headRef: branch,
  };
  observed.final = { baseTip: observed.baseTip, classic: observed.classic, rules: observed.rules, mergeSettings: observed.mergeSettings };
  (remote.pullRequests ??= {})[4] = observed;
}
/** A description that refers to a file of the repository as a relative link: the Factory refuses it as LOCAL_PATH_AS_LINK. */
const withLink = (marker: string, link: string) =>
  [marker, '## Summary', 'Adds the note. Closes #3', `See [the note](${link}).`, '## Validation', 'Gate t1 passed.', '## Risk', 'Low.'].join('\n');
const conformant = (marker: string) => withLink(marker, 'https://github.com/acme/project/blob/' + head + '/docs/a.md');

type ObserveUsage = NonNullable<ReturnType<typeof executionDoubles>['ports']['workers']['observeUsage']>;
async function harness(
  t: { after(fn: () => Promise<void>): void },
  scripts: Script[],
  initial: Partial<Remote> = {},
  configured: { costLimitUsd?: number; observeUsage?: ObserveUsage } = {},
) {
  const dir = await mkdtemp(join(tmpdir(), 'factory-description-gate-'));
  const remote: Remote = { pulls: {}, issues: [remoteIssue(3)], comments: { 3: [] }, refs: { main: 'b'.repeat(40) }, ...initial };
  const github = githubDoubles(remote);
  const execution = executionDoubles(remote, scripts);
  if (configured.observeUsage) execution.ports.workers.observeUsage = configured.observeUsage;
  const time = manualClock();
  const repository: ConfiguredRepository = {
    ...scope,
    correctionLimit: 1,
    ...(configured.costLimitUsd ? { costLimitUsd: configured.costLimitUsd } : {}),
  };
  const control: Control = await openControl({
    storagePath: join(dir, 'control.sqlite'),
    runtimeInventory: 'empty',
    execution: execution.ports,
    access: {
      tracker: github.tracker,
      repository: github.repository,
      repositories: [repository],
      sources: [{ tracker: 'github', repository: scope.repository, discover: true }],
      factoryApp: async () => ({ login: 'factory-app[bot]', id: 41898282 }),
    },
    polling: { intervalSeconds: 60, clock: time.clock },
  });
  const stop = new AbortController();
  const running = control.run(stop.signal);
  // `after` hooks run in the order they were added: the directory goes only once the controller writing in it has stopped.
  t.after(async () => {
    if (!stop.signal.aborted) {
      stop.abort();
      await running;
    }
    await rm(dir, { recursive: true, force: true });
  });
  const list = async () => (await control.inspect({ kind: 'list' })) as ListView;
  const work = async () => (await list()).works[0] as WorkView | undefined;
  const questions = async () => {
    const shown = await work();
    if (!shown) return [];
    return ((await control.inspect({ kind: 'show', work_id: shown.work_id })) as Extract<ShowView, { kind: 'work' }>).questions.filter(item => item.stop);
  };
  const settle = (label: string, predicate: (value: WorkView | undefined) => boolean | undefined) => {
    let last: WorkView | undefined;
    return untilHolds(
      () => `${label}: ${JSON.stringify(last && { state: last.publication?.state, reasons: last.publication?.reasons, history: last.history.slice(-8) })}`,
      async () => {
        last = await work();
        if (predicate(last)) return true;
        if (time.isSleeping()) time.advance();
        return false;
      },
      5,
    );
  };
  const cycles = async (n: number) => {
    for (let i = 0; i < n; i++) {
      time.advance();
      await time.sleeping();
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  };
  const activations = () => execution.calls.filter(call => call.kind === 'activate').map(call => call.detail as Activation);
  const executionsOf = (shown: WorkView): ExecutionView[] => [...shown.previousExecutions, ...(shown.execution ? [shown.execution] : [])];
  const usage = async () => {
    const shown = (await work())!;
    return ((await control.inspect({ kind: 'usage', work_id: shown.work_id })) as UsageView).works[0]!;
  };
  const show = async () => {
    const shown = (await work())!;
    return (await control.inspect({ kind: 'show', work_id: shown.work_id })) as Extract<ShowView, { kind: 'work' }>;
  };
  return { remote, work, questions, settle, cycles, activations, executionsOf, usage, show };
}
/** The phase of each Builder activation of the run, in order. */
const phasesOf = (activations: Activation[]) => activations.map(item => item.phaseId);
/** The session a correction continues (null: it opened a fresh one). */
const correctionOf = (activation: Activation | undefined) => activation?.continuation as { session: ReturnType<typeof sessionRef> } | null;
const attemptsOf = (execution: ExecutionView | null | undefined) => execution?.inBootPublication?.descriptionGate?.attempts ?? [];

test('a description with a local path is refused, the session that published corrects it, and the Work reaches its linked PR without a block or a Question', async t => {
  const h = await harness(t, [
    { kind: 'implement', head },
    { kind: 'publish', publish: publishOwnWithBody(marker => withLink(marker, 'docs/a.md')), end: 'success' },
    { kind: 'describe', edit: correctBody(conformant), end: 'success' },
  ]);
  await h.settle('published', value => value?.publication?.state === 'published');
  const work = (await h.work())!;
  const [implementation, publication, correction] = h.activations();
  // The refusal went back to the Builder that published, in the same boot, with the same tools and the same push policy.
  assert.deepEqual(phasesOf(h.activations()), ['builder-initial', 'builder-publication', 'builder-publication']);
  assert.deepEqual([correction!.executionId, correction!.handoff, correction!.editSourceMaxBytes], [publication!.executionId, null, undefined]);
  assert.deepEqual(correction!.pushPolicy, publication!.pushPolicy);
  assert.deepEqual(correctionOf(correction!)?.session, sessionRef(2, { skillPack: 'factory-skills-v6', copyOutput: true, handoff: false, ticket: false }));
  assert.equal(implementation!.phaseId, 'builder-initial');
  assert.match(correction!.prompt, /refusal 1 of 3/);
  assert.match(correction!.prompt, /LOCAL_PATH_AS_LINK/);
  assert.match(correction!.prompt, /gh api --method PATCH repos\/acme\/project\/pulls\/4 -F body=@\/artifacts\/publication\/pr-body\.md/);
  // The refusal and the correction are the Work's events; the description conforms and the own PR is linked without a block.
  assert.deepEqual([work.publication!.state, work.publication!.reasons, work.impediments], ['published', [], []]);
  assert.deepEqual(
    attemptsOf(work.execution).map(item => [item.reasons, item.pullRequest.number, item.correction?.status]),
    [[['LOCAL_PATH_AS_LINK'], 4, 'completed']],
  );
  assert.deepEqual(
    work.history.filter(item => item.event.startsWith('publication-description')).map(item => item.event),
    ['publication-description-refused', 'publication-description-corrected'],
  );
  // No Question and no comment about it on the Ticket; nothing of the Budget was spent by the correction.
  await h.cycles(2);
  assert.deepEqual(await h.questions(), []);
  assert.deepEqual(
    h.remote.comments![3]!.filter(item => /question|DESCRIPTION_NONCONFORMANT|refus/i.test(item.body)),
    [],
  );
  assert.deepEqual([work.budget!.corrections.consumed, work.budget!.recoveries.consumed, work.budget!.continuations?.consumed], [0, 0, 0]);
});

test('three refusals in a row block the publication with the description reasons and the Question of today', async t => {
  const h = await harness(t, [
    { kind: 'implement', head },
    { kind: 'publish', publish: publishOwnWithBody(marker => withLink(marker, 'docs/a.md')), end: 'success' },
    { kind: 'describe', edit: correctBody(marker => withLink(marker, './a.md')), end: 'success' },
    { kind: 'describe', edit: correctBody(marker => withLink(marker, '../a.md')), end: 'success' },
  ]);
  await h.settle('blocked', value => value?.publication?.state === 'blocked');
  const work = (await h.work())!;
  assert.deepEqual(
    [work.publication!.reasons, work.impediments.map(item => item.code)],
    [['DESCRIPTION_NONCONFORMANT:LOCAL_PATH_AS_LINK'], ['PUBLICATION_BLOCKED']],
  );
  assert.deepEqual(
    attemptsOf(work.execution).map(item => item.correction?.status),
    ['completed', 'completed', undefined],
  );
  assert.deepEqual(work.history.filter(item => item.event === 'publication-description-refused').length, 3);
  assert.equal(h.activations().length, 4, 'the two first refusals went back to the Builder; the third blocks and corrects nothing');
  // The Question of today is asked on the Ticket once the Work is idle.
  for (let i = 0; i < 5 && (await h.questions()).length === 0; i++) await h.cycles(1);
  const [question] = await h.questions();
  assert.equal(question!.stop!.code, 'PUBLICATION_BLOCKED');
  const posted = h.remote.comments![3]!.find(item => item.body.includes(`software-factory:question:${question!.questionId}`))!.body;
  assert.match(posted, /its publication could not be decided \(DESCRIPTION_NONCONFORMANT:LOCAL_PATH_AS_LINK\)/);
});

test('a Builder session that cannot be continued gets the correction in a fresh session, with the same instruction', async t => {
  const h = await harness(t, [
    { kind: 'implement', head },
    { kind: 'publish', publish: publishOwnWithBody(marker => withLink(marker, 'docs/a.md')), end: 'success' },
    { kind: 'describe', edit: () => {}, end: 'refused' },
    { kind: 'describe', edit: correctBody(conformant), end: 'success' },
  ]);
  await h.settle('published', value => value?.publication?.state === 'published');
  const [, , refused, fresh] = h.activations();
  assert.ok(correctionOf(refused!), 'the correction first continues the session that published');
  assert.equal(correctionOf(fresh!), null, 'the Host refused the continuation: a fresh session gets the instruction');
  assert.equal(fresh!.prompt, refused!.prompt, 'the same instruction, complete in itself');
  assert.deepEqual([fresh!.handoff, fresh!.editSourceMaxBytes], [null, undefined]);
  const work = (await h.work())!;
  assert.deepEqual([work.publication!.state, work.impediments], ['published', []]);
  assert.equal(attemptsOf(work.execution)[0]!.correction?.status, 'completed');
});

test('the count of refusals belongs to the publication: the publication of a Repair in its own boot counts from zero', async t => {
  // The first publication is refused once and corrected; the repair publishes again in its own boot and is refused twice, from its own first.
  const h = await harness(t, [
    { kind: 'implement', head },
    { kind: 'publish', publish: publishOwnWithBody(marker => withLink(marker, 'docs/a.md')), end: 'success' },
    { kind: 'describe', edit: correctBody(conformant), end: 'success' },
    { kind: 'implement', head: repaired },
    {
      kind: 'publish',
      publish: (remote, activation) => {
        publishOwnWithBody(marker => withLink(marker, 'docs/a.md'))(remote, activation);
        observe(remote, repaired, { mergeable: null, baseTip: advanced });
      },
      end: 'success',
    },
    { kind: 'describe', edit: correctBody(marker => withLink(marker, './a.md')), end: 'success' },
    { kind: 'describe', edit: correctBody(conformant), end: 'success' },
  ]);
  await h.settle('first publication', value => value?.publication?.state === 'published');
  // The base advances with a conflicting change: a correction opens, and its Repair publishes again in its own boot.
  h.remote.main = advanced;
  observe(h.remote, head, { mergeable: false, baseTip: advanced });
  await h.settle('the repair published', value => value?.corrections?.at(-1)?.outcome === 'published');
  const work = (await h.work())!;
  const repair = h.executionsOf(work).at(-1)!;
  assert.notEqual(repair.executionId, h.executionsOf(work)[0]!.executionId);
  assert.deepEqual(
    attemptsOf(repair).map(item => [item.reasons, item.correction?.status]),
    [
      [['LOCAL_PATH_AS_LINK'], 'completed'],
      [['LOCAL_PATH_AS_LINK'], 'completed'],
    ],
    'the publication of the Repair starts its own count: refused twice, it corrects and conforms',
  );
  assert.deepEqual(
    attemptsOf(h.executionsOf(work)[0]).map(item => item.reasons),
    [['LOCAL_PATH_AS_LINK']],
    'the first publication kept its own count',
  );
  const corrections = h.activations().filter(item => item.prompt.startsWith('Factory Description gate'));
  assert.deepEqual(
    corrections.map(item => /refusal (\d) of 3/.exec(item.prompt)![1]),
    ['1', '1', '2'],
    'the first publication counted from 1, and the repair counted from 1 again',
  );
  assert.deepEqual([work.publication!.state, work.impediments], ['published', []]);
});

/** Usage entries of one session as the SDK wrote them: an id and the catalog estimate of each. */
const entries = (costs: Record<string, number>) =>
  Object.entries(costs).map(([id, cost]) => ({
    id,
    provider: 'openai',
    model: 'gpt-6-luna',
    outcome: 'ok' as const,
    tokens: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, total: 15 },
    cost,
  }));

test('the session that published in the boot, as the correction of its description left it, is in the usage and the cost of the Work, each entry once', async t => {
  const working = sessionRef(1),
    published = sessionRef(2),
    corrected = sessionRef(3);
  // The working session, each Reviewer, and the publication session: the correction continued it, so its file carries the entry the
  // publication wrote (same session, same entry) next to the one the correction added.
  const sessions: Record<string, { sessionId: string; costs: Record<string, number> }> = {
    [working.ref]: { sessionId: working.sessionId, costs: { w1: 1.5 } },
    [published.ref]: { sessionId: published.sessionId, costs: { p1: 0.18 } },
    [corrected.ref]: { sessionId: published.sessionId, costs: { p1: 0.18, p2: 0.04 } },
    '/run/w-standards/s.jsonl': { sessionId: 'standards', costs: { s1: 0.1 } },
    '/run/w-spec/s.jsonl': { sessionId: 'spec', costs: { s1: 0.1 } },
  };
  const read: string[] = [];
  const observeUsage: ObserveUsage = async ({ session }) => {
    const key = 'ref' in session ? session.ref : 'file' in session ? session.file : JSON.stringify(session);
    read.push(key);
    const found = sessions[key];
    if (!found) return { state: 'unavailable', code: 'SESSION_NOT_DOUBLED' };
    return { state: 'read', sessionId: found.sessionId, entries: entries(found.costs), malformed: 0, integrity: 'verified' };
  };
  const h = await harness(
    t,
    [
      { kind: 'implement', head },
      { kind: 'publish', publish: publishOwnWithBody(marker => withLink(marker, 'docs/a.md')), end: 'success' },
      { kind: 'describe', edit: correctBody(conformant), end: 'success' },
    ],
    {},
    { costLimitUsd: 10, observeUsage },
  );
  await h.settle('published', value => value?.publication?.state === 'published');
  const work = (await h.work())!;
  const [execution] = h.executionsOf(work) as [ExecutionView];
  // The Execution recorded the publication session as the response of the Description gate that continued it left it.
  assert.equal(execution.inBootPublication?.session?.ref, corrected.ref);
  assert.equal(execution.inBootPublication?.session?.sha256, corrected.sha256);
  const usage = await h.usage();
  assert.deepEqual(
    usage.activities.map(item => [item.role, item.activation ?? null, item.invocationId === execution.invocationId, item.cost?.total ?? null]),
    [
      ['builder', 'working', true, 1.5],
      ['standards', null, false, 0.1],
      ['spec', null, false, 0.1],
      ['builder', 'bootPublication', false, 0.22],
    ],
  );
  const publication = usage.activities.at(-1)!;
  assert.deepEqual(
    [publication.invocationId, publication.measurement, publication.entries, publication.carriedEntries],
    [execution.inBootPublication!.invocationId, 'complete', 2, 0],
  );
  assert.ok(!read.includes(published.ref), 'the session the publication left before the correction is never read apart');
  assert.deepEqual(Object.keys(usage.byRole), ['builder', 'standards', 'spec']);
  assert.deepEqual([usage.byRole.builder.activities, usage.byRole.builder.cost?.total, usage.total.cost?.total], [2, 1.72, 1.92]);
  // The ceiling counts it: the spend `usage` and `show` give is the same, measured completely.
  assert.deepEqual([usage.budget.cost?.spentUsd, usage.budget.cost?.measurement, usage.budget.cost?.ceilingWithoutMeasurement], [1.92, 'complete', false]);
  assert.equal((await h.show()).work.limits.cost?.spentUsd, 1.92);
});

test('with the continuation refused by the Host, each fresh session that answers a refusal of the description is a `descriptionCorrection` activity in the usage and the cost of the Work', async t => {
  // Activations: 1 implements, 2 publishes, 3 continues the publication (refused by the Host), 4 corrects in a fresh session (still
  // refused), 5 continues the publication again (refused), 6 corrects in another fresh session.
  const working = sessionRef(1),
    published = sessionRef(2),
    first = sessionRef(4),
    second = sessionRef(6);
  const observeUsage = usageDouble({
    [working.ref]: { sessionId: working.sessionId, costs: { w1: 1.5 } },
    [published.ref]: { sessionId: published.sessionId, costs: { p1: 0.18 } },
    [first.ref]: { sessionId: first.sessionId, costs: { f1: 0.05 } },
    [second.ref]: { sessionId: second.sessionId, costs: { g1: 0.07 } },
    '/run/w-standards/s.jsonl': { sessionId: 'standards', costs: { s1: 0.1 } },
    '/run/w-spec/s.jsonl': { sessionId: 'spec', costs: { s1: 0.1 } },
  });
  const h = await harness(
    t,
    [
      { kind: 'implement', head },
      { kind: 'publish', publish: publishOwnWithBody(marker => withLink(marker, 'docs/a.md')), end: 'success' },
      { kind: 'describe', edit: () => {}, end: 'refused' },
      { kind: 'describe', edit: correctBody(marker => withLink(marker, './a.md')), end: 'success' },
      { kind: 'describe', edit: () => {}, end: 'refused' },
      { kind: 'describe', edit: correctBody(conformant), end: 'success' },
    ],
    {},
    { costLimitUsd: 10, observeUsage },
  );
  await h.settle('published', value => value?.publication?.state === 'published');
  const [, , , fresh1, continued2, fresh2] = h.activations();
  // The refusal after a refused continuation goes to a fresh session again, never to the fresh session of the first correction.
  assert.deepEqual([correctionOf(fresh1), correctionOf(continued2)?.session.ref, correctionOf(fresh2)], [null, published.ref, null]);
  const work = (await h.work())!;
  const [execution] = h.executionsOf(work) as [ExecutionView];
  assert.deepEqual(
    attemptsOf(execution).map(item => [item.correction?.status, item.correction?.fresh?.session?.ref]),
    [
      ['completed', first.ref],
      ['completed', second.ref],
    ],
  );
  // The publication session the end of the gate records is still the one that published: the fresh sessions are activities of their own.
  assert.equal(execution.inBootPublication?.session?.ref, published.ref);
  const usage = await h.usage();
  assert.deepEqual(
    usage.activities.map(item => [item.role, item.activation ?? null, item.cost?.total ?? null]),
    [
      ['builder', 'working', 1.5],
      ['standards', null, 0.1],
      ['spec', null, 0.1],
      ['builder', 'bootPublication', 0.18],
      ['builder', 'descriptionCorrection', 0.05],
      ['builder', 'descriptionCorrection', 0.07],
    ],
  );
  assert.deepEqual(
    usage.activities.slice(-2).map(item => item.invocationId),
    attemptsOf(execution).map(item => item.correction!.invocationId),
  );
  assert.deepEqual([usage.byRole.builder.activities, usage.total.cost?.total], [4, 2]);
  assert.deepEqual([usage.budget.cost?.spentUsd, usage.budget.cost?.measurement], [2, 'complete']);
  assert.equal((await h.show()).work.limits.cost?.spentUsd, 2);
});

/** The marker of the Work's own PR at `sha`: the first line of a body that describes that head. */
const markerAt = (marker: string, sha: string) => marker.replace(/head:[0-9a-f]{40}/, `head:${sha}`);
/**
 * The first publication links #4 with a conformant body; then the base advances with a conflicting change, and the Repair publishes
 * `repaired` in its own boot, pushing the branch and, with `describe`, writing the body the instruction asks for (else the body stays).
 */
function repairScripts(describe: boolean, end: 'success' | 'failure', after: Script[] = []): Script[] {
  return [
    { kind: 'implement', head },
    { kind: 'publish', publish: publishOwnWithBody(conformant), end: 'success' },
    { kind: 'implement', head: repaired },
    {
      kind: 'publish',
      publish: (remote, activation) => {
        const marker = instructedMarker(activation.prompt);
        const branch = Object.keys(remote.refs ?? {}).find(name => name.startsWith('factory/'))!;
        remote.refs![branch] = repaired;
        const pull = remote.pulls[3]!.find(item => item.headRef === branch)!;
        Object.assign(pull, { headSha: repaired, ...(describe ? { body: conformant(marker) } : {}) });
        observe(remote, repaired, { mergeable: null, baseTip: advanced });
      },
      end,
    },
    ...after,
  ];
}
/** The base advances with a conflicting change once the first publication is linked: the Repair follows. */
async function repairFollows(h: Awaited<ReturnType<typeof harness>>) {
  await h.settle('first publication', value => value?.publication?.state === 'published');
  h.remote.main = advanced;
  observe(h.remote, head, { mergeable: false, baseTip: advanced });
}

test("a Repair's publication that leaves the body of the earlier head is refused with MARKER_HEAD_MISMATCH, corrected by the Builder, and linked without a block", async t => {
  const h = await harness(t, repairScripts(false, 'success', [{ kind: 'describe', edit: correctBody(conformant), end: 'success' }]));
  await repairFollows(h);
  await h.settle('the repair published', value => value?.corrections?.at(-1)?.outcome === 'published');
  const work = (await h.work())!;
  const repair = h.executionsOf(work).at(-1)!;
  assert.deepEqual(
    attemptsOf(repair).map(item => [item.reasons, item.correction?.status]),
    [[['MARKER_HEAD_MISMATCH'], 'completed']],
  );
  const correction = h.activations().at(-1)!;
  const marker = `<!-- software-factory:work:${work.work_id} head:${repaired} -->`;
  assert.match(correction.prompt, /\(refusal 1 of 3; [^)]*\): MARKER_HEAD_MISMATCH\.\n/);
  assert.ok(correction.prompt.includes(`\n\`\`\`\n${marker}\n\`\`\`\n`), 'the correction names the marker of the repaired head');
  assert.match(correction.prompt, /gh api --method PATCH repos\/acme\/project\/pulls\/4 -F body=@\/artifacts\/publication\/pr-body\.md/);
  assert.equal(h.remote.pulls[3]![0]!.body!.split('\n')[0], marker);
  assert.deepEqual(
    [work.publication!.state, work.publication!.reasons, work.publication!.description, work.impediments],
    ['published', [], { conformant: true, reasons: [] }, []],
  );
  assert.deepEqual(await h.questions(), []);
  assert.deepEqual([work.budget!.corrections.consumed, work.budget!.recoveries.consumed], [1, 0], 'only the Repair itself was charged');
});

test("a Repair's publication that writes the body for its head is linked without a refusal", async t => {
  const h = await harness(t, repairScripts(true, 'success'));
  await repairFollows(h);
  await h.settle('the repair published', value => value?.corrections?.at(-1)?.outcome === 'published');
  const work = (await h.work())!;
  assert.deepEqual(attemptsOf(h.executionsOf(work).at(-1)), []);
  assert.equal(h.activations().filter(item => item.prompt.startsWith('Factory Description gate')).length, 0);
  assert.deepEqual([work.publication!.state, work.publication!.linkedHeads, work.impediments], ['published', [head, repaired], []]);
});

test('a publication session that fails after its push with the body of the earlier head blocks the publication, and the Question shows the exact marker', async t => {
  const h = await harness(t, repairScripts(false, 'failure'));
  await repairFollows(h);
  await h.settle('blocked', value => value?.publication?.state === 'blocked');
  const work = (await h.work())!;
  const marker = markerAt(h.remote.pulls[3]![0]!.body!.split('\n')[0]!, repaired);
  assert.deepEqual(work.publication!.reasons, ['DESCRIPTION_NONCONFORMANT:MARKER_HEAD_MISMATCH']);
  assert.deepEqual(attemptsOf(h.executionsOf(work).at(-1)), [], 'the gate does not run after a session without success');
  assert.equal(h.activations().filter(item => item.prompt.startsWith('Factory Description gate')).length, 0);
  assert.ok(work.publication!.nextStep!.includes(`its first line must be exactly \`${marker}\``), work.publication!.nextStep!);
  await untilHolds('the Question of the block', async () => {
    if ((await h.questions()).length) return true;
    await h.cycles(1);
    return false;
  });
  const [question] = await h.questions();
  assert.equal(question!.stop!.code, 'PUBLICATION_BLOCKED');
  const posted = h.remote.comments![3]!.find(item => item.body.includes(`software-factory:question:${question!.questionId}`))!.body;
  assert.match(posted, /its publication could not be decided \(DESCRIPTION_NONCONFORMANT:MARKER_HEAD_MISMATCH\)/);
  assert.ok(posted.includes(`its first line must be exactly \`${marker}\`. Correct the body on GitHub, then answer \`continue\`.`), posted);
});

test('an own PR linked with the marker that names no head stays linked at the same head', async t => {
  const h = await harness(t, [
    { kind: 'implement', head },
    { kind: 'publish', publish: publishOwnWithBody(conformant), end: 'success' },
  ]);
  await h.settle('published', value => value?.publication?.state === 'published');
  // The body of a PR linked before the marker named its head.
  const pull = h.remote.pulls[3]![0]!;
  pull.body = pull.body!.replace(/ head:[0-9a-f]{40}/, '');
  await h.cycles(3);
  const work = (await h.work())!;
  assert.deepEqual([work.publication!.state, work.publication!.linkedHeads, work.impediments], ['published', [head], []]);
  assert.deepEqual(await h.questions(), []);
});
