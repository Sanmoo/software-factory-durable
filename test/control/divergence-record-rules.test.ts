import assert from 'node:assert/strict';
import { test } from 'node:test';
import { currentQuestion, currentWork, questionOneToTwo, workThreeToFour } from '../../src/control/rules/divergence-records.js';

// Rule level: the rewrites factory-storage-7-to-8 applies to the records of the divergence Question; no storage.
const factory = 'd'.repeat(40);
const human = '1'.repeat(40);
const questionId = '0b9c6a52-3d3e-4c8f-9a51-000000000021';
const detectedAt = '2026-12-01T10:00:00.000Z';
const asked = (kind: 'change' | 'lost' | undefined) => ({
  divergenceId: 'v1',
  detectedAt,
  trigger: 'update',
  repository: 'acme/project',
  branch: 'factory/3',
  base: 'main',
  pullRequest: { number: 4, url: 'https://github.com/acme/project/pull/4' },
  expected: { state: 'present', sha: factory },
  current: human,
  local: 'e'.repeat(40),
  comparison: { state: 'unknown', code: 'X' },
  uncertainties: [],
  proposal: 'incorporate',
  ...(kind ? { kind } : {}),
  questionId,
  state: 'awaiting-answer',
  resolvedAt: null,
  answer: null,
});
const pending = {
  code: 'QUESTION_PENDING',
  scope: 'work',
  since: detectedAt,
  questionId,
  nextStep: `Answer with \`/factory answer ${questionId} discard ${human}\` on the Ticket, or push the commit back onto the branch.`,
  owner: 'developer',
};
const builderQuestion = { ...pending, questionId: 'q-builder', nextStep: 'Answer the Builder.' };
const reconciliationBlock = { code: 'HUMAN_CHANGE_RECONCILIATION', scope: 'work', since: detectedAt, questionId, nextStep: 'old', owner: 'developer' };
const recordedHistory = [{ at: detectedAt, event: 'publication-diverged', origin: 'controller-publication', executionId: 'e1', detail: 'x' }];
const stored = (divergence: object) => ({
  work: {
    work_id: 'w1',
    queue: { category: 'normal', sequence: 1, pending: false },
    impediments: [builderQuestion, pending, reconciliationBlock],
    history: recordedHistory,
    publication: {
      state: 'diverged',
      updatedAt: '2026-12-02T00:00:00.000Z',
      nextStep: 'Answer the Question.',
      divergences: [divergence],
      reconciliation: null,
    },
  },
});
const withdrawn = { at: detectedAt, event: 'question-withdrawn', origin: 'storage-migration', questionId, detail: 'factory-storage-7-to-8' };

test('a human change that waited for its Question is incorporated, dated at its detection, without the Question or its Impediments', () => {
  for (const kind of ['change', undefined] as const) {
    const before = stored(asked(kind));
    const { work } = workThreeToFour(before) as unknown as ReturnType<typeof stored>;
    assert.deepEqual(work.publication.divergences, [{ ...asked(kind), state: 'incorporating' }], 'the Question id and every fact are kept');
    assert.deepEqual(work.publication.reconciliation, {
      divergenceId: 'v1',
      mode: 'incorporate',
      authorizedRemote: human,
      expected: { state: 'present', sha: factory },
      authorizedAt: detectedAt,
      state: 'queued',
      executionId: null,
    });
    assert.equal(work.publication.state, 'reconciling');
    assert.equal(work.publication.updatedAt, '2026-12-02T00:00:00.000Z', 'never moved back to the detection');
    assert.match(work.publication.nextStep, /a reconciliation Execution incorporates exactly that tip/);
    assert.equal(work.queue.pending, true, 'its reconciliation Execution waits in the queue');
    assert.deepEqual(work.impediments, [builderQuestion], 'only the divergence Question and its block go');
    assert.deepEqual(work.history, [
      ...recordedHistory,
      withdrawn,
      { at: detectedAt, event: 'reconciliation-queued', origin: 'controller-publication', executionId: null, detail: `v1:${human}` },
    ]);
    assert.deepEqual(before, stored(asked(kind)), 'the stored value is not changed in place');
  }
});

