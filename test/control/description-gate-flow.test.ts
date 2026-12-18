import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openControl } from './flow-storage.js';
import type { ConfiguredRepository, Control, ExecutionView, ListView, ShowView, WorkView } from '../../src/control/types.js';
import { githubDoubles, manualClock, remoteIssue, scope, type Remote } from './doubles.js';
import { observedPull } from './readiness-seed.js';
import { correctBody, executionDoubles, publishOwnWithBody, sessionRef, type Activation, type Script } from './publication-doubles.js';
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
const withLink = (workId: string, link: string) =>
  [
    `<!-- software-factory:work:${workId} -->`,
    '## Summary',
    'Adds the note. Closes #3',
    `See [the note](${link}).`,
    '## Validation',
    'Gate t1 passed.',
    '## Risk',
    'Low.',
  ].join('\n');
const conformant = (workId: string) => withLink(workId, 'https://github.com/acme/project/blob/' + head + '/docs/a.md');

async function harness(t: { after(fn: () => Promise<void>): void }, scripts: Script[], initial: Partial<Remote> = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'factory-description-gate-'));
  const remote: Remote = { pulls: {}, issues: [remoteIssue(3)], comments: { 3: [] }, refs: { main: 'b'.repeat(40) }, ...initial };
  const github = githubDoubles(remote);
  const execution = executionDoubles(remote, scripts);
  const time = manualClock();
  const repository: ConfiguredRepository = { ...scope, correctionLimit: 1 };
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
  return { remote, work, questions, settle, cycles, activations, executionsOf };
}
/** The phase of each Builder activation of the run, in order. */
const phasesOf = (activations: Activation[]) => activations.map(item => item.phaseId);
/** The session a correction continues (null: it opened a fresh one). */
const correctionOf = (activation: Activation | undefined) => activation?.continuation as { session: ReturnType<typeof sessionRef> } | null;
const attemptsOf = (execution: ExecutionView | null | undefined) => execution?.inBootPublication?.descriptionGate?.attempts ?? [];

test('a description with a local path is refused, the session that published corrects it, and the Work reaches its linked PR without a block or a Question', async t => {
  const h = await harness(t, [
    { kind: 'implement', head },
    { kind: 'publish', publish: publishOwnWithBody(workId => withLink(workId, 'docs/a.md')), end: 'success' },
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
    { kind: 'publish', publish: publishOwnWithBody(workId => withLink(workId, 'docs/a.md')), end: 'success' },
    { kind: 'describe', edit: correctBody(workId => withLink(workId, './a.md')), end: 'success' },
    { kind: 'describe', edit: correctBody(workId => withLink(workId, '../a.md')), end: 'success' },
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
    { kind: 'publish', publish: publishOwnWithBody(workId => withLink(workId, 'docs/a.md')), end: 'success' },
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
    { kind: 'publish', publish: publishOwnWithBody(workId => withLink(workId, 'docs/a.md')), end: 'success' },
    { kind: 'describe', edit: correctBody(conformant), end: 'success' },
    { kind: 'implement', head: repaired },
    {
      kind: 'publish',
      publish: (remote, activation) => {
        publishOwnWithBody(workId => withLink(workId, 'docs/a.md'))(remote, activation);
        observe(remote, repaired, { mergeable: null, baseTip: advanced });
      },
      end: 'success',
    },
    { kind: 'describe', edit: correctBody(workId => withLink(workId, './a.md')), end: 'success' },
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
