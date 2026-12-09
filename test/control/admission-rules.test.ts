import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  evaluateEntry,
  evaluatePublication,
  githubOnly,
  installationPaused,
  pollDelaySeconds,
  refusalNotice,
  refusalVerdict,
  ticketKey,
  ticketLabel,
  workBranchName,
  type Hold,
} from '../../src/control/rules/admission.js';

const listed = { repository: 'acme/project', repositoryId: 3, issueId: 7001, nodeId: 'I_node1', number: 1 };
const observed = (overrides: object = {}) => ({
  kind: 'observed' as const,
  ticket: listed,
  state: 'open' as const,
  labels: [{ id: 55, name: 'Ready-For-Agent' }],
  pullRequest: false,
  subIssues: 0,
  ...overrides,
});

test('index key uses immutable repository and issue ids, never number, title or URL', () => {
  assert.equal(ticketKey(listed), 'github:repository:3:issue:7001');
  assert.notEqual(ticketKey(listed), ticketKey({ ...listed, issueId: 7002 }));
  assert.notEqual(ticketKey(listed), ticketKey({ ...listed, repositoryId: 4 }));
});

test('a Jira Ticket is keyed by (jira, siteId, issueId) only, without collisions and never in the GitHub form', () => {
  const jira = { tracker: 'jira' as const, siteId: 'site-A', issueId: '81017', key: 'PAG-42', url: 'https://equipe.atlassian.net/browse/PAG-42' };
  assert.equal(ticketKey(jira), 'jira:site:site-A:issue:81017');
  const renamed = { ...jira, key: 'FIN-18', url: 'https://equipe.atlassian.net/browse/FIN-18' };
  assert.equal(ticketKey(renamed), ticketKey(jira), 'a key change is presentation only');
  assert.notEqual(ticketKey({ ...jira, siteId: 'site-B' }), ticketKey(jira));
  // Separators inside a part are encoded: ("a:issue:b", "c") and ("a", "b:issue:c") stay distinct.
  assert.notEqual(ticketKey({ ...jira, siteId: 'a:issue:b', issueId: 'c' }), ticketKey({ ...jira, siteId: 'a', issueId: 'b:issue:c' }));
  assert.doesNotMatch(ticketKey(jira), /^github:repository:\d+:issue:(\d+)$/);
  assert.equal(ticketKey({ tracker: 'github', ...listed }), 'github:repository:3:issue:7001', 'the tagged GitHub reference keeps the same key');
});

test('a Ticket is presented as owner/repo#n on GitHub and by its key on Jira; GitHub-only paths refuse a Jira reference', () => {
  assert.equal(ticketLabel({ tracker: 'github', ...listed }), 'acme/project#1');
  const jira = { tracker: 'jira' as const, siteId: 'site-A', issueId: '81017', key: 'PAG-42', url: 'https://equipe.atlassian.net/browse/PAG-42' };
  assert.equal(ticketLabel(jira), 'PAG-42');
  assert.equal(githubOnly({ tracker: 'github' as const, ...listed }).number, 1);
  assert.throws(() => githubOnly(jira), /TICKET_ORIGIN_NOT_GITHUB/);
});

test('entry requires configured repository, open issue, effective label (GitHub label names are case-insensitive) and stable identity', () => {
  assert.deepEqual(evaluateEntry({ configuredLabel: 'ready-for-agent', listed, facts: observed() }), {
    authorized: true,
    label: { id: 55, name: 'Ready-For-Agent' },
  });
  const codes = (facts: Parameters<typeof evaluateEntry>[0]['facts'], configured = true) => {
    const result = evaluateEntry({ configuredLabel: configured ? 'ready-for-agent' : undefined, listed, facts });
    return result.authorized ? [] : result.holds.map(hold => hold.code);
  };
  assert.deepEqual(codes(observed(), false), ['REPOSITORY_NOT_CONFIGURED']);
  assert.deepEqual(codes(observed({ state: 'closed', labels: [] })), ['TICKET_NOT_OPEN', 'LABEL_NOT_PRESENT'], 'dimensions are not collapsed');
  assert.deepEqual(codes(observed({ pullRequest: true })), ['TICKET_IS_PULL_REQUEST']);
  assert.deepEqual(codes(observed({ ticket: { ...listed, nodeId: 'other' } })), ['TICKET_IDENTITY_MISMATCH']);
  assert.deepEqual(codes(observed({ ticket: { ...listed, number: 2 } })), ['TICKET_IDENTITY_MISMATCH']);
  const unavailable = evaluateEntry({
    configuredLabel: 'ready-for-agent',
    listed,
    facts: { kind: 'unavailable', code: 'GITHUB_RATE_LIMITED', waitSeconds: 30, nextStep: 'wait' },
  });
  assert.equal(unavailable.authorized, false);
  if (!unavailable.authorized) {
    assert.deepEqual(
      [unavailable.holds[0]!.code, unavailable.holds[0]!.observedCode, unavailable.holds[0]!.waitSeconds],
      ['TICKET_READ_UNAVAILABLE', 'GITHUB_RATE_LIMITED', 30],
    );
    assert.match(unavailable.holds[0]!.nextStep, /does not prove absence/);
  }
});

