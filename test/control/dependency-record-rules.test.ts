import assert from 'node:assert/strict';
import { test } from 'node:test';
import { currentDependencyEvaluation, workOneToTwo, workTwoToThree } from '../../src/control/rules/dependency-records.js';

// Rule level: the rewrite factory-storage-5-to-6 applies to a Dependency evaluation recorded before the neutral observation; no storage.
const key = (n: number) => `github:repository:3:issue:${7000 + n}`;
const url = (n: number) => `https://github.com/acme/project/issues/${n}`;
const github = { tracker: 'github', repository: 'acme/project', repositoryId: 3, issueId: 7009, number: 9, url: url(9) } as const;
const recorded = { evaluationId: 'e1', attemptId: 'a1', observedAt: 't', evaluatedAt: 't', principals: [], completeness: 'complete', limitations: [] };
const graphNode = (n: number, fields: Record<string, unknown>) => ({
  issueId: 7000 + n,
  nodeId: `I_${n}`,
  repository: 'acme/project',
  repositoryId: 3,
  number: n,
  url: url(n),
  state: 'open',
  stateReason: null,
  access: 'read',
  repositoryRole: 'executable',
  classification: 'external',
  work_id: null,
  direct: true,
  satisfied: false,
  reason: null,
  ...fields,
});

test('a GitHub evaluation of the whole graph keeps its direct Dependencies by index key and label, its reasons by key, its Base by label', () => {
  const old = {
    ...recorded,
    source: 'github-rest',
    conclusion: 'pending',
    blockers: [
      graphNode(1, { classification: 'own', work_id: 'w1', reason: 'OWN_TICKET_NOT_DONE' }),
      graphNode(2, { direct: false, state: 'closed', stateReason: 'completed', satisfied: true }),
      graphNode(3, { state: 'closed', stateReason: 'completed', satisfied: true }),
      graphNode(4, { repositoryId: null }),
    ],
    cycles: [],
    shared: [7002],
    reasons: [
      { code: 'OWN_TICKET_NOT_DONE', issueId: 7001, repository: 'acme/project', url: url(1), stateReason: null, nextStep: 'Finish #1.' },
      { code: 'DEPENDENCY_CYCLE', path: [7005, 7006, 7005], nextStep: 'Remove one relation.' },
    ],
    stackedOn: { work_id: 'w1', issueId: 7001, number: 1, url: url(1), pullRequest: 11, branch: 'factory/1' },
  };
  assert.deepEqual(currentDependencyEvaluation(old, github), {
    ...recorded,
    source: 'github-rest',
    conclusion: 'pending',
    blockers: [
      { ticket: key(1), url: url(1), label: '#1', done: false, classification: 'own', work_id: 'w1', satisfied: false, code: 'OWN_TICKET_NOT_DONE' },
      { ticket: key(3), url: url(3), label: '#3', done: true, classification: 'external', work_id: null, satisfied: true, code: null },
      {
        ticket: null,
        url: url(4),
        label: '#4',
        done: null,
        classification: 'external',
        work_id: null,
        satisfied: false,
        code: 'DEPENDENCY_STATUS_UNKNOWN',
      },
    ],
    reasons: [
      { code: 'OWN_TICKET_NOT_DONE', ticket: key(1), url: url(1), nextStep: 'Finish #1.' },
      { code: 'DEPENDENCY_CYCLE', nextStep: 'Remove one relation.' },
    ],
    stackedOn: { work_id: 'w1', label: '#1', url: url(1), pullRequest: 11, branch: 'factory/1' },
  });
});

test('a blocker judged before its code names it: its reason becomes its code, and an unknown status says so', () => {
  const judged = (fields: Record<string, unknown>) => ({
    ticket: key(1),
    url: url(1),
    label: '#1',
    done: false,
    classification: 'external',
    work_id: null,
    satisfied: false,
    ...fields,
  });
  const old = { ...recorded, source: 'github-rest', conclusion: 'inconclusive', reasons: [] };
  const rewritten = currentDependencyEvaluation(
    {
      ...old,
      blockers: [judged({ reason: 'EXTERNAL_BLOCKER_NOT_DONE' }), judged({ done: null, reason: null }), judged({ done: true, satisfied: true, reason: null })],
    },
    github,
  );
  assert.deepEqual(
    rewritten.blockers.map(item => item.code),
    ['EXTERNAL_BLOCKER_NOT_DONE', 'DEPENDENCY_STATUS_UNKNOWN', null],
  );
  assert.ok(rewritten.blockers.every(item => !('reason' in item)));
});

