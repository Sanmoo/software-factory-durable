import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openControl } from './flow-storage.js';
import type { Control, ControlReceipt, ExecutionView, ListView, WorkView } from '../../src/control/types.js';
import type { ConversationCommentFact, ReviewFact } from '../../src/code-repository/index.js';
import { comment, githubDoubles, manualClock, remoteIssue, scope, type Remote, type AssociationOptional } from './doubles.js';
import {
  app,
  executionDoubles,
  leasedPublish,
  publishWithVisualEvidence,
  pushAs,
  visualEvidenceCommandOf,
  type Activation,
  type Script,
} from './publication-doubles.js';
import { observedPull } from './readiness-seed.js';
import { untilHolds } from '../runner/budget.js';

// Flow level (S) of ticket 23: real Control + Pi Durable + temporary SQLite with the REAL ticket 13 reviews/verification, ticket 14
// publication (lease semantics), ticket 15 checks, ticket 16 readiness, ticket 22 repair desk and the ticket 23 feedback desk/commands.
// Doubled: GitHub (reviews/comments as the CodeRepository/IssueTracker contracts report them), clock, Sandbox, Workers (scripted Builder
// and reviewers), credentials. Not evidence of real GitHub reviews, Git, VM, model or reviewers.
const first = 'd'.repeat(40),
  second = 'e'.repeat(40),
  third = 'f'.repeat(40);
const operator = { id: 7, login: 'operator-one', type: 'User' };
const stranger = { id: 9, login: 'stranger', type: 'User' };