test('a Ticket with sub-issues, open or closed, is not admitted; one whose sub-issues could not be read is not either', () => {
  const codes = (subIssues: number | null) => {
    const result = evaluateEntry({ configuredLabel: 'ready-for-agent', listed, facts: observed({ subIssues }) });
    return result.authorized ? [] : result.holds.map(hold => hold.code);
  };
  assert.deepEqual(codes(1), ['TICKET_HAS_SUB_ISSUES']);
  assert.deepEqual(codes(3), ['TICKET_HAS_SUB_ISSUES']);
  assert.deepEqual(codes(null), ['SUB_ISSUES_UNKNOWN']);
  assert.deepEqual(codes(0), []);
});

test('a hold for sub-issues tells what lifts it; one for unread sub-issues tells that nothing is concluded', () => {
  const steps = (subIssues: number | null) => {
    const result = evaluateEntry({ configuredLabel: 'ready-for-agent', listed, facts: observed({ subIssues }) });
    return result.authorized ? [] : result.holds.map(hold => hold.nextStep);
  };
  assert.deepEqual(steps(1), [
    'The Software Factory works on the sub-issues of an issue, never on the issue itself: put the admission label on the sub-issues to be worked on ' +
      'and take it off this issue. While a sub-issue stays linked, open or closed, the issue is not admitted; with every one unlinked, it is admitted again.',
  ]);
  assert.deepEqual(steps(null), ['The sub-issues of the Ticket could not be read; this does not prove there are none. Polling reads them again.']);
});

test('a refusal for sub-issues is told on the Ticket: the Factory works on the sub-issues, not on it', () => {
  const result = evaluateEntry({ configuredLabel: 'ready-for-agent', listed, facts: observed({ subIssues: 2 }) });
  assert.equal(result.authorized, false);
  const holds = result.authorized ? [] : result.holds;
  const notice = refusalNotice({ holds, label: 'ready-for-agent' });
  assert.deepEqual(notice, {
    key: 'TICKET_HAS_SUB_ISSUES',
    body: [
      '**Software Factory notice**',
      '',
      'The label `ready-for-agent` is on this issue, but the Software Factory did not admit it: the issue has sub-issues.',
      '',
      'Who resolves it: you, on GitHub.',
      '',
      holds[0]!.nextStep,
    ].join('\n'),
  });
  assert.deepEqual(refusalVerdict({ outcome: 'held', holds }, 'ready-for-agent'), { kind: 'refused', hold: holds[0], notice });
});

test('sub-issues that could not be read are not told and decide nothing about the refusal', () => {
  const result = evaluateEntry({ configuredLabel: 'ready-for-agent', listed, facts: observed({ subIssues: null }) });
  const holds = result.authorized ? [] : result.holds;
  assert.equal(refusalNotice({ holds, label: 'x' }), null);
  assert.deepEqual(refusalVerdict({ outcome: 'held', holds }, 'x'), { kind: 'undecided' });
});