test('a lost commit that waited for its Question blocks the Work without it, naming the push back as the way out', () => {
  const { work } = workThreeToFour(stored(asked('lost'))) as unknown as ReturnType<typeof stored>;
  assert.deepEqual(work.publication.divergences, [{ ...asked('lost'), state: 'blocked' }]);
  assert.equal(work.publication.reconciliation, null, 'nothing is incorporated');
  assert.equal(work.queue.pending, false);
  const step =
    `The Factory's own head does not preserve ${human}, a commit someone else pushed: nothing is linked or written. To keep it, push it back ` +
    'onto the branch (for example merge it again): the Factory then incorporates it like any human change. To drop it, push it back and revert ' +
    'it, or force-push the branch yourself.';
  assert.deepEqual([work.publication.state, work.publication.nextStep], ['diverged', step]);
  assert.deepEqual(work.impediments, [
    builderQuestion,
    { code: 'HUMAN_CHANGE_RECONCILIATION', scope: 'work', since: detectedAt, nextStep: step, owner: 'developer' },
  ]);
  assert.deepEqual(work.history, [
    ...recordedHistory,
    withdrawn,
    { at: detectedAt, event: 'publication-commit-lost', origin: 'controller-publication', executionId: null, detail: `v1:${human}` },
  ]);
});

test('a discard an answer authorized, an answered or settled divergence and a Work without one are kept as they were', () => {
  const answer = { sha256: 'a', author: '@dev', decision: 'discard', code: null };
  const base = stored(asked('change')).work;
  const discard = {
    work: {
      ...base,
      impediments: [],
      publication: {
        ...base.publication,
        state: 'awaiting-discovery',
        divergences: [{ ...asked('change'), state: 'discard-authorized', answer }],
        reconciliation: { divergenceId: 'v1', mode: 'discard', authorizedRemote: human, state: 'authorized', questionId, author: '@dev' },
        waived: [human],
      },
    },
  };
  assert.equal(workThreeToFour(discard), discard);
  for (const state of ['incorporating', 'not-authorized', 'superseded', 'resolved']) {
    const settled = stored({ ...asked('change'), state });
    assert.equal(workThreeToFour(settled), settled, state);
  }
  const unasked = stored({ ...asked('change'), questionId: null });
  assert.equal(workThreeToFour(unasked), unasked, 'a divergence without a Question waits for nothing');
  const published = { work: { ...base, publication: { ...base.publication, state: 'published' } } };
  assert.equal(workThreeToFour(published), published);
  for (const value of [{ work: null }, { work: { work_id: 'w2', publication: null } }]) assert.equal(workThreeToFour(value), value);
});

const answeredAt = '2026-12-03T08:00:00.000Z';
const answered = (text: string) => (id: string) =>
  id === questionId
    ? {
        state: 'answered' as const,
        answer: {
          text,
          sha256: 'a'.repeat(64),
          author: { kind: 'github' as const, id: 7, login: 'dev' },
          acceptedAt: answeredAt,
          origin: { kind: 'github-comment' as const, commentId: 9, url: 'u' },
        },
      }
    : null;
const discarded = { sha256: 'a'.repeat(64), author: '@dev', decision: 'discard', code: null };