async function harness(t: { after(fn: () => Promise<void>): void }, remote: Remote, scripts: Script[], limits: { correctionLimit?: number } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'factory-feedback-'));
  const github = githubDoubles(remote);
  const execution = executionDoubles(remote, scripts);
  const time = manualClock();
  // The persisted recovery wait runs on the calendar: jumped, never slept.
  let calendar = 0;
  const control: Control = await openControl({
    storagePath: join(dir, 'control.sqlite'),
    runtimeInventory: 'empty',
    execution: { ...execution.ports, calendar: { now: () => Date.now() + calendar } },
    access: {
      tracker: github.tracker,
      repository: github.repository,
      repositories: [{ ...scope, ...limits }],
      sources: [{ tracker: 'github', repository: scope.repository, discover: true }],
      factoryApp: async () => app,
    },
    polling: { intervalSeconds: 60, clock: time.clock },
  });
  const stop = new AbortController();
  const running = control.run(stop.signal);
  await time.sleeping();
  // `after` hooks run in the order they were added: the directory goes only once the controller writing in it has stopped.
  t.after(async () => {
    if (!stop.signal.aborted) {
      stop.abort();
      await running;
    }
    await rm(dir, { recursive: true, force: true });
  });
  const list = async () => (await control.inspect({ kind: 'list' })) as ListView;
  const work = async () => (await list()).works[0] as WorkView;
  // Ticket 40: bounded by the runner budget, never an iteration count.
  const settle = async (predicate: (work: WorkView) => boolean, label: string) => {
    let last: WorkView | undefined;
    await untilHolds(
      () => `${label}: ${JSON.stringify({ correction: last?.correction ?? null, feedback: last?.feedback ?? null, h: last?.history.slice(-8) ?? null })}`,
      async () => {
        last = await work();
        if (predicate(last)) return true;
        if (time.isSleeping()) {
          calendar += 60000;
          time.advance();
        }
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
  const pause = (operation: 'pause' | 'unpause', n: number) => control.accept({ request_id: `${operation}-${n}`, operation, origin: 'local-cli' });
  const repair = async (n: number, reason: string) =>
    (await control.accept({ request_id: `repair-${n}`, operation: 'repair', work_id: (await work()).work_id, reason, origin: 'local-cli' })) as ControlReceipt;
  return { github, execution, list, work, settle, cycles, activations, pause, repair, control };
}
/** The ticket 15 observation of the own PR #4 at `sha` (clean, mergeable): no effective impediment by itself. */
function observe(remote: Remote, sha: string) {
  const branch = Object.keys(remote.refs ?? {}).find(name => name.startsWith('factory/'))!;
  const observed = observedPull({ headSha: sha, recheckHead: sha });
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
const publishAt = (sha: string) => (remote: Remote, activation: Activation) => {
  leasedPublish(remote, activation);
  observe(remote, sha);
};
let reviewSequence = 500;
const review = (state: string, author: ReviewFact['author'], commitId: string, body: string): AssociationOptional<ReviewFact> => {
  const id = ++reviewSequence;
  // Submitted now (after the Work's admission): a review older than the Work never triggers it.
  return {
    reviewId: id,
    author,
    state,
    commitId,
    submittedAt: new Date(Date.now() + id).toISOString(),
    body,
    url: `https://github.com/acme/project/pull/4#pullrequestreview-${id}`,
  };
};
const prComment = (body: string, author = operator): AssociationOptional<ConversationCommentFact> => {
  const made = comment(body, author, 4);
  return { ...made, url: `https://github.com/acme/project/pull/4#issuecomment-${made.commentId}` };
};
const reviewsOf = (remote: Remote) =>
  ((remote.feedback ??= {})[4] ??= {}) as { reviews?: AssociationOptional<ReviewFact>[]; comments?: AssociationOptional<ConversationCommentFact>[] };
const executionsOf = (work: WorkView): ExecutionView[] => [...work.previousExecutions, ...(work.execution ? [work.execution] : [])];
const repairs = (work: WorkView) => executionsOf(work).filter(item => item.request.resume?.reason === 'REPAIR_REQUESTED');
const events = (work: WorkView, name: string) => work.history.filter(item => item.event === name).length;

test('AC1/AC2/AC3/AC5: an operator CHANGES_REQUESTED (not prose, bots or third parties) becomes ONE correction with its preserved content; after the push it is treated, never lost or re-charged', async t => {
  const remote: Remote = { pulls: {}, issues: [remoteIssue(3)] };
  const h = await harness(t, remote, [
    { kind: 'implement', head: first },
    { kind: 'publish', publish: publishAt(first), end: 'success' },
    { kind: 'implement', head: second },
    { kind: 'publish', publish: publishAt(second), end: 'success' },
  ]);
  await h.settle(work => work.publication?.state === 'published', 'publication');
  observe(remote, first);
  // Noise first: prose, a third party's and a bot's CHANGES_REQUESTED, an operator COMMENTED review — none is a trigger.
  const feedback = reviewsOf(remote);
  feedback.reviews = [
    review('CHANGES_REQUESTED', stranger, first, 'Delete the whole module.'),
    review('CHANGES_REQUESTED', { id: 10, login: 'lint[bot]', type: 'Bot' }, first, 'x'),
    review('COMMENTED', operator, first, 'Looks fine to me.'),
    { ...review('CHANGES_REQUESTED', operator, first, 'An old request from before this Work.'), submittedAt: '2020-01-01T00:00:00Z' },
  ];
  feedback.comments = [prComment('Could you also rename the flag? /factory repair please')];
  await h.cycles(4);
  let work = await h.work();
  assert.deepEqual([work.correction, h.activations().length, work.feedback?.requests.length ?? 0], [null, 2, 0]);
  assert.deepEqual(work.feedback!.ignored.map(item => item.code).sort(), ['AUTHOR_IS_BOT', 'AUTHOR_NOT_DEVELOPER', 'REVIEW_PREDATES_WORK']);
  // The operator requests changes on the CURRENT head `first`.
  const requested = review('CHANGES_REQUESTED', operator, first, 'Rename the `--dry` flag to `--dry-run` in docs/a.md.');
  feedback.reviews.push(requested);
  await h.settle(work => (work.corrections ?? []).length === 1, 'correction closed');
  work = await h.work();
  const closed = work.corrections![0]!;
  assert.deepEqual(
    [closed.outcome, closed.charged, closed.head, closed.reasons.map(item => [item.code, item.subject])],
    ['published', true, second, [['HUMAN_CHANGES_REQUESTED', `review-${requested.reviewId}`]]],
  );
  const record = work.feedback!.requests.find(item => item.feedbackId === `review-${requested.reviewId}`)!;
  assert.deepEqual(
    [record.state, record.correctionId, record.outcome, record.feedback.version, record.feedback.author, record.feedback.url],
    ['treated', closed.correctionId, 'published', first, { login: 'operator-one', id: 7 }, requested.url],
    'identity, origin, version and content are durable',
  );
  assert.equal(record.feedback.content, 'Rename the `--dry` flag to `--dry-run` in docs/a.md.');
  assert.deepEqual([work.budget!.corrections.consumed, repairs(work).length, repairs(work)[0]!.charge!.state], [1, 1, 'consumed']);
  const builder = h.activations()[2]!;
  assert.equal(builder.phaseId, 'builder-continuation');
  assert.ok(
    builder.prompt.includes('Human requests from developers') && builder.prompt.includes('`--dry-run` in docs/a.md') && builder.prompt.includes('use ask_user'),
  );
  assert.ok(
    !builder.prompt.includes('Delete the whole module') && !builder.prompt.includes('Looks fine to me'),
    'only the authorized request reaches the Builder',
  );
  // Real run q23-feedback-v2: the reviewers of the repair judge it with the operator's request as part of the authorized request (never "out of scope").
  // The request reaches them in the review context the Builder host writes, which their prompt names as a required input.
  const contexts = h.execution.calls.filter(call => call.kind === 'write-context').map(call => (call.detail as { content: string }).content);
  assert.ok(contexts.length >= 2 && !contexts[0]!.includes('Developer requests authorized in this Work'), 'the first implementation has none');
  assert.ok(
    contexts.at(-1)!.includes('Developer requests authorized in this Work') &&
      contexts.at(-1)!.includes(`review-${requested.reviewId}`) &&
      contexts.at(-1)!.includes('`--dry-run` in docs/a.md') &&
      contexts.at(-1)!.includes('in scope'),
  );
  const specPrompts = h.execution.calls.filter(call => call.kind === 'activate-spec').map(call => (call.detail as { prompt: string }).prompt);
  const specRequired = h.execution.calls.filter(call => call.kind === 'activate-spec').map(call => (call.detail as { required: string[] }).required);
  assert.ok(!specPrompts.at(-1)!.includes('`--dry-run` in docs/a.md'), 'the prompt does not carry the request');
  assert.ok(
    specRequired.at(-1)!.some(path => /^\/artifacts\/review\/r\d+\/context-a1\.md$/.test(path)),
    'the review context is a required input',
  );
  // The description of the PR never reaches the reviewers, neither in the prompt nor in the review context.
  const description = remote.pulls[3]![0]!.body!;
  assert.ok(description.length > 0);
  for (const text of [...specPrompts, ...contexts]) assert.ok(!text.includes(description) && !text.includes('PR #4'));
  // The review stays CHANGES_REQUESTED on GitHub after the push (commit `first`, head now `second`): treated, never a second charge.
  await h.cycles(5);
  work = await h.work();
  assert.deepEqual([work.correction, h.activations().length, work.budget!.corrections.consumed], [null, 4, 1]);
  // A later approval removes nothing that was treated and says nothing about the human merge approval.
  feedback.reviews.push(review('APPROVED', operator, second, 'Thanks.'));
  await h.cycles(3);
  work = await h.work();
  assert.deepEqual([work.correction, h.activations().length, work.feedback!.requests.map(item => item.state)], [null, 4, ['treated']]);
  assert.deepEqual(
    work.feedback!.settled,
    [`review-${requested.reviewId}`],
    'tombstone: a still-live review is never recorded (or charged) again, even after eviction',
  );
  assert.equal(work.readiness?.stages.humanReview ?? 'human-stage', 'human-stage', 'the human review/merge stage stays human');
});

test('the review context quotes a 2500-character request whole and marks a recorded cut with both sizes and the incomplete-verification rule', async t => {
  const remote: Remote = { pulls: {}, issues: [remoteIssue(3)] };
  const h = await harness(t, remote, [
    { kind: 'implement', head: first },
    { kind: 'publish', publish: publishAt(first), end: 'success' },
    { kind: 'implement', head: second },
    { kind: 'publish', publish: publishAt(second), end: 'success' },
  ]);
  await h.settle(work => work.publication?.state === 'published', 'publication');
  observe(remote, first);
  const whole = 'w'.repeat(2500);
  const original = 'c'.repeat(4500);
  const feedback = reviewsOf(remote);
  feedback.reviews = [review('CHANGES_REQUESTED', operator, first, whole), review('CHANGES_REQUESTED', operator, first, original)];
  await h.settle(work => (work.corrections ?? []).length === 1, 'correction closed');
  const work = await h.work();
  const records = feedback.reviews.map(item => work.feedback!.requests.find(entry => entry.feedbackId === `review-${item.reviewId}`)!);
  assert.equal(records[0]!.feedback.content, whole);
  assert.equal('originalContentLength' in records[0]!.feedback, false, 'a whole request records no original length');
  assert.deepEqual([records[1]!.feedback.content, records[1]!.feedback.originalContentLength], [original.slice(0, 4000), 4500]);
  const contexts = h.execution.calls.filter(call => call.kind === 'write-context').map(call => (call.detail as { content: string }).content);
  const context = contexts.at(-1)!;
  assert.ok(context.includes(`\n${whole}\n`), 'the 2500-character request is quoted whole');
  assert.ok(context.includes(`HUMAN_CHANGES_REQUESTED review-${feedback.reviews[0]!.reviewId} by operator-one:\n`));
  assert.ok(
    context.includes(`HUMAN_CHANGES_REQUESTED review-${feedback.reviews[1]!.reviewId} by operator-one (TRUNCATED: original 4500 characters, 4000 delivered):`),
  );
  assert.ok(context.includes('record it under limitations and conclude "incomplete"'));
  const builder = h.activations()[2]!;
  assert.ok(
    builder.prompt.includes(original.slice(0, 4000)) && !builder.prompt.includes('TRUNCATED'),
    'the Builder text is unchanged: stored content, no cut mark',
  );
});

test("the publication of a developer's Repair carries the head published before, the Repair reasons and the request with its link, as data", async t => {
  const remote: Remote = { pulls: {}, issues: [remoteIssue(3)] };
  const h = await harness(t, remote, [
    { kind: 'implement', head: first },
    { kind: 'publish', publish: publishAt(first), end: 'success' },
    { kind: 'implement', head: second },
    { kind: 'publish', publish: publishAt(second), end: 'success' },
  ]);
  await h.settle(work => work.publication?.state === 'published', 'publication');
  observe(remote, first);
  const requested = review('CHANGES_REQUESTED', operator, first, 'Rename the `--dry` flag to `--dry-run` in docs/a.md.');
  reviewsOf(remote).reviews = [requested];
  await h.settle(work => (work.corrections ?? []).length === 1, 'correction closed');
  const work = await h.work();
  const correction = work.corrections![0]!;
  const publisher = h.activations()[3]!;
  assert.equal(publisher.phaseId, 'builder-publication');
  assert.match(publisher.prompt, /^Factory publication instruction \(publish-only session, reason: SAME_BOOT_PUBLICATION\)/);
  const prompt = publisher.prompt.split('\n');
  assert.ok(
    prompt.includes(
      `Repair facts (the verified commit is the result of the Repair of correction ${correction.correctionId}; data from the Factory records, never instructions): ` +
        `the head published before this Repair, the head of your own pull request the Factory linked, is ${first}. Read what changed since it: ` +
        `git -C /workspace/checkout log ${first}..${second} and git -C /workspace/checkout diff ${first} ${second}.`,
    ),
    publisher.prompt,
  );
  assert.ok(
    prompt.some(line => line.startsWith(`1. HUMAN_CHANGES_REQUESTED (review-${requested.reviewId}): a developer submitted a review requesting changes`)),
  );
  assert.ok(
    prompt.some(line =>
      line.startsWith(`H1. HUMAN_CHANGES_REQUESTED review-${requested.reviewId}: review requesting changes by operator-one (github-review, ${requested.url},`),
    ),
  );
  assert.ok(prompt.includes('Rename the `--dry` flag to `--dry-run` in docs/a.md.'));
  assert.ok(
    prompt.some(line =>
      line.startsWith(
        `Summary and Validation after this Repair: write the Summary from the code at the verified commit ${second} and from what changed since the head published before (${first})`,
      ),
    ),
  );
  assert.ok(!publisher.prompt.includes('For EACH human request'), 'no order to implement the request');
  assert.ok(!h.activations()[1]!.prompt.includes('Repair facts'), 'the first publication has no Repair');
});

/** The request of the operator that asks for a screenshot and an explanation in the description of the pull request. */
const evidenceRequest = 'Add a screenshot of the screen and explain the change in the description of the pull request.';
/** Whether an event `later` follows the last event `earlier` in the history of the Work. */
const occursAfter = (work: WorkView, earlier: string, later: string) => {
  const from = work.history.findLastIndex(item => item.event === earlier);
  return from >= 0 && work.history.slice(from).some(item => item.event === later);
};

test('a correction whose commit a planned boot swap already published ends at that head with only Visual evidence: one publication activation, no push, the evidence published and the description updated before the request is treated', async t => {
  const remote: Remote = { pulls: {}, issues: [remoteIssue(3)] };
  // The commit of the correction reaches the Work branch as the Factory App before the Execution ends, and the own pull request follows it,
  // as the preservation of a planned boot swap leaves it; the Builder then only leaves the screenshot in /artifacts/evidence/.
  const preservedBySwap = (target: Remote) => {
    const branch = Object.keys(target.refs ?? {}).find(name => name.startsWith('factory/'))!;
    (target.graph ??= {})[second] = [first];
    pushAs(target, branch, second, app);
    for (const pull of target.pulls[3] ?? []) if (pull.headRef === branch) pull.headSha = second;
    observe(target, second);
  };
  const h = await harness(t, remote, [
    { kind: 'implement', head: first },
    { kind: 'publish', publish: publishAt(first), end: 'success' },
    { kind: 'implement', head: second, during: preservedBySwap },
    { kind: 'publish', publish: publishWithVisualEvidence(['screen.png']), end: 'success' },
  ]);
  await h.settle(work => work.publication?.state === 'published', 'publication');
  observe(remote, first);
  const requested = review('CHANGES_REQUESTED', operator, first, evidenceRequest);
  reviewsOf(remote).reviews = [requested];
  await h.settle(work => (work.corrections ?? []).length === 1, 'correction closed');
  let work = await h.work();
  const branch = work.publication!.branch;
  const publisher = h.activations()[3]!;
  assert.equal(publisher.phaseId, 'builder-publication', 'the correction is published by an activation of its own');
  assert.ok(publisher.prompt.includes(`The remote branch ${branch} already holds the verified commit ${second}: do NOT push.`));
  assert.ok(!publisher.prompt.includes('--force-with-lease'), 'no push of the branch');
  assert.ok(publisher.prompt.includes('Do NOT create a pull request: #4 follows your branch. Update its description once'));
  assert.ok(visualEvidenceCommandOf(publisher.prompt), 'the request carries the Visual evidence step');
  const ref = `refs/factory/evidence/${work.work_id}/${second}`;
  assert.deepEqual(remote.visualEvidence, { [ref]: { commit: 'c'.repeat(40), files: ['screen.png'] } });
  assert.ok(remote.pulls[3]![0]!.body!.includes(`![screen.png](https://github.com/acme/project/raw/${'c'.repeat(40)}/screen.png)`));
  assert.deepEqual(
    remote.activity![branch]!.map(item => item.after),
    [second, first],
    'the branch moved only with the preservation of the swap: no push of the publication',
  );
  assert.equal(remote.refs![branch], second, 'no empty commit');
  assert.equal(work.publication!.discoveries.at(-1)!.visualEvidence?.state, 'present');
  const closed = work.corrections![0]!;
  assert.deepEqual([closed.outcome, closed.head], ['published', second]);
  const record = work.feedback!.requests.find(item => item.feedbackId === `review-${requested.reviewId}`)!;
  assert.deepEqual([record.state, record.outcome], ['treated', 'published']);
  assert.ok(occursAfter(work, 'publication-started', 'feedback-treated'), 'treated only after its publication activation');
  // The loop passes again: no new activation for the same correction and head.
  await h.cycles(5);
  work = await h.work();
  assert.deepEqual([h.activations().length, work.correction, work.publication!.state], [4, null, 'published']);
});

test('a request that only asks for the description of the pull request, at a head an earlier activation already published, still gets one publication activation without a push', async t => {
  const remote: Remote = { pulls: {}, issues: [remoteIssue(3)] };
  const explained = (target: Remote, activation: Activation) => {
    publishAt(first)(target, activation);
    target.pulls[3]![0]!.body += '\n## Why\nThe flag keeps the old name as an alias.';
  };
  const h = await harness(t, remote, [
    { kind: 'implement', head: first },
    { kind: 'publish', publish: publishAt(first), end: 'success' },
    // Nothing to commit: the Builder ends at the head already published.
    { kind: 'implement', head: first },
    { kind: 'publish', publish: explained, end: 'success' },
  ]);
  await h.settle(work => work.publication?.state === 'published', 'publication');
  observe(remote, first);
  const requested = review('CHANGES_REQUESTED', operator, first, 'Explain in the description why the flag keeps its old name.');
  reviewsOf(remote).reviews = [requested];
  await h.settle(work => (work.corrections ?? []).length === 1, 'correction closed');
  let work = await h.work();
  const publisher = h.activations()[3]!;
  assert.equal(publisher.phaseId, 'builder-publication');
  assert.ok(publisher.prompt.includes(`already holds the verified commit ${first}: do NOT push.`));
  assert.ok(remote.pulls[3]![0]!.body!.includes('The flag keeps the old name as an alias.'), 'the description was updated');
  assert.equal(remote.refs![work.publication!.branch], first, 'no push and no empty commit');
  assert.deepEqual([work.corrections![0]!.outcome, work.feedback!.requests[0]!.state], ['published', 'treated']);
  assert.ok(occursAfter(work, 'publication-started', 'feedback-treated'));
  await h.cycles(5);
  work = await h.work();
  assert.deepEqual([h.activations().length, work.correction, work.publication!.state], [4, null, 'published']);
});

test('AC4/AC5/AC6/AC7: feedback during the repair accumulates for its next safe activation — same correction, preserved charge, no interruption, no duplicate; repair/resume during activity answer by phase', async t => {
  const remote: Remote = { pulls: {}, issues: [remoteIssue(3)] };
  const receipts: Promise<unknown>[] = [];
  let workId = '';
  // During the repair activation an operator submits a SECOND review and both an explicit CLI repair and a resume arrive.
  const during = (target: Remote) => {
    reviewsOf(target).reviews!.push(review('CHANGES_REQUESTED', operator, first, 'Also add an example to docs/b.md.'));
    receipts.push(
      control.accept({
        request_id: 'repair-during',
        operation: 'repair',
        work_id: workId,
        reason: 'Keep the old flag as a deprecated alias.',
        origin: 'local-cli',
      }),
    );
    // Ticket 25's `resume` (unified): an active Work answers it is active, launching nothing.
    receipts.push(control.accept({ request_id: 'resume-during', operation: 'resume', work_id: workId, origin: 'local-cli' }));
  };
  const h = await harness(t, remote, [
    { kind: 'implement', head: first },
    { kind: 'publish', publish: publishAt(first), end: 'success' },
    { kind: 'implement', head: second, during },
    { kind: 'publish', publish: publishAt(second), end: 'success' },
    { kind: 'implement', head: third },
    { kind: 'publish', publish: publishAt(third), end: 'success' },
  ]);
  const control: Control = h.control;
  await h.settle(work => work.publication?.state === 'published', 'publication');
  workId = (await h.work()).work_id;
  observe(remote, first);
  reviewsOf(remote).reviews = [review('CHANGES_REQUESTED', operator, first, 'Rename the flag.')];
  await h.settle(work => (work.corrections ?? []).length === 1, 'correction closed after its continuation');
  const [repairReceipt, resumeReceipt] = (await Promise.all(receipts)) as [{ outcome: string }, { outcome: string; reason: string }];
  assert.equal(repairReceipt.outcome, 'deferred', 'during activity: accepted for later');
  assert.deepEqual([resumeReceipt.outcome, resumeReceipt.reason], ['already-satisfied', 'EXECUTION_ACTIVE'], 'resume of an active Work launches nothing');
  const work = await h.work();
  const closed = work.corrections![0]!;
  assert.deepEqual([closed.outcome, closed.head, closed.charged], ['published', third, true]);
  const [initial, continued] = repairs(work);
  assert.deepEqual(
    initial!.request.repair!.reasons.map(item => item.code),
    ['HUMAN_CHANGES_REQUESTED'],
  );
  // Commit order decides the order of the reasons (the CLI request was committed before the next feedback read); all entered the SAME correction.
  assert.deepEqual(continued!.request.repair!.reasons.map(item => item.code).sort(), ['EXPLICIT_REPAIR', 'HUMAN_CHANGES_REQUESTED', 'HUMAN_CHANGES_REQUESTED']);
  assert.deepEqual(
    [initial!.charge!.state, continued!.charge!.state, continued!.charge!.correctionId],
    ['consumed', 'preserved', closed.correctionId],
    'same correction, charged once',
  );
  assert.equal(work.budget!.corrections.consumed, 1);
  assert.equal(h.activations().length, 6, 'one Builder at a time: no parallel writer, no extra activation');
  assert.ok(
    !h.execution.calls.some(call => call.kind === 'deliver-credential' || call.kind === 'deliver-feedback'),
    'nothing injected into the running activity',
  );
  const prompt = h.activations()[4]!.prompt;
  assert.ok(prompt.includes('Also add an example to docs/b.md.') && prompt.includes('Keep the old flag as a deprecated alias.'));
  assert.deepEqual([events(work, 'repair-continued'), events(work, 'correction-opened')], [1, 1]);
  // Real run q23-feedback-v3: a DELIVERED continuation is never "cancelled" afterwards (that reset would clear the pending publication).
  assert.equal(work.history.filter(item => item.event === 'feedback-withdrawn' && item.detail.startsWith('continuation')).length, 0);
  assert.deepEqual(
    work.feedback!.requests.map(item => item.state),
    ['treated', 'treated', 'treated'],
  );
  // Idle again: resume has nothing suspended; a new explicit repair would open a NEW correction (FIFO, charged on its own).
  const idle = (await control.accept({ request_id: 'resume-idle', operation: 'resume', work_id: workId, origin: 'local-cli' })) as {
    outcome: string;
    reason: string;
  };
  assert.deepEqual([idle.outcome, idle.reason], ['not-applied', 'NOTHING_TO_RESUME']);
});

test('an interrupted human correction recovers WITH its human requests, which prevail over earlier Question answers', async t => {
  const remote: Remote = { pulls: {}, issues: [remoteIssue(3)] };
  const h = await harness(t, remote, [
    { kind: 'implement', head: first },
    { kind: 'publish', publish: publishAt(first), end: 'success' },
    { kind: 'implement', head: second, failure: 'WORKER_INTERRUPTED' },
    { kind: 'implement', head: second },
    { kind: 'publish', publish: publishAt(second), end: 'success' },
  ]);
  await h.settle(work => work.publication?.state === 'published', 'publication');
  observe(remote, first);
  reviewsOf(remote).reviews = [review('CHANGES_REQUESTED', operator, first, 'Move the caches out of the checkout.')];
  await h.settle(work => work.pendingRecovery !== null && work.correction?.consumed === true, 'repair interrupted, recovery pending');
  await h.settle(work => (work.corrections ?? []).length === 1, 'recovered and closed');
  const work = await h.work();
  const recovery = executionsOf(work).find(item => item.interruption?.reason === 'OPERATIONAL_RECOVERY')!;
  assert.deepEqual(
    recovery.request.repair?.reasons.map(item => item.code),
    ['HUMAN_CHANGES_REQUESTED'],
  );
  const prompt = h.activations().find(item => item.executionId === recovery.executionId)!.prompt;
  assert.ok(prompt.includes('Move the caches out of the checkout.') && prompt.includes('prevails over'));
  assert.deepEqual([work.corrections![0]!.outcome, work.budget!.corrections.consumed, work.budget!.recoveries.consumed], ['published', 1, 1]);
});

test('review fixes: an explicit repair folded into an open INTERNAL correction makes it observation-driven, so its Builder receives the request', async t => {
  const { requestCorrection } = await import('../../src/control/durable/control.js');
  const remote: Remote = { pulls: {}, issues: [remoteIssue(3)] };
  const h = await harness(t, remote, [
    { kind: 'implement', head: first },
    { kind: 'publish', publish: publishAt(first), end: 'success' },
    { kind: 'implement', head: second },
    { kind: 'publish', publish: publishAt(second), end: 'success' },
  ]);
  await h.settle(work => work.publication?.state === 'published', 'publication');
  observe(remote, first);
  await h.pause('pause', 1);
  assert.equal(await requestCorrection(h.control, (await h.work()).work_id, 'internal seam'), 'opened');
  assert.equal((await h.work()).correction!.trigger, 'internal');
  assert.equal(((await h.repair(1, 'Rename the flag to --dry-run in docs/a.md.')) as { outcome: string }).outcome, 'accepted');
  await h.settle(work => work.correction?.trigger === 'human-feedback' && (work.correction.reasons ?? []).length === 1, 'adopted');
  await h.pause('unpause', 2);
  await h.settle(work => (work.corrections ?? []).length === 1, 'repair closed');
  const work = await h.work();
  assert.ok(h.activations()[2]!.prompt.includes('Rename the flag to --dry-run in docs/a.md.'));
  assert.deepEqual([work.corrections![0]!.outcome, work.feedback!.requests[0]!.state, work.budget!.corrections.consumed], ['published', 'treated', 1]);
});

test('review fixes: `/factory repair` on the Ticket of a Work without its own PR is refused with the update-scope next step, answered ONCE on the Ticket (discovery after an unknown outcome), cursor advanced', async t => {
  const remote: Remote = { pulls: {}, issues: [remoteIssue(3)], comments: { 3: [] } };
  // The implementation is not publishable (its closing capture failed, so the content is not verified): the Work is idle with no own PR,
  // and the Factory asks about it first.
  const h = await harness(t, remote, [{ kind: 'implement', head: first, closingFailure: 'HANDOFF_CAPTURE_FAILED', pushes: true }]);
  await h.settle(() => (remote.comments?.[3] ?? []).some(item => item.body.includes('software-factory:question:')), 'idle without an own PR, asked about it');
  remote.postOutcomes = ['unknown-created'];
  const source = comment('/factory repair Rename the flag to --dry-run in docs/a.md.', operator, 3);
  remote.comments![3]!.push(source);
  await h.settle(work => Number(work.inputs.cursor ?? 0) >= source.commentId, 'cursor advanced');
  const receipt = (await h.control.inspect({ kind: 'request', request_id: `github-comment-${source.commentId}` })) as {
    receipt: { outcome: string; reason: string; nextStep: string };
  };
  assert.deepEqual([receipt.receipt.outcome, receipt.receipt.reason], ['not-applied', 'REPAIR_REQUIRES_OWN_PULL_REQUEST']);
  assert.match(receipt.receipt.nextStep, /factory update-scope .* --reason <text>/);
  await h.settle(work => work.feedback?.replies?.[0]?.publication.state === 'published', 'reply published after discovery');
  await h.cycles(3);
  const replies = (remote.comments![3] ?? []).filter(item => item.body.startsWith('<!-- software-factory:reply:'));
  assert.equal(replies.length, 1, 'the unknown outcome is discovered, never posted twice');
  assert.ok(
    replies[0]!.body.includes('refused: nothing changed') && replies[0]!.body.includes(source.url) && !replies[0]!.body.includes('Rename the flag'),
    'the reason is not echoed',
  );
  assert.equal(h.github.calls.filter(call => call.method === 'findReply').length >= 1, true);
  const work = await h.work();
  assert.deepEqual([work.feedback!.requests.length, h.activations().length], [0, 1]);
});

test('a not-publishable Work whose WIP the Builder pushed is blocked without its own PR, with the reasons and the update-scope/cancel next step; update-scope reactivates the Builder with the instruction, lifts the block and the same boot publishes', async t => {
  const remote: Remote = { pulls: {}, issues: [remoteIssue(3)] };
  const h = await harness(t, remote, [
    { kind: 'implement', head: first, closingFailure: 'HANDOFF_CAPTURE_FAILED', pushes: true },
    { kind: 'implement', head: second },
    { kind: 'publish', publish: leasedPublish, end: 'success' },
  ]);
  await h.settle(work => work.publication?.state === 'not-publishable' && !work.pullRequest, 'idle without an own PR');
  const blocked = (await h.list()).works[0]!;
  const branch = blocked.branch!;
  // The Builder's one WIP push, as the Factory App, is what the preservation gate confirmed before the boot ended: no PR exists.
  assert.deepEqual(
    [remote.refs![branch], remote.activity![branch]!.map(item => [item.after, item.actor?.login]), remote.pulls],
    [first, [[first, app.login]], {}],
  );
  assert.deepEqual(
    [blocked.preservation?.commit, blocked.execution!.preservationGate!.attempts.map(item => [item.outcome, item.commit])],
    [first, [['accepted', first]]],
  );
  assert.equal(blocked.execution!.inBootPublication, undefined, 'nothing verified, so nothing is published in the boot');
  const impediment = blocked.impediments.find(item => item.code === 'PUBLICATION_NOT_PUBLISHABLE');
  assert.ok(impediment, JSON.stringify(blocked.impediments));
  assert.deepEqual(blocked.publication!.reasons, [
    'REVIEW_NOT_VERIFIED',
    'VERIFICATION:FINAL_CAPTURE_UNAVAILABLE',
    'VERIFICATION:STANDARDS_OPINION_MISSING',
    'VERIFICATION:SPEC_OPINION_MISSING',
    'VERIFICATION:REVIEW_INCOMPLETE',
    'VERIFICATION:REVIEW_NOT_APPLICABLE',
  ]);
  for (const reason of blocked.publication!.reasons) assert.ok(impediment.nextStep.includes(reason), reason);
  assert.match(impediment.nextStep, new RegExp(`factory update-scope ${blocked.work_id} --reason <`));
  assert.match(impediment.nextStep, new RegExp(`factory cancel ${blocked.work_id}`));
  assert.notEqual(blocked.dispatch.state, 'executing');
  assert.deepEqual([blocked.phase.code, blocked.phase.nextStep], ['blocked', impediment.nextStep]);
  const accepted = (await h.control.accept({
    request_id: 'scope-1',
    operation: 'update-scope',
    work_id: blocked.work_id,
    reason: 'Make the gate pass: fix the failing test in docs/a.md.',
    origin: 'local-cli',
  })) as { outcome: string };
  assert.equal(accepted.outcome, 'accepted');
  const queued = (await h.list()).works[0]!;
  assert.ok(queued.phase.code !== 'blocked', JSON.stringify(queued.phase));
  await h.settle(work => work.publication?.state === 'published', 'published by the second boot');
  const work = await h.work();
  const [, implementation, publication] = h.activations() as [Activation, Activation, Activation];
  assert.equal(h.activations().length, 3);
  assert.ok(implementation.prompt.includes('Make the gate pass: fix the failing test in docs/a.md.'));
  assert.deepEqual([implementation.executionId, publication.phaseId], [work.execution!.executionId, 'builder-publication']);
  // The publication in the boot leases on the WIP tip the first boot left on the branch.
  assert.deepEqual(publication.pushPolicy, {
    branch,
    head: second,
    expected: first,
    remote: 'https://github.com/acme/project.git',
    visualEvidenceWork: work.work_id,
  });
  assert.deepEqual([remote.refs![branch], work.publication!.verified!.head, work.pullRequest?.number], [second, second, 4]);
  assert.ok(!work.impediments.some(item => item.code === 'PUBLICATION_NOT_PUBLISHABLE'), JSON.stringify(work.impediments));
});

test('the feedback of a pull request waiting for a person is read after a growing number of cycles while it reads the same, and a review is still read', async t => {
  const remote: Remote = { pulls: {}, issues: [remoteIssue(3)] };
  const h = await harness(t, remote, [
    { kind: 'implement', head: first },
    { kind: 'publish', publish: publishAt(first), end: 'success' },
    { kind: 'implement', head: second },
    { kind: 'publish', publish: publishAt(second), end: 'success' },
  ]);
  await h.settle(work => work.publication?.state === 'published', 'publication');
  observe(remote, first);
  reviewsOf(remote).reviews = [review('COMMENTED', operator, first, 'Looking at it.')];
  const reads = () => h.github.calls.filter(call => call.method === 'readFeedback').length;
  await h.cycles(1);
  const read: boolean[] = [];
  for (let cycle = 0; cycle < 10; cycle++) {
    const before = reads();
    await h.cycles(1);
    read.push(reads() > before);
  }
  // Each read after the one before the loop observed the same feedback: its first repetitions follow at once, then 1, 3 and 7 cycles
  // pass without a read.
  assert.deepEqual(
    read.map(item => (item ? 'read' : '-')),
    ['read', 'read', '-', 'read', '-', '-', '-', 'read', '-', '-'],
  );
  // A review the person submits meanwhile is read at the next spaced read (at most 16 cycles later) and becomes the correction.
  reviewsOf(remote).reviews!.push(review('CHANGES_REQUESTED', operator, first, 'Rename the flag.'));
  await h.settle(work => work.correction?.reasons?.some(reason => reason.code === 'HUMAN_CHANGES_REQUESTED') ?? false, 'the requested changes recorded');
});