test('associated pull requests are foreign unless they are on a known own branch of the same repository', () => {
  const pr = {
    pullRequestId: 1,
    number: 9,
    url: 'u',
    state: 'open' as const,
    merged: false,
    headRef: 'factory/w',
    headRepositoryId: 3,
    association: ['closing-reference'],
  };
  assert.deepEqual(evaluatePublication({ facts: { kind: 'observed', repositoryId: 3, candidates: [] }, ownBranches: [] }), { clear: true });
  assert.deepEqual(evaluatePublication({ facts: { kind: 'observed', repositoryId: 3, candidates: [pr] }, ownBranches: ['factory/w'] }), { clear: true });
  for (const [candidate, own] of [
    [pr, []],
    [{ ...pr, headRepositoryId: 99 }, ['factory/w']],
    [{ ...pr, headRepositoryId: null }, ['factory/w']],
  ] as const) {
    const result = evaluatePublication({ facts: { kind: 'observed', repositoryId: 3, candidates: [candidate] }, ownBranches: [...own] });
    assert.equal(result.clear, false);
    if (!result.clear) assert.equal(result.holds[0]!.code, 'FOREIGN_PULL_REQUEST');
  }
  const unknown = evaluatePublication({ facts: { kind: 'unavailable', code: 'INCOMPLETE_GITHUB_QUERY', nextStep: 'x' }, ownBranches: [] });
  assert.equal(!unknown.clear && unknown.holds[0]!.code, 'PUBLICATION_UNKNOWN');
});

type Pull = {
  pullRequestId: number;
  number: number;
  url: string;
  state: 'open' | 'closed';
  merged: boolean;
  headRef: string;
  headRepositoryId: number | null;
  association: string[];
};
const foreignPull = (overrides: Partial<Pull> = {}): Pull => {
  const number = overrides.number ?? 9;
  return {
    pullRequestId: number,
    number,
    url: `https://github.com/acme/project/pull/${number}`,
    state: 'open',
    merged: false,
    headRef: 'feature',
    headRepositoryId: 3,
    association: ['closing-reference'],
    ...overrides,
  };
};
/** The numbers of the pull requests that hold admission, in the order the hold lists them. */
function holding(...candidates: Pull[]) {
  const result = evaluatePublication({ facts: { kind: 'observed', repositoryId: 3, candidates }, ownBranches: [] });
  return result.clear ? [] : result.holds.flatMap(hold => hold.pullRequests?.map(pull => pull.number) ?? []);
}

const states = {
  open: { state: 'open', merged: false },
  'closed without merge': { state: 'closed', merged: false },
  merged: { state: 'closed', merged: true },
} as const;

test('a pull request that only mentions the Ticket never holds admission, whatever its state', () => {
  for (const [name, state] of Object.entries(states)) assert.deepEqual(holding(foreignPull({ ...state, association: ['cross-reference'] })), [], name);
});

test('a pull request that claims the Ticket by a closing keyword or a Development link holds admission, open or merged', () => {
  for (const association of [['closing-reference'], ['development-link'], ['cross-reference', 'closing-reference'], ['cross-reference', 'development-link']])
    for (const name of ['open', 'merged'] as const) assert.deepEqual(holding(foreignPull({ ...states[name], association })), [9], `${association} ${name}`);
});

test('a claiming pull request closed without merge stops holding admission, and holds again once it is reopened', () => {
  for (const association of [['closing-reference'], ['development-link']]) {
    assert.deepEqual(holding(foreignPull({ association, state: 'closed' })), [], `${association} closed`);
    assert.deepEqual(holding(foreignPull({ association, state: 'open' })), [9], `${association} reopened`);
  }
});

test('the hold lists only the pull requests that claim the Ticket and are not abandoned', () => {
  assert.deepEqual(
    holding(
      foreignPull({ number: 1, association: ['cross-reference'] }),
      foreignPull({ number: 2, association: ['closing-reference'] }),
      foreignPull({ number: 3, association: ['development-link'], state: 'closed' }),
      foreignPull({ number: 4, association: ['cross-reference', 'development-link'], state: 'closed', merged: true }),
    ),
    [2, 4],
  );
});

test('poll delay: interval on success, service wait prevails, bounded exponential backoff on failure', () => {
  assert.equal(pollDelaySeconds({ intervalSeconds: 60, outcome: 'observed', consecutiveFailures: 0 }), 60);
  assert.equal(pollDelaySeconds({ intervalSeconds: 60, outcome: 'observed', waitSeconds: 600, consecutiveFailures: 0 }), 600);
  assert.deepEqual(
    [1, 2, 3, 4, 5, 30].map(n => pollDelaySeconds({ intervalSeconds: 60, outcome: 'unavailable', consecutiveFailures: n })),
    [60, 120, 240, 480, 900, 900],
  );
  assert.equal(pollDelaySeconds({ intervalSeconds: 60, outcome: 'unavailable', waitSeconds: 3600, consecutiveFailures: 1 }), 3600);
  assert.equal(pollDelaySeconds({ intervalSeconds: 1200, outcome: 'unavailable', consecutiveFailures: 9 }), 1200, 'cap never shortens the configured interval');
});