test('a Jira evaluation of its visible blockers becomes Dependencies named by index key, the Base by its Card key', () => {
  const card = { tracker: 'jira', siteId: 'site:1', issueId: '10001', key: 'PAG-1', url: 'https://acme.atlassian.net/browse/PAG-1' } as const;
  const browse = (key: string) => `https://acme.atlassian.net/browse/${key}`;
  const old = {
    ...recorded,
    source: 'jira-rest',
    conclusion: 'pending',
    blockers: [],
    cycles: [],
    shared: [],
    reasons: [{ code: 'JIRA_BLOCKER_NOT_DONE', url: browse('PAG-2'), nextStep: 'Finish it.' }],
    jira: {
      blockers: [
        { issueId: '10002', key: 'PAG-2', statusCategory: 'indeterminate' },
        { issueId: '10003', key: 'PAG-3', statusCategory: 'done' },
      ],
    },
    stackedOn: { work_id: 'w2', issueId: 10002, number: 10002, key: 'PAG-2', url: browse('PAG-2'), pullRequest: 12, branch: 'factory/pag-2' },
  };
  const ticket = (issueId: string) => `jira:site:site%3A1:issue:${issueId}`;
  assert.deepEqual(currentDependencyEvaluation(old, card), {
    ...recorded,
    source: 'jira-rest',
    conclusion: 'pending',
    blockers: [
      {
        ticket: ticket('10002'),
        url: browse('PAG-2'),
        label: 'PAG-2',
        done: false,
        classification: 'own',
        work_id: 'w2',
        satisfied: false,
        code: 'JIRA_BLOCKER_NOT_DONE',
      },
      { ticket: ticket('10003'), url: browse('PAG-3'), label: 'PAG-3', done: true, classification: 'external', work_id: null, satisfied: true, code: null },
    ],
    reasons: [{ code: 'JIRA_BLOCKER_NOT_DONE', ticket: ticket('10002'), url: browse('PAG-2'), nextStep: 'Finish it.' }],
    stackedOn: { work_id: 'w2', label: 'PAG-2', url: browse('PAG-2'), pullRequest: 12, branch: 'factory/pag-2' },
  });
});

test('an evaluation already in the current record is kept as it is', () => {
  const current = {
    ...recorded,
    source: 'github-rest',
    conclusion: 'pending',
    blockers: [
      { ticket: key(1), url: url(1), label: '#1', done: false, classification: 'external', work_id: null, satisfied: false, code: 'EXTERNAL_BLOCKER_NOT_DONE' },
    ],
    reasons: [{ code: 'EXTERNAL_BLOCKER_NOT_DONE', ticket: key(1), url: url(1), nextStep: 'Finish #1.' }],
    stackedOn: { work_id: 'w1', label: '#1', url: url(1), pullRequest: 11, branch: 'factory/1' },
  };
  assert.deepEqual(currentDependencyEvaluation(structuredClone(current), github), current);
});

test('a reason names a Dependency by index key only when its issue had a known repository among the recorded nodes', () => {
  const old = {
    ...recorded,
    source: 'github-rest',
    conclusion: 'inconclusive',
    blockers: [graphNode(4, { repositoryId: null })],
    reasons: [
      { code: 'DEPENDENCY_STATUS_UNKNOWN', issueId: 7004, url: url(4), nextStep: 'Read #4 again.' },
      { code: 'DEPENDENCY_TARGET_UNREAD', issueId: 7008, nextStep: 'Read the graph again.' },
    ],
  };
  assert.deepEqual(currentDependencyEvaluation(old, github).reasons, [
    { code: 'DEPENDENCY_STATUS_UNKNOWN', url: url(4), nextStep: 'Read #4 again.' },
    { code: 'DEPENDENCY_TARGET_UNREAD', nextStep: 'Read the graph again.' },
  ]);
});

test('factory.work v1 → v2 rewrites only the latest Dependency evaluation of the Work', () => {
  assert.deepEqual(workOneToTwo({ work: null }), { work: null });
  const unevaluated = { work: { work_id: 'w9', ticket: github, dependencies: { latest: null, lastComplete: null } } };
  assert.deepEqual(workOneToTwo(structuredClone(unevaluated)), unevaluated);
  const old = { ...recorded, source: 'github-rest', conclusion: 'satisfied', blockers: [], cycles: [], shared: [], reasons: [] };
  const lastComplete = { evaluationId: 'e1', observedAt: 't', conclusion: 'satisfied' };
  const work = { work_id: 'w9', ticket: github, queue: 3, dependencies: { latest: old, lastComplete } };
  assert.deepEqual(workOneToTwo({ work }), {
    work: {
      work_id: 'w9',
      ticket: github,
      queue: 3,
      dependencies: { latest: { ...recorded, source: 'github-rest', conclusion: 'satisfied', blockers: [], reasons: [] }, lastComplete },
    },
  });
});