test('a discard of exactly that tip answered before the upgrade is honoured as the authorization it gave, dated at its answer', () => {
  const change = workThreeToFour(stored(asked('change')), answered(`discard ${human}\n`)) as unknown as ReturnType<typeof stored>;
  assert.deepEqual(change.work.publication.divergences, [{ ...asked('change'), state: 'discard-authorized', resolvedAt: answeredAt, answer: discarded }]);
  assert.deepEqual(change.work.publication.reconciliation, {
    divergenceId: 'v1',
    questionId,
    answerSha256: 'a'.repeat(64),
    mode: 'discard',
    authorizedRemote: human,
    expected: { state: 'present', sha: factory },
    authorizedAt: answeredAt,
    author: '@dev',
    state: 'authorized',
    executionId: null,
  });
  assert.deepEqual(
    [change.work.publication.state, change.work.publication.updatedAt, (change.work.publication as { waived?: string[] }).waived, change.work.queue.pending],
    ['awaiting-discovery', answeredAt, [human], false],
  );
  assert.deepEqual(change.work.impediments, [builderQuestion]);
  assert.deepEqual(change.work.history.slice(1), [
    { at: answeredAt, event: 'reconciliation-authorized', origin: 'controller-publication', executionId: null, detail: `discard:${human}` },
  ]);
  const lost = workThreeToFour(stored(asked('lost')), answered(`discard ${human}`)) as unknown as ReturnType<typeof stored>;
  assert.deepEqual(lost.work.publication.divergences, [{ ...asked('lost'), state: 'discard-authorized', resolvedAt: answeredAt, answer: discarded }]);
  assert.deepEqual(
    [
      lost.work.publication.state,
      lost.work.publication.reconciliation,
      (lost.work.publication as { waived?: string[] }).waived,
      lost.work.publication.nextStep,
    ],
    ['awaiting-discovery', null, [human], `Loss of ${human} explicitly authorized: the own head is evaluated again.`],
    'the lost commit stops being required; nothing is published with a lease',
  );
  assert.deepEqual(lost.work.impediments, [builderQuestion]);
  assert.equal(lost.work.history.at(-1)!.detail, `discard-lost:${human}`);
});

test('an answer that authorized nothing no longer decides anything: the divergence goes on as if its Question were open', () => {
  const other = '2'.repeat(40);
  for (const text of ['incorporate', `discard ${other}`, 'discard', 'yes']) {
    assert.deepEqual(workThreeToFour(stored(asked('change')), answered(text)), workThreeToFour(stored(asked('change'))), text);
    assert.deepEqual(workThreeToFour(stored(asked('lost')), answered(text)), workThreeToFour(stored(asked('lost'))), text);
  }
  const open = () => ({ state: 'open' as const, answer: null });
  assert.deepEqual(workThreeToFour(stored(asked('change')), open), workThreeToFour(stored(asked('change'))));
  assert.deepEqual(currentWork(3, stored(asked('change')), answered(`discard ${human}`)).work.publication.state, 'awaiting-discovery');
});

test('a Work of any older version reaches its current record once; a current one is kept', () => {
  const converted = currentWork(3, stored(asked('change')));
  assert.equal(converted.work.publication.state, 'reconciling');
  assert.equal(currentWork(4, converted), converted);
  assert.equal(currentWork(4, stored(asked('change'))).work.publication.state, 'diverged', 'version 4 is never converted again');
});

const question = (fields: object) => ({
  question: {
    questionId,
    workId: 'w1',
    recordedFrom: 'controller-divergence',
    content: { question: 'q', context: 'c', sha256: 's', reference: { workId: 'w1', id: 'v1' } },
    state: 'open',
    answer: null,
    ...fields,
  },
});

test('only an open Question about a remote change of the publication is withdrawn; its answer, and every other Question, are kept', () => {
  assert.deepEqual(questionOneToTwo(question({})), question({ state: 'withdrawn' }));
  const kept = [
    question({ state: 'answered', answer: { text: `discard ${human}` } }),
    question({ state: 'withdrawn' }),
    // The Question about the Work branch absent from origin refers to itself.
    question({ content: { question: 'q', context: 'c', sha256: 's', reference: { workId: 'w1', id: questionId } } }),
    question({ recordedFrom: 'worker-notification' }),
    question({ recordedFrom: 'controller-budget' }),
    { question: null },
  ];
  for (const value of kept) assert.equal(questionOneToTwo(value), value);
  assert.deepEqual(currentQuestion(1, question({})), question({ state: 'withdrawn' }));
  assert.deepEqual(currentQuestion(3, question({})), question({}), 'the current version is never converted again');
  const publication = { effectId: 'p-1', state: 'ambiguous', updatedAt: detectedAt, comment: null };
  const older = { question: { questionId, publication } };
  assert.deepEqual(
    currentQuestion(2, older),
    { question: { questionId, publication: { effectId: 'p-1', state: 'uncertain', failures: 0, comment: null, code: null, updatedAt: detectedAt } } },
    'version 2 still takes the conversation seam',
  );
  assert.equal(currentQuestion(3, older), older, 'the current version is kept as it is');
});