test('Jira ticket 04: the Work branch is named by the immutable Ticket identity (GitHub number unchanged; Jira issue ID, never the key)', () => {
  const workId = '0b9c6a52-3d3e-4c8f-9a51-000000000001';
  assert.equal(workBranchName({ tracker: 'github', number: 3 }, workId), 'factory/3-0b9c6a52');
  assert.equal(workBranchName({ tracker: 'jira', issueId: '81017' }, workId), 'factory/jira-81017-0b9c6a52');
  assert.throws(() => workBranchName({ tracker: 'jira', issueId: '../x' }, workId), /TICKET_ID_INVALID/);
});

test('each hold of entry carries its exact next step', () => {
  const holds = (facts: Parameters<typeof evaluateEntry>[0]['facts'], configured = true) => {
    const result = evaluateEntry({ configuredLabel: configured ? 'ready-for-agent' : undefined, listed, facts });
    return result.authorized ? [] : result.holds;
  };
  assert.deepEqual(holds(observed(), false), [
    {
      code: 'REPOSITORY_NOT_CONFIGURED',
      nextStep: 'Only explicitly configured repositories authorize entry; add the repository to the configuration and restart if intended.',
    },
  ]);
  assert.deepEqual(holds({ kind: 'unavailable', code: 'GITHUB_QUERY_FAILED', nextStep: 'Retry later.' }), [
    {
      code: 'TICKET_READ_UNAVAILABLE',
      observedCode: 'GITHUB_QUERY_FAILED',
      nextStep: 'The current Ticket state could not be observed (GITHUB_QUERY_FAILED); this does not prove absence. Retry later.',
    },
  ]);
  assert.deepEqual(holds(observed({ ticket: { ...listed, issueId: 7002 }, pullRequest: true, state: 'closed', labels: [{ id: 1, name: 'other' }] })), [
    {
      code: 'TICKET_IDENTITY_MISMATCH',
      nextStep:
        'The re-read issue does not carry the listed qualified identity (transfer/renumbering?); operator must inspect it on GitHub. Nothing was admitted.',
    },
    { code: 'TICKET_IS_PULL_REQUEST', nextStep: 'Pull requests are never Tickets; remove the label from the pull request.' },
    { code: 'TICKET_NOT_OPEN', nextStep: 'Only open issues authorize entry; reopen the issue if work is intended.' },
    { code: 'LABEL_NOT_PRESENT', nextStep: 'Apply the configured label "ready-for-agent" to authorize entry.' },
  ]);
});

test('any part of the qualified identity that differs holds entry; a repository name differing only in case does not', () => {
  const codes = (ticket: object) => {
    const result = evaluateEntry({ configuredLabel: 'ready-for-agent', listed, facts: observed({ ticket: { ...listed, ...ticket } }) });
    return result.authorized ? [] : result.holds.map(hold => hold.code);
  };
  assert.deepEqual(codes({ repositoryId: 4 }), ['TICKET_IDENTITY_MISMATCH']);
  assert.deepEqual(codes({ issueId: 7002 }), ['TICKET_IDENTITY_MISMATCH']);
  assert.deepEqual(codes({ repository: 'acme/other' }), ['TICKET_IDENTITY_MISMATCH']);
  assert.deepEqual(codes({ repository: 'ACME/Project' }), []);
});

test('the label that authorizes entry is the configured one, whatever other labels come first', () => {
  assert.deepEqual(
    evaluateEntry({
      configuredLabel: 'ready-for-agent',
      listed,
      facts: observed({
        labels: [
          { id: 1, name: 'bug' },
          { id: 55, name: 'ready-for-agent' },
        ],
      }),
    }),
    {
      authorized: true,
      label: { id: 55, name: 'ready-for-agent' },
    },
  );
});