test('a GitHub node is done only when closed as completed', () => {
  const old = {
    ...recorded,
    source: 'github-rest',
    conclusion: 'pending',
    blockers: [
      graphNode(1, { state: 'closed', stateReason: 'not_planned' }),
      graphNode(2, { state: 'open', stateReason: 'completed' }),
      graphNode(3, { state: 'closed', stateReason: 'completed', satisfied: true }),
    ],
    reasons: [],
  };
  assert.deepEqual(
    currentDependencyEvaluation(old, github).blockers.map(item => item.done),
    [false, false, true],
  );
});

test('each reason is named by the index key or Card of its own blocker, not of the first one', () => {
  const graph = {
    ...recorded,
    source: 'github-rest',
    conclusion: 'pending',
    blockers: [graphNode(1, {}), graphNode(2, {})],
    reasons: [{ code: 'EXTERNAL_BLOCKER_NOT_DONE', issueId: 7002, url: url(2), nextStep: 'Finish #2.' }],
  };
  assert.deepEqual(currentDependencyEvaluation(graph, github).reasons, [
    { code: 'EXTERNAL_BLOCKER_NOT_DONE', ticket: key(2), url: url(2), nextStep: 'Finish #2.' },
  ]);
  const card = { tracker: 'jira', siteId: 'site:1', issueId: '10001', key: 'PAG-1', url: 'https://acme.atlassian.net/browse/PAG-1' } as const;
  const browse = (key: string) => `https://acme.atlassian.net/browse/${key}`;
  const jira = {
    ...recorded,
    source: 'jira-rest',
    conclusion: 'pending',
    blockers: [],
    reasons: [{ code: 'JIRA_BLOCKER_NOT_DONE', url: browse('PAG-3'), nextStep: 'Finish it.' }],
    jira: {
      blockers: [
        { issueId: '10002', key: 'PAG-2', statusCategory: 'indeterminate' },
        { issueId: '10003', key: 'PAG-3', statusCategory: 'indeterminate' },
      ],
    },
  };
  const rewritten = currentDependencyEvaluation(jira, card);
  assert.deepEqual(
    rewritten.reasons.map(reason => reason.ticket),
    ['jira:site:site%3A1:issue:10003'],
  );
  assert.deepEqual(
    rewritten.blockers.map(item => [item.classification, item.work_id]),
    [
      ['external', null],
      ['external', null],
    ],
    'without a Base, no visible blocker is own',
  );
  assert.equal('stackedOn' in rewritten, false);
});

test('factory.work v1 → v2 keeps a Work without Dependencies as it is', () => {
  for (const value of [{ work: { work_id: 'w9', ticket: github } }, { work: { work_id: 'w9', ticket: github, dependencies: null } }]) {
    assert.equal(workOneToTwo(value), value);
  }
});

const principal = (fields: Record<string, unknown>) => ({
  installationId: 41,
  repository: 'acme/project',
  repositoryId: 3,
  role: 'executable',
  purpose: 'dependency',
  permissions: { issues: 'read', metadata: 'read' },
  ...fields,
});

test('factory.work v2 → v3 turns the GitHub principals of the latest evaluation into neutral access text', () => {
  const latest = { ...recorded, source: 'github-rest', conclusion: 'satisfied', blockers: [], reasons: [] };
  const lastComplete = { evaluationId: 'e1', observedAt: 't', conclusion: 'satisfied' };
  const work = {
    work_id: 'w9',
    queue: 3,
    dependencies: {
      latest: {
        ...latest,
        principals: [
          principal({}),
          principal({ installationId: 42, repository: 'acme/other', repositoryId: null, role: 'read-only', permissions: { issues: 'read' } }),
        ],
      },
      lastComplete,
    },
  };
  const { principals: _principals, ...rest } = latest;
  assert.deepEqual(workTwoToThree({ id: 'w9', work }), {
    id: 'w9',
    work: {
      work_id: 'w9',
      queue: 3,
      dependencies: {
        latest: {
          ...rest,
          access: [
            {
              label: 'acme/project',
              description: 'GitHub App installation 41, executable repository (id 3); token-free dependency grant: issues read, metadata read.',
            },
            {
              label: 'acme/other',
              description: 'GitHub App installation 42, read-only repository (id not read); token-free dependency grant: issues read.',
            },
          ],
        },
        lastComplete,
      },
    },
  });
});

test('factory.work v2 → v3 keeps a Work without principals to convert as it is', () => {
  const { principals: _principals, ...neutral } = recorded;
  const current = { work: { work_id: 'w9', dependencies: { latest: { ...neutral, access: [] }, lastComplete: null } } };
  for (const value of [
    { work: null },
    { work: { work_id: 'w9' } },
    { work: { work_id: 'w9', dependencies: null } },
    { work: { work_id: 'w9', dependencies: { latest: null, lastComplete: null } } },
    current,
  ]) {
    assert.equal(workTwoToThree(value), value);
  }
});