test('a discard honoured from an answer waives the compared commits too, keeps the last 100 waived, and leases exactly that tip', () => {
  const commit = (n: number) => String(n).padStart(40, '3');
  const comparison = {
    state: 'complete',
    from: factory,
    to: human,
    status: 'diverged',
    aheadBy: 2,
    behindBy: 1,
    commits: [commit(1), commit(2)].map(sha => ({ sha, author: null, authorName: 'Dev', subject: 's' })),
  };
  const older = Array.from({ length: 100 }, (_, n) => String(n).padStart(40, 'f'));
  const value = stored({ ...asked('change'), comparison });
  (value.work.publication as { waived?: string[] }).waived = older;
  const { work } = workThreeToFour(value, answered(`discard ${human}`)) as unknown as ReturnType<typeof stored>;
  assert.deepEqual((work.publication as { waived?: string[] }).waived, [...older.slice(3), human, commit(1), commit(2)]);
  assert.equal(
    work.publication.nextStep,
    `Discard authorized: the verified result is published with a lease on exactly ${human}; a later remote change is incorporated.`,
  );
});

test('only the divergence Question goes from the Impediments: another Impediment of the same Question stays', () => {
  const value = stored(asked('change'));
  const other = { code: 'BUDGET_EXHAUSTED', scope: 'work', since: detectedAt, questionId, nextStep: 'Raise the budget.', owner: 'developer' };
  value.work.impediments = [...value.work.impediments, other];
  const { work } = workThreeToFour(value) as unknown as ReturnType<typeof stored>;
  assert.deepEqual(work.impediments, [builderQuestion, other]);
});

test('a diverged publication without recorded divergences waits for nothing', () => {
  const base = stored(asked('change')).work;
  const value = { work: { ...base, publication: { state: 'diverged', updatedAt: detectedAt, nextStep: 'x', reconciliation: null } } };
  assert.equal(workThreeToFour(value), value);
});

test('a Work runs exactly the conversions after its version', () => {
  const principal = {
    installationId: 41,
    repository: 'acme/project',
    repositoryId: 3,
    role: 'executable',
    purpose: 'dependency',
    permissions: { issues: 'read' },
  };
  const access = [
    { label: 'acme/project', description: 'GitHub App installation 41, executable repository (id 3); token-free dependency grant: issues read.' },
  ];
  const ticket = { tracker: 'github' } as const;
  const evaluation = { evaluationId: 'e1', blockers: [], reasons: [], cycles: [], shared: [], principals: [principal] };
  const work = () => ({ work: { work_id: 'w1', ticket, dependencies: { latest: structuredClone(evaluation), lastComplete: null } } });
  const latestOf = (value: ReturnType<typeof work>) => value.work.dependencies.latest as unknown;
  assert.deepEqual(latestOf(currentWork(1, work())), { evaluationId: 'e1', blockers: [], reasons: [], access });
  const { principals: _principals, ...unconverted } = evaluation;
  assert.deepEqual(latestOf(currentWork(2, work())), { ...unconverted, access }, 'version 2 is not rewritten as version 1');
  const three = work();
  assert.equal(currentWork(3, three), three, 'version 3 keeps its evaluation as it is');
  const ambiguous = { work: { work_id: 'w1', notices: [{ noticeId: 'n-1', publication: { state: 'ambiguous' } }] } };
  assert.deepEqual(
    currentWork(4, ambiguous),
    { work: { work_id: 'w1', notices: [{ noticeId: 'n-1', publication: { state: 'uncertain' } }] } },
    'version 4 still takes the conversation seam',
  );
  assert.equal(currentWork(5, ambiguous), ambiguous, 'the current version is kept as it is');
});