test('a foreign pull request hold lists each foreign pull request and says exactly what the operator may do', () => {
  const pr = {
    pullRequestId: 1,
    number: 9,
    url: 'u',
    state: 'closed' as const,
    merged: true,
    headRef: 'feature',
    headRepositoryId: 3,
    association: ['closing-reference'],
  };
  assert.deepEqual(evaluatePublication({ facts: { kind: 'observed', repositoryId: 3, candidates: [pr] }, ownBranches: [] }), {
    clear: false,
    holds: [
      {
        code: 'FOREIGN_PULL_REQUEST',
        pullRequests: [{ pullRequestId: 1, number: 9, url: 'u', state: 'closed', merged: true, association: ['closing-reference'] }],
        nextStep:
          "A pull request that is not the Factory's own claims this Ticket (a closing keyword in its title or body, or a link in Development), so the Ticket is not admitted. " +
          'Close each claiming pull request without merging it, or take its claim away on GitHub: edit the closing keyword out of its title or body, or unlink it from Development. ' +
          "A merged one is a person's decision: close the Ticket if it resolved it, or take the claim away. " +
          'Polling then admits the Ticket.',
      },
    ],
  });
  assert.deepEqual(evaluatePublication({ facts: { kind: 'unavailable', code: 'INCOMPLETE_GITHUB_QUERY', waitSeconds: 5, nextStep: 'x' }, ownBranches: [] }), {
    clear: false,
    holds: [
      {
        code: 'PUBLICATION_UNKNOWN',
        observedCode: 'INCOMPLETE_GITHUB_QUERY',
        waitSeconds: 5,
        nextStep: 'Associated pull requests could not be observed (INCOMPLETE_GITHUB_QUERY); this does not prove absence. x',
      },
    ],
  });
});

const claimHold = (...pulls: ReturnType<typeof foreignPull>[]): Hold => {
  const result = evaluatePublication({ facts: { kind: 'observed', repositoryId: 3, candidates: pulls }, ownBranches: [] });
  if (result.clear) throw new Error('no hold');
  return result.holds[0]!;
};

test('a refused admission tells the reason, each claiming pull request with its link, and the act that lifts it', () => {
  const hold = claimHold(foreignPull({ number: 43, state: 'closed', merged: true }), foreignPull({ number: 41 }));
  const notice = refusalNotice({ holds: [hold], label: 'ready-for-agent' });
  assert.deepEqual(notice, {
    key: 'FOREIGN_PULL_REQUEST:41,43',
    body: [
      '**Software Factory notice**',
      '',
      'The label `ready-for-agent` is on this issue, but the Software Factory did not admit it:',
      '',
      '- pull request #41 (open): https://github.com/acme/project/pull/41',
      '- pull request #43 (merged): https://github.com/acme/project/pull/43',
      '',
      'Who resolves it: you, on GitHub.',
      '',
      hold.nextStep,
      '',
      'Keep the label on the issue. The Software Factory reads it again on each pass and admits the issue once no pull request claims it.',
    ].join('\n'),
  });
});

test('a refusal is the same reason while the same pull requests hold it, and another one when they change', () => {
  const key = (...numbers: number[]) => refusalNotice({ holds: [claimHold(...numbers.map(number => foreignPull({ number })))], label: 'x' })!.key;
  assert.equal(key(7, 3), key(3, 7), 'the order the pull requests are read in is not a reason');
  assert.notEqual(key(3), key(3, 7));
  assert.notEqual(key(3), key(7));
});

test('only a refusal a person lifts on GitHub is told: an unreadable association, the pause and the configuration are not', () => {
  const unreadable = evaluatePublication({ facts: { kind: 'unavailable', code: 'INCOMPLETE_GITHUB_QUERY', nextStep: 'x' }, ownBranches: [] });
  assert.equal(unreadable.clear, false);
  const holds: Hold[] = [
    ...(unreadable.clear ? [] : unreadable.holds),
    { code: 'GLOBAL_PAUSE', nextStep: 'p' },
    { code: 'SOURCE_DISCOVERY_DISABLED', nextStep: 's' },
    { code: 'ADMISSION_SUSPENDED_BY_TRIAGE', nextStep: 't' },
  ];
  for (const hold of holds) assert.equal(refusalNotice({ holds: [hold], label: 'x' }), null, hold.code);
  assert.equal(refusalNotice({ holds: [], label: 'x' }), null);
  assert.equal(
    refusalNotice({ holds: [...holds, claimHold(foreignPull())], label: 'x' })?.key,
    'FOREIGN_PULL_REQUEST:9',
    'a told refusal beside the others is still told',
  );
});

test('a label with a backtick is told with the backtick as an apostrophe, so it cannot close the inline code', () => {
  const notice = refusalNotice({ holds: [claimHold(foreignPull())], label: 'ready`agent' });
  assert.match(notice!.body, /The label `ready'agent` is on this issue/);
});

test('a refusal is told only when the claiming pull requests are listed under the claim reason', () => {
  const listed = claimHold(foreignPull()).pullRequests!;
  const untold: Hold[] = [
    { code: 'FOREIGN_PULL_REQUEST', nextStep: 'n' },
    { code: 'FOREIGN_PULL_REQUEST', nextStep: 'n', pullRequests: [] },
    { code: 'PREDECESSOR_PULL_REQUEST_OPEN', nextStep: 'n', pullRequests: listed },
  ];
  for (const hold of untold) {
    assert.equal(refusalNotice({ holds: [hold], label: 'x' }), null);
    assert.deepEqual(refusalVerdict({ outcome: 'held', holds: [hold] }, 'x'), { kind: 'gone' });
  }
});

test('a round that read some of what holds the Ticket but not all of it decides nothing about its refusal', () => {
  const holds: Hold[] = [
    { code: 'LABEL_NOT_PRESENT', nextStep: 'n' },
    { code: 'PUBLICATION_UNKNOWN', nextStep: 'n' },
  ];
  assert.deepEqual(refusalVerdict({ outcome: 'held', holds }, 'x'), { kind: 'undecided' });
});

test('a round says a refusal stands when it holds the Ticket for a told reason, and gone when it reads the Ticket without one', () => {
  const hold = claimHold(foreignPull({ number: 41 }));
  const refused = refusalVerdict({ outcome: 'held', holds: [hold] }, 'ready-for-agent');
  assert.equal(refused.kind, 'refused');
  assert.deepEqual(refused.kind === 'refused' && refused.notice, refusalNotice({ holds: [hold], label: 'ready-for-agent' }));
  for (const outcome of ['admitted', 'existing'] as const) assert.deepEqual(refusalVerdict({ outcome }, 'x'), { kind: 'gone' }, outcome);
  for (const code of ['LABEL_NOT_PRESENT', 'TICKET_NOT_OPEN', 'TICKET_IS_PULL_REQUEST', 'TICKET_IDENTITY_MISMATCH', 'PREDECESSOR_PULL_REQUEST_OPEN'] as const)
    assert.deepEqual(refusalVerdict({ outcome: 'held', holds: [{ code, nextStep: 'n' }] }, 'x'), { kind: 'gone' }, code);
});

test('a round that did not read what holds the Ticket decides nothing about its refusal', () => {
  assert.deepEqual(refusalVerdict({ outcome: 'not-evaluated' }, 'x'), { kind: 'undecided' });
  for (const code of [
    'GLOBAL_PAUSE',
    'SOURCE_DISCOVERY_DISABLED',
    'ADMISSION_SUSPENDED_BY_TRIAGE',
    'TICKET_READ_UNAVAILABLE',
    'PUBLICATION_UNKNOWN',
    'DESTINATION_NOT_OBSERVED',
  ] as const)
    assert.deepEqual(refusalVerdict({ outcome: 'held', holds: [{ code, nextStep: 'n' }] }, 'x'), { kind: 'undecided' }, code);
});

test('a successful poll waits the interval whatever failures came before it', () => {
  assert.equal(pollDelaySeconds({ intervalSeconds: 60, outcome: 'observed', consecutiveFailures: 3 }), 60);
});

test('a Jira issue ID is only digits, without leading zero, from start to end', () => {
  const workId = '0b9c6a52-3d3e-4c8f-9a51-000000000001';
  for (const issueId of ['x1', '1x', '01', '1'.repeat(19)])
    assert.throws(() => workBranchName({ tracker: 'jira', issueId }, workId), /TICKET_ID_INVALID/, issueId);
});

test('the installation is paused by the Operator or by the application of a Factory definition', () => {
  assert.equal(installationPaused({ paused: false }), false);
  assert.equal(installationPaused({ paused: true }), true);
  assert.equal(installationPaused({ paused: false, factoryDefinitionPause: { commit: 'a'.repeat(40) } }), true);
});
