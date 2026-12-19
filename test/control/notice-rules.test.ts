import assert from 'node:assert/strict';
import { test } from 'node:test';
import { impediment } from '../../src/control/rules/impediment-owner.js';
import { noticeDestination, noticesDue, type NoticeFacts } from '../../src/control/rules/notices.js';
import { blockedFailureImpediment, blockedStartImpediment, recoveryImpediment } from '../../src/control/rules/recovery.js';
import type { WorkEnvironment } from '../../src/control/types.js';
import type { NewCycleRefusalCode } from '../../src/control/rules/new-cycle.js';

const at = '2026-12-04T10:00:00.000Z';
const work = (facts: Partial<NoticeFacts> = {}): NoticeFacts => ({
  result: 'open',
  repository: { repository: 'acme/project', repositoryId: 1, base: 'main' },
  impediments: [],
  authorization: {
    source: 'github-rest',
    basis: { repositoryConfigured: true, issueState: 'open', label: { id: 5, name: 'ready-for-agent' } },
    publication: { observedAt: at, completeness: 'complete', associatedPullRequests: 0, limitations: [] },
    state: 'authorized',
    observedAt: at,
    tracking: 'labels',
  },
  execution: null,
  told: [],
  ...facts,
});
const notDeclared = impediment({ code: 'ENVIRONMENT_NOT_DECLARED', scope: 'work', since: at, nextStep: 'run `factory new`' });
const invalid = impediment({ code: 'ENVIRONMENT_DECLARATION_INVALID', scope: 'work', since: at, nextStep: 'run `factory new`' });
const baseChanged = impediment({ code: 'BASE_TARGET_CHANGED', scope: 'work', since: at, nextStep: 'run `factory resume`' });
const environment = (sha256: string): WorkEnvironment => ({
  state: 'invalid',
  commit: 'c'.repeat(40),
  sha256,
  errors: [
    { path: '.factory/setup.sh', message: 'a symlink; only regular files are allowed' },
    { path: '.factory/Dockerfile', message: 'required: a regular file describing the development environment the Work runs in' },
  ] as never,
  observedAt: at,
});
const operatorFooter = 'There is nothing to answer here. Removing the label `ready-for-agent` from this issue cancels the Work.';

test('a missing environment declaration is noticed to the developer with the commit on the base as the act', () => {
  const [notice, ...rest] = noticesDue(work({ impediments: [notDeclared], environment: { state: 'not-declared', commit: 'c', observedAt: at } }));
  assert.deepEqual(rest, []);
  assert.deepEqual(notice, {
    key: 'ENVIRONMENT_NOT_DECLARED',
    code: 'ENVIRONMENT_NOT_DECLARED',
    owner: 'developer',
    body: [
      '**Software Factory notice**',
      '',
      'This Work cannot start: `acme/project` has no `.factory/Dockerfile` on `main`.',
      '',
      'Who resolves it: you, on GitHub.',
      '',
      'Commit `.factory/Dockerfile` to `main`: a Dockerfile of the development environment the Work runs in; the files it COPYs go in .factory/ too. The Software Factory reads it again on each pass and starts the Work.',
    ].join('\n'),
  });
});

test('an invalid declaration is noticed with its errors; another content of the directory is another Notice', () => {
  const facts = work({ impediments: [invalid], environment: environment('s1') });
  const [notice] = noticesDue(facts);
  assert.equal(notice!.key, 'ENVIRONMENT_DECLARATION_INVALID:s1');
  assert.equal(notice!.owner, 'developer');
  assert.equal(
    notice!.body,
    [
      '**Software Factory notice**',
      '',
      'This Work cannot start: `.factory/` on `main` is invalid:',
      '',
      '```\n.factory/setup.sh: a symlink; only regular files are allowed\n.factory/Dockerfile: required: a regular file describing the development environment the Work runs in\n```',
      '',
      'Who resolves it: you, on GitHub.',
      '',
      'Commit a fix of `.factory/` to `main`. The Software Factory reads it again on each pass and starts the Work.',
    ].join('\n'),
  );
  assert.deepEqual(noticesDue({ ...facts, told: ['ENVIRONMENT_DECLARATION_INVALID:s1'] }), [], 'the same Impediment is never told again');
  assert.equal(
    noticesDue({ ...facts, environment: environment('s2'), told: ['ENVIRONMENT_DECLARATION_INVALID:s1'] })[0]!.key,
    'ENVIRONMENT_DECLARATION_INVALID:s2',
  );
});

test('a changed pull request base is noticed with restoring it as the act', () => {
  const change = { from: 'main', to: 'release', pullRequest: 7 };
  const [notice] = noticesDue(work({ impediments: [baseChanged], publication: { baseChange: change } }));
  assert.equal(notice!.key, 'BASE_TARGET_CHANGED:release');
  assert.equal(
    notice!.body,
    [
      '**Software Factory notice**',
      '',
      'The base of pull request #7 was changed from `main` to `release` outside the Software Factory; this Work does not continue on another base.',
      '',
      'Who resolves it: you, on GitHub.',
      '',
      'Change the base of pull request #7 back to `main`. The Software Factory reads it again on each pass and resumes the Work.',
    ].join('\n'),
  );
});

test('a changed pull request base gone from the repository is noticed with cancelling the Work as the act, never restoring it', () => {
  const change = { from: 'factory/3-base', to: 'main', pullRequest: 7, fromAbsent: true as const };
  const [notice] = noticesDue(work({ impediments: [baseChanged], publication: { baseChange: change } }));
  assert.equal(notice!.key, 'BASE_TARGET_CHANGED:main:FROM_ABSENT', 'another Notice than the one that asked to restore it');
  assert.equal(
    notice!.body,
    [
      '**Software Factory notice**',
      '',
      'The base of pull request #7 was changed from `factory/3-base` to `main` outside the Software Factory, and `factory/3-base` is no longer in the repository; this Work does not continue on another base.',
      '',
      'Who resolves it: you, on GitHub.',
      '',
      '`factory/3-base` cannot be restored as its base. Remove the label `ready-for-agent` from this issue to cancel this Work.',
    ].join('\n'),
  );
});

test("a Stacked Work whose Base's branch is gone without its merge is noticed once per block, with the four native acts", () => {
  const absent = impediment({ code: 'ORIGIN_BASE_ABSENT', scope: 'work', since: at, nextStep: '' });
  const facts = work({ impediments: [absent], baseAbsent: { branch: 'factory/2-b', base: '#2', since: at } });
  const [notice, ...rest] = noticesDue(facts);
  assert.deepEqual(rest, []);
  assert.deepEqual([notice!.key, notice!.code, notice!.owner], [`ORIGIN_BASE_ABSENT:factory/2-b:${at}`, 'ORIGIN_BASE_ABSENT', 'developer']);
  assert.equal(
    notice!.body,
    [
      '**Software Factory notice**',
      '',
      'This Work starts over `factory/2-b`, the branch of its Base #2, and that branch is no longer in the repository; #2 was not merged. This Work stopped: no new Execution starts.',
      '',
      'Who resolves it: you, on GitHub.',
      '',
      'Any of these lets it go on:',
      '',
      '1. change the Dependency of this issue to the Ticket of another Base, to start over that Base;',
      '2. remove the Dependency on #2, or close #2 as completed (on Jira, move it to Done), to start over the trunk;',
      '3. remove the label `ready-for-agent` from this issue to cancel this Work.',
      '4. push `factory/2-b` back to the repository.',
      '',
      'The Software Factory reads it again on each pass and resumes the Work.',
    ].join('\n'),
  );
  assert.deepEqual(noticesDue({ ...facts, told: [notice!.key] }), [], 'told once while the block lasts');
  assert.deepEqual(noticesDue(work({ impediments: [absent] })), [], 'nothing without the facts of the block');
  assert.match(noticesDue({ ...facts, ticket: { tracker: 'jira' } })[0]!.body, /Dependency of this Card/);
});

test('an installation failure is noticed as the operator’s, with removing the label as the way to give up', () => {
  const credential = blockedFailureImpediment('w', 'ref', 'ACTIVATE_CREDENTIAL_UNAVAILABLE', at, 'deterministic');
  const [notice] = noticesDue(work({ impediments: [credential], execution: { blockedRequest: { code: 'ACTIVATE_CREDENTIAL_UNAVAILABLE' } } }));
  assert.equal(notice!.key, 'RECOVERY_BLOCKED:ACTIVATE_CREDENTIAL_UNAVAILABLE');
  assert.equal(notice!.owner, 'operator');
  assert.equal(
    notice!.body,
    [
      '**Software Factory notice**',
      '',
      'This Work stopped: its Execution ended with `ACTIVATE_CREDENTIAL_UNAVAILABLE`, a failure of the Software Factory installation (its configuration, credentials or login) that trying again cannot fix.',
      '',
      'Who resolves it: the operator of the Software Factory installation.',
      '',
      'The operator fixes the installation; there is nothing to do on this Ticket.',
      '',
      operatorFooter,
    ].join('\n'),
  );

  const mismatch = blockedStartImpediment('w', 'START_ENVIRONMENT_CONFIGURATION_MISMATCH', null, at);
  const [refused] = noticesDue(
    work({ impediments: [mismatch], execution: { blockedStart: { code: 'START_ENVIRONMENT_CONFIGURATION_MISMATCH' }, blockedRequest: { code: 'X' } } }),
  );
  assert.equal(refused!.key, 'RECOVERY_BLOCKED:START_ENVIRONMENT_CONFIGURATION_MISMATCH');
  assert.match(refused!.body, /^This Work stopped: its start was refused with `START_ENVIRONMENT_CONFIGURATION_MISMATCH`, a failure/m);

  const [held] = noticesDue(work({ impediments: [credential], execution: { held: { code: 'WORKER_PROFILE_INVALID' } } }));
  assert.equal(held!.key, 'RECOVERY_BLOCKED:WORKER_PROFILE_INVALID');
  assert.match(held!.body, /its Execution ended with `WORKER_PROFILE_INVALID`/);

  const [unknown] = noticesDue(work({ impediments: [credential] }));
  assert.equal(unknown!.key, 'RECOVERY_BLOCKED');
  assert.match(unknown!.body, /^This Work stopped: its Execution ended, a failure/m);
});

test('a cessation the host did not confirm is noticed as the operator’s, once per evidence, with the restart as the act', () => {
  const ceased = (detail: string) => work({ impediments: [recoveryImpediment('RECOVERY_CESSATION_UNCONFIRMED', detail, at)] });
  const [notice, ...rest] = noticesDue(ceased('sandbox-stop:CESSATION_NOT_CONFIRMED'));
  assert.deepEqual(rest, []);
  assert.deepEqual(
    [notice!.key, notice!.code, notice!.owner],
    ['RECOVERY_CESSATION_UNCONFIRMED:sandbox-stop:CESSATION_NOT_CONFIRMED', 'RECOVERY_CESSATION_UNCONFIRMED', 'operator'],
  );
  assert.equal(
    notice!.body,
    [
      '**Software Factory notice**',
      '',
      "The host did not confirm that the processes of this Work's Execution ceased (`sandbox-stop:CESSATION_NOT_CONFIRMED`); its Slot is kept and no substitute starts.",
      '',
      'Who resolves it: the operator of the Software Factory installation.',
      '',
      'Inspect the environment (`factory show`) and stop what still runs on the host; then restart the controller (`factory run`, or its service): its boot observes the cessation again and releases the Slot.',
      '',
      operatorFooter,
    ].join('\n'),
  );
  assert.deepEqual(noticesDue({ ...ceased('sandbox-stop:CESSATION_NOT_CONFIRMED'), told: [notice!.key] }), [], 'the same evidence is never told again');
  assert.equal(
    noticesDue(ceased('preparation:runtime-inventory-unknown'))[0]!.key,
    'RECOVERY_CESSATION_UNCONFIRMED:preparation:runtime-inventory-unknown',
    'another evidence is another Notice',
  );
  // A Block recorded before the evidence was kept is told once, without it.
  const [unknown] = noticesDue(work({ impediments: [impediment({ code: 'RECOVERY_CESSATION_UNCONFIRMED', scope: 'work', since: at, nextStep: '' })] }));
  assert.equal(unknown!.key, 'RECOVERY_CESSATION_UNCONFIRMED');
  assert.match(unknown!.body, /The host did not confirm that the processes of this Work's Execution ceased; its Slot is kept/);
});

test('on a Jira Card the same Impediments are noticed with the same identity, without the title and with the label on the Card', () => {
  const credential = blockedFailureImpediment('w', 'ref', 'ACTIVATE_CREDENTIAL_UNAVAILABLE', at, 'deterministic');
  const onCard = (facts: Partial<NoticeFacts>) =>
    work({ ticket: { tracker: 'jira' }, authorization: { ...work().authorization, basis: { label: { name: 'factory-ready' } } } as never, ...facts });
  const github = noticesDue(work({ impediments: [credential], execution: { blockedRequest: { code: 'ACTIVATE_CREDENTIAL_UNAVAILABLE' } } }))[0]!;
  const [notice, ...rest] = noticesDue(onCard({ impediments: [credential], execution: { blockedRequest: { code: 'ACTIVATE_CREDENTIAL_UNAVAILABLE' } } }));
  assert.deepEqual(rest, []);
  assert.equal(notice!.key, github.key);
  assert.equal(
    notice!.body,
    github.body
      .replace('**Software Factory notice**\n\n', '')
      .replace(operatorFooter, 'There is nothing to answer here. Removing the label `factory-ready` from this Card cancels the Work.'),
  );
  const closedOnCard = onCard({
    result: 'closed-unmerged',
    impediments: [impediment({ code: 'PULL_REQUEST_CLOSED_UNMERGED', scope: 'work', since: at, nextStep: '' })],
    closure: { observedAt: at, pullRequest: 7 },
  });
  assert.deepEqual(
    noticesDue(closedOnCard).map(item => item.key),
    [`PULL_REQUEST_CLOSED_UNMERGED:${at}`],
    'a cycle closed with its pull request is told on the Card too',
  );
  // The label back on an ended cycle is told on the Card by its notices before admission.
  assert.deepEqual(noticesDue(onCard({ result: 'cancelled', newCycleRefusal: { codes: ['PREDECESSOR_PULL_REQUEST_OPEN'], since: at } })), []);
});

test('no Notice for a closed Work, a wait without owner, the pause, a Question, a stop of the developer’s or what the Factory recovers from', () => {
  const declared = { impediments: [notDeclared], environment: { state: 'not-declared' as const, commit: 'c', observedAt: at } };
  assert.deepEqual(noticesDue(work({ ...declared, result: 'cancelled' })), []);
  assert.deepEqual(noticesDue(work({ ...declared, result: 'closed-unmerged' })), []);
  const silent = [
    impediment({ code: 'DEPENDENCY_PENDING', scope: 'work', since: at, nextStep: '' }),
    impediment({ code: 'ENVIRONMENT_NOT_EVALUATED', scope: 'work', since: at, nextStep: '' }),
    impediment({ code: 'GLOBAL_PAUSE', scope: 'installation', nextStep: '' }),
    impediment({ code: 'EXECUTION_TIMEOUT', scope: 'work', since: at, nextStep: '' }),
    // Facts not there yet: the closure of the pull request, or the reasons of the publication block.
    impediment({ code: 'PULL_REQUEST_CLOSED_UNMERGED', scope: 'work', since: at, nextStep: '' }),
    impediment({ code: 'PUBLICATION_BLOCKED', scope: 'work', since: at, nextStep: '' }),
    // A blocked recovery the developer decides is asked by a Question, never noticed.
    blockedFailureImpediment('w', 'ref', 'BUILDER_FAILED', at, 'repeated'),
    { ...blockedFailureImpediment('w', 'ref', 'ACTIVATE_CREDENTIAL_UNAVAILABLE', at, 'deterministic'), questionId: 'q' },
  ];
  assert.deepEqual(noticesDue(work({ impediments: silent })), []);
  // The Impediment's facts are not there (a record read before them): nothing is told on a guess.
  assert.deepEqual(noticesDue(work({ impediments: [notDeclared, invalid, baseChanged] })), []);
});

test('two Impediments at once are two Notices; the same one recorded twice is one', () => {
  const due = noticesDue(
    work({
      impediments: [notDeclared, notDeclared, blockedStartImpediment('w', 'START_ENVIRONMENT_CONFIGURATION_MISMATCH', null, at)],
      environment: { state: 'not-declared', commit: 'c', observedAt: at },
      execution: { blockedStart: { code: 'START_ENVIRONMENT_CONFIGURATION_MISMATCH' } },
    }),
  );
  assert.deepEqual(
    due.map(item => item.key),
    ['ENVIRONMENT_NOT_DECLARED', 'RECOVERY_BLOCKED:START_ENVIRONMENT_CONFIGURATION_MISMATCH'],
  );
});

test('the label back on an ended cycle that cannot start another is noticed once per set of reasons, all of them together', () => {
  const refused = (codes: NewCycleRefusalCode[]) => work({ result: 'cancelled', newCycleRefusal: { codes, since: at } });
  const [notice, ...rest] = noticesDue(refused(['PREDECESSOR_PUBLICATION_NOT_RECONCILED', 'PREDECESSOR_CESSATION_UNCONFIRMED']));
  assert.deepEqual(rest, []);
  assert.deepEqual(notice, {
    key: 'NEW_CYCLE_REFUSED:PREDECESSOR_CESSATION_UNCONFIRMED:PREDECESSOR_PUBLICATION_NOT_RECONCILED',
    code: 'NEW_CYCLE_REFUSED',
    owner: 'developer',
    body: [
      '**Software Factory notice**',
      '',
      'The label `ready-for-agent` is back on this issue, but a new cycle cannot start yet:',
      '',
      '- The publication of the previous cycle is not reconciled yet.',
      '- The activity of the previous cycle has not been confirmed stopped yet.',
      '',
      'Keep the label on the issue. The Software Factory reads it again on each pass and starts the new cycle once nothing of the previous one is left.',
    ].join('\n'),
  });
  assert.deepEqual(noticesDue({ ...refused(['PREDECESSOR_CESSATION_UNCONFIRMED']), told: [notice!.key] }).length, 1, 'another set is another Notice');
  assert.deepEqual(noticesDue({ ...refused(['PREDECESSOR_PUBLICATION_NOT_RECONCILED', 'PREDECESSOR_CESSATION_UNCONFIRMED']), told: [notice!.key] }), []);
  assert.deepEqual(noticesDue(work({ result: 'delivered', newCycleRefusal: null })), []);
  assert.deepEqual(noticesDue({ ...refused(['PREDECESSOR_PULL_REQUEST_OPEN']), result: 'open' }), [], 'an open cycle owns its label');
  assert.match(noticesDue(refused(['PREDECESSOR_PULL_REQUEST_OPEN']))[0]!.body, /\n- The pull request of the previous cycle may still be open: close it\.\n/);
});

test('a Work cancelled because its Ticket has sub-issues is noticed once: the Factory works on the sub-issues, not on the Ticket', () => {
  const withdrawn = (codes: string[]) =>
    work({
      result: 'cancelled',
      cancellation: { request_id: 'ticket-withdrawn-w1' },
      authorization: { ...work().authorization, state: 'withdrawn', withdrawal: { observedAt: at, codes, reads: 2 } },
    });
  const [notice, ...rest] = noticesDue(withdrawn(['TICKET_HAS_SUB_ISSUES']));
  assert.deepEqual(rest, []);
  assert.deepEqual(notice, {
    key: 'TICKET_HAS_SUB_ISSUES',
    code: 'TICKET_HAS_SUB_ISSUES',
    owner: 'developer',
    body: [
      '**Software Factory notice**',
      '',
      'The Software Factory cancelled its Work on this issue: the issue has sub-issues. Nothing on GitHub was undone (branch, pull request).',
      '',
      'Who resolves it: you, on GitHub.',
      '',
      'Put the label `ready-for-agent` on the sub-issues to be worked on; the Software Factory took it off this issue. ' +
        'If this issue is meant to be worked on as a whole, unlink every sub-issue and put the label `ready-for-agent` back on it.',
    ].join('\n'),
  });
  assert.deepEqual(noticesDue({ ...withdrawn(['TICKET_HAS_SUB_ISSUES']), told: [notice!.key] }), [], 'told once');
  assert.deepEqual(noticesDue(withdrawn(['LABEL_NOT_PRESENT'])), [], 'a label taken off is not noticed');
  assert.deepEqual(
    noticesDue({ ...withdrawn(['TICKET_HAS_SUB_ISSUES']), cancellation: { request_id: 'operator-1' } }),
    [],
    "the operator's cancellation is not noticed, whatever a read counted before it",
  );
  assert.deepEqual(noticesDue({ ...withdrawn(['TICKET_HAS_SUB_ISSUES']), result: 'open' }), [], 'an open cycle is not cancelled yet');
  assert.deepEqual(noticesDue({ ...withdrawn(['TICKET_HAS_SUB_ISSUES']), result: 'delivered' }), [], 'a delivered cycle was not cancelled');
  const { withdrawal: _, ...unexplained } = withdrawn([]).authorization as { withdrawal?: unknown };
  assert.deepEqual(
    noticesDue({ ...withdrawn([]), authorization: unexplained as never }),
    [],
    'a withdrawal that recorded no reasons is not one for sub-issues',
  );
  const unlabelled = { ...withdrawn(['TICKET_HAS_SUB_ISSUES']).authorization, basis: { repositoryConfigured: true, issueState: 'open' } } as never;
  assert.match(
    noticesDue({ ...withdrawn(['TICKET_HAS_SUB_ISSUES']), authorization: unlabelled })[0]!.body,
    /\nPut the admission label on the sub-issues to be worked on; .* put the admission label back on it\.$/,
    'without a known label, the admission label',
  );
});

const closed = impediment({ code: 'PULL_REQUEST_CLOSED_UNMERGED', scope: 'work', since: at, nextStep: 'run `factory reopen`' });
const closure = { observedAt: at, pullRequest: 7 };

test('a pull request closed without merge is noticed with reopening it as the act; each closure is its own Notice, and nothing else of the closed cycle is told', () => {
  const facts = work({
    result: 'closed-unmerged',
    impediments: [closed, notDeclared],
    closure,
    environment: { state: 'not-declared', commit: 'c', observedAt: at },
  });
  const [notice, ...rest] = noticesDue(facts);
  assert.deepEqual(rest, []);
  assert.equal(notice!.key, `PULL_REQUEST_CLOSED_UNMERGED:${at}`);
  assert.equal(
    notice!.body,
    [
      '**Software Factory notice**',
      '',
      'Pull request #7 of this Work was closed without being merged; the Work stopped.',
      '',
      'Who resolves it: you, on GitHub.',
      '',
      'Reopen pull request #7 to continue. The Software Factory reads it again on each pass and resumes the Work.',
    ].join('\n'),
  );
  const later = { ...closure, observedAt: '2026-12-05T10:00:00.000Z' };
  assert.equal(noticesDue({ ...facts, closure: later, told: [notice!.key] })[0]!.key, `PULL_REQUEST_CLOSED_UNMERGED:${later.observedAt}`);
});

test('a publication blocked by a pull request or a branch the Factory does not explain is noticed with what to correct on GitHub', () => {
  const blocked = impediment({ code: 'PUBLICATION_BLOCKED', scope: 'work', since: at, nextStep: '' });
  const reasons = ['UNKNOWN_PULL_REQUEST:4,5', 'UNEXPECTED_REF_CHANGE:refs/heads/x'];
  const [notice] = noticesDue(work({ impediments: [blocked], publication: { state: 'blocked', reasons, marker: 'factory-work: w' } }));
  assert.equal(notice!.key, 'PUBLICATION_BLOCKED:UNKNOWN_PULL_REQUEST:4,5:UNEXPECTED_REF_CHANGE:refs/heads/x');
  assert.equal(
    notice!.body,
    [
      '**Software Factory notice**',
      '',
      'The publication of this Work could not be decided:',
      '',
      "- pull request #4, #5 is linked to this issue, but is not this Work's own;",
      '- `refs/heads/x` changed while it was publishing, and nothing of the Software Factory explains it.',
      '',
      'Who resolves it: you, on GitHub.',
      '',
      "If pull request #4, #5 is this Work's own, correct the marker line of its body to exactly `factory-work: w`; otherwise close it. " +
        "Put the changed branches back as they were (delete the ones created), unless they are another Work's of the Software Factory. " +
        'The Software Factory reads it again on each pass and resumes the Work.',
    ].join('\n'),
  );
  // Any other reason is decided by a Question about the stop.
  const other = { state: 'blocked', reasons: ['PULL_REQUEST_NOT_DRAFT', ...reasons] };
  assert.deepEqual(noticesDue(work({ impediments: [blocked], publication: other })), []);
});

test('a lost human commit the Factory cannot fetch is noticed on the pull request, naming the commit, with pushing it again as the act; also for a Jira Card', () => {
  const blocked = impediment({ code: 'PUBLICATION_BLOCKED', scope: 'work', since: at, nextStep: '' });
  const lost = '1'.repeat(40);
  const facts = { impediments: [blocked], publication: { state: 'blocked', reasons: [`HUMAN_COMMIT_UNFETCHABLE:${lost}`], marker: 'factory-work: w' } };
  const [notice, ...rest] = noticesDue(work(facts));
  assert.deepEqual(rest, []);
  assert.deepEqual([notice!.key, notice!.onPullRequest], [`PUBLICATION_BLOCKED:HUMAN_COMMIT_UNFETCHABLE:${lost}`, true]);
  assert.equal(
    notice!.body,
    [
      '**Software Factory notice**',
      '',
      `The Software Factory lost the commit \`${lost}\` of this pull request, pushed by someone else (its own head no longer contains it), and ` +
        'cannot fetch it by its SHA to incorporate it again. This Work stopped: nothing is published until that commit is back.',
      '',
      'Who resolves it: you, on GitHub.',
      '',
      `Push the commit \`${lost}\` to the branch of this pull request again. The Software Factory reads it again on each pass and incorporates it, ` +
        'keeping it in the pull request.',
    ].join('\n'),
  );
  // A Jira Work is told on the same GitHub pull request, with the same text.
  const jira = { ticket: { tracker: 'jira' as const }, authorization: { ...work().authorization, basis: { label: { name: 'factory-ready' } } } as never };
  assert.deepEqual(noticesDue(work({ ...facts, ...jira })), [notice]);
  // Other blocks are told on the Ticket, as before.
  const other = noticesDue(work({ impediments: [blocked], publication: { state: 'blocked', reasons: ['UNKNOWN_PULL_REQUEST:4'], marker: 'factory-work: w' } }));
  assert.equal(other[0]!.onPullRequest, undefined);
  const second = '2'.repeat(40);
  const both = noticesDue(
    work({
      impediments: [blocked],
      publication: { ...facts.publication, reasons: [`HUMAN_COMMIT_UNFETCHABLE:${lost}`, `HUMAN_COMMIT_UNFETCHABLE:${second}`] },
    }),
  );
  assert.match(both[0]!.body, new RegExp(`Push the commit \`${lost}\`, \`${second}\` to the branch`), 'every lost commit is named');
  assert.deepEqual(noticesDue(work({ ...facts, publication: { ...facts.publication, state: 'diverged' } })), [], 'only a blocked publication is told');
});

test('an invalid declaration lists at most its first eight errors', () => {
  const errors = Array.from({ length: 9 }, (_, index) => ({ path: `p${index}`, message: 'bad' }));
  const [notice] = noticesDue(work({ impediments: [invalid], environment: { ...environment('s1'), errors } as never }));
  assert.match(notice!.body, /```\np0: bad\n(p\d: bad\n){6}p7: bad\n```/);
  assert.doesNotMatch(notice!.body, /p8/);
});

test('a publication blocked only by pull requests, or only by branches, tells and asks for that alone', () => {
  const blocked = impediment({ code: 'PUBLICATION_BLOCKED', scope: 'work', since: at, nextStep: '' });
  const body = (publication: NoticeFacts['publication']) => noticesDue(work({ impediments: [blocked], publication }))[0]?.body;
  const footer = 'The Software Factory reads it again on each pass and resumes the Work.';
  const cases: [string, NoticeFacts['publication'], string, string][] = [
    [
      'pull requests, with backticks of the marker shown as quotes',
      { state: 'blocked', reasons: ['UNKNOWN_PULL_REQUEST:4'], marker: 'factory-work: `w`' },
      "- pull request #4 is linked to this issue, but is not this Work's own;",
      "If pull request #4 is this Work's own, correct the marker line of its body to exactly `factory-work: 'w'`; otherwise close it. " + footer,
    ],
    [
      'pull requests, without a marker',
      { state: 'blocked', reasons: ['UNKNOWN_PULL_REQUEST:4'] },
      "- pull request #4 is linked to this issue, but is not this Work's own;",
      "If pull request #4 is this Work's own, correct the marker line of its body to exactly ``; otherwise close it. " + footer,
    ],
    [
      'branches',
      { state: 'blocked', reasons: ['UNEXPECTED_REF_CHANGE:refs/heads/x,refs/heads/y'] },
      '- `refs/heads/x`, `refs/heads/y` changed while it was publishing, and nothing of the Software Factory explains it.',
      "Put the changed branches back as they were (delete the ones created), unless they are another Work's of the Software Factory. " + footer,
    ],
  ];
  for (const [name, publication, happened, act] of cases)
    assert.equal(
      body(publication),
      [
        '**Software Factory notice**',
        '',
        'The publication of this Work could not be decided:',
        '',
        happened,
        '',
        'Who resolves it: you, on GitHub.',
        '',
        act,
      ].join('\n'),
      name,
    );
  assert.equal(body({ state: 'published', reasons: ['UNKNOWN_PULL_REQUEST:4'] }), undefined, 'a publication no longer blocked tells nothing');
});

test('a blocked recovery whose Execution facts name no failure is noticed by its code alone', () => {
  const credential = blockedFailureImpediment('w', 'ref', 'ACTIVATE_CREDENTIAL_UNAVAILABLE', at, 'deterministic');
  const [notice] = noticesDue(work({ impediments: [credential], execution: {} }));
  assert.equal(notice!.key, 'RECOVERY_BLOCKED');
});

test("an operator's Notice names the admission label as the way to give up when the label is not known", () => {
  const credential = blockedFailureImpediment('w', 'ref', 'ACTIVATE_CREDENTIAL_UNAVAILABLE', at, 'deterministic');
  const [notice] = noticesDue(
    work({
      impediments: [credential],
      execution: { blockedRequest: { code: 'ACTIVATE_CREDENTIAL_UNAVAILABLE' } },
      authorization: { ...work().authorization, basis: { project: 'P' } } as never,
    }),
  );
  assert.match(notice!.body, /\nThere is nothing to answer here\. Removing the admission label from this issue cancels the Work\.$/);
});

test('the label back on a delivered cycle is noticed too, naming the admission label when the label is not known', () => {
  const delivered = work({
    result: 'delivered',
    newCycleRefusal: { codes: ['PREDECESSOR_PULL_REQUEST_OPEN'], since: at },
    authorization: { ...work().authorization, basis: { project: 'P' } } as never,
  });
  const [notice, ...rest] = noticesDue(delivered);
  assert.deepEqual(rest, []);
  assert.equal(notice!.key, 'NEW_CYCLE_REFUSED:PREDECESSOR_PULL_REQUEST_OPEN');
  assert.match(notice!.body, /^The admission label is back on this issue, but a new cycle cannot start yet:$/m);
});

// The GitHub conversation a Notice of a Work is published on: its Ticket issue, or its own pull request when the Notice is told there.
const destinationTicket = {
  tracker: 'github' as const,
  repository: 'acme/project',
  repositoryId: 3,
  issueId: 7003,
  nodeId: 'I_node3',
  number: 3,
  url: 'https://github.com/acme/project/issues/3',
};
const destinationPull = { pullRequestId: 9004, nodeId: 'PR_node4', number: 4, url: 'https://github.com/acme/project/pull/4' };
const destinationWork = (facts: { ticket?: unknown; pullRequest?: typeof destinationPull | null }) =>
  ({
    ticket: facts.ticket ?? destinationTicket,
    repository: { repository: 'acme/project', repositoryId: 3, base: 'main' },
    publication: { pullRequest: facts.pullRequest ?? null },
  }) as unknown as Parameters<typeof noticeDestination>[0];
const pullConversation = {
  tracker: 'github',
  repository: 'acme/project',
  repositoryId: 3,
  issueId: 9004,
  nodeId: 'PR_node4',
  number: 4,
  url: 'https://github.com/acme/project/pull/4',
};

test("a Notice told on the pull request goes to the Work's own pull request conversation, for a GitHub and a Jira Work alike; any other to the Work's Ticket, a Jira Card too", () => {
  const jira = { tracker: 'jira', siteId: 's', issueId: '10001', key: 'PAG-1', url: 'https://acme.atlassian.net/browse/PAG-1' };
  assert.deepEqual(noticeDestination(destinationWork({ pullRequest: destinationPull }), { onPullRequest: true }), pullConversation);
  assert.deepEqual(noticeDestination(destinationWork({ ticket: jira, pullRequest: destinationPull }), { onPullRequest: true }), pullConversation);
  assert.equal(noticeDestination(destinationWork({}), { onPullRequest: true }), null, 'no pull request yet: nothing to post on');
  const { publication: _, ...unpublished } = destinationWork({}) as unknown as Record<string, unknown>;
  const neverPublished = unpublished as unknown as Parameters<typeof noticeDestination>[0];
  assert.equal(noticeDestination(neverPublished, { onPullRequest: true }), null, 'no publication at all: nothing to post on');
  assert.deepEqual(noticeDestination(destinationWork({ pullRequest: destinationPull }), {}), destinationTicket);
  assert.deepEqual(noticeDestination(destinationWork({ ticket: jira, pullRequest: destinationPull }), {}), jira, "a Jira Work's Notice goes on its Card");
});

test('a Stacked Work in STACK_TRUNK_CONFLICT is told on its pull request, once per Base, that the Factory resolves it after the Base merge; also for a Jira Card', () => {
  const trunkConflict = { code: 'STACK_TRUNK_CONFLICT' as const, baseHead: 'd'.repeat(40), head: 'e'.repeat(40), since: at, nextStep: '' };
  const stack = { base: 'w-base', ticket: '#1', basePullRequest: 7, trunkConflict };
  const [notice, ...rest] = noticesDue(work({ stack }));
  assert.deepEqual(rest, []);
  assert.deepEqual([notice!.key, notice!.code, notice!.owner, notice!.onPullRequest], ['STACK_TRUNK_CONFLICT:w-base', 'STACK_TRUNK_CONFLICT', 'none', true]);
  assert.equal(
    notice!.body,
    [
      '**Software Factory notice**',
      '',
      'GitHub shows this pull request as conflicting, but the conflict is only with the trunk: the pull request already contains the head of ' +
        'its Base, pull request #7 (#1), and GitHub computes the conflict of a stacked pull request against the trunk.',
      '',
      'Nobody needs to resolve it by hand: the Software Factory resolves it after pull request #7 is merged. Meanwhile this pull request can be ' +
        'reviewed; GitHub keeps it from being merged while the conflict lasts.',
    ].join('\n'),
  );
  // Told once while it is stacked on that Base, whatever its heads; nothing without the state.
  assert.deepEqual(noticesDue(work({ stack: { ...stack, trunkConflict: { ...trunkConflict, head: 'f'.repeat(40) } }, told: [notice!.key] })), []);
  assert.deepEqual(noticesDue(work({ stack: { ...stack, trunkConflict: null } })), []);
  assert.deepEqual(noticesDue(work({ result: 'closed-unmerged', stack })), []);
  // A Base that names no Ticket is told the same, without the parenthesis.
  const withoutTicket = { base: stack.base, basePullRequest: stack.basePullRequest, trunkConflict: stack.trunkConflict };
  assert.equal(
    noticesDue(work({ stack: withoutTicket }))[0]!.body,
    [
      '**Software Factory notice**',
      '',
      'GitHub shows this pull request as conflicting, but the conflict is only with the trunk: the pull request already contains the head of ' +
        'its Base, pull request #7, and GitHub computes the conflict of a stacked pull request against the trunk.',
      '',
      'Nobody needs to resolve it by hand: the Software Factory resolves it after pull request #7 is merged. Meanwhile this pull request can be ' +
        'reviewed; GitHub keeps it from being merged while the conflict lasts.',
    ].join('\n'),
  );
  // A Jira Work is told on the same GitHub pull request, with the same text.
  const jira = { ticket: { tracker: 'jira' as const }, authorization: { ...work().authorization, basis: { label: { name: 'factory-ready' } } } as never };
  assert.deepEqual(noticesDue(work({ stack, ...jira })), [notice]);
});

test('a Stacked Work in STACK_OWN_TRUNK_CONFLICT is told on its pull request, once per head, that the conflict is its own and the Factory updates the bottom with the trunk', () => {
  const ownHead = 'e'.repeat(40);
  const conflict = {
    code: 'STACK_OWN_TRUNK_CONFLICT' as const,
    baseHead: 'd'.repeat(40),
    head: ownHead,
    since: at,
    nextStep: '',
    bottomBranch: 'factory/1-a',
  };
  const stack = { base: 'w-base', ticket: '#1', basePullRequest: 7, trunkConflict: conflict };
  const [notice, ...rest] = noticesDue(work({ stack }));
  assert.deepEqual(rest, []);
  assert.deepEqual(
    [notice!.key, notice!.code, notice!.owner, notice!.onPullRequest],
    [`STACK_OWN_TRUNK_CONFLICT:${ownHead}`, 'STACK_OWN_TRUNK_CONFLICT', 'none', true],
  );
  assert.equal(
    notice!.body,
    [
      '**Software Factory notice**',
      '',
      'GitHub shows this pull request as conflicting, and the conflict is its own: the pull request already contains the head of its Base, ' +
        'pull request #7 (#1), and the Base does not conflict with the trunk.',
      '',
      'Nobody needs to resolve it by hand: the Software Factory updates the bottom `factory/1-a` of the stack with the trunk and repairs in ' +
        'cascade until this pull request stops conflicting. Until then it is not Ready for human review, and GitHub keeps it from being ' +
        'merged while the conflict lasts.',
    ].join('\n'),
  );
  // Told once per head of the pull request: the same head is not told again, another head is.
  assert.deepEqual(noticesDue(work({ stack, told: [notice!.key] })), []);
  const moved = noticesDue(work({ stack: { ...stack, trunkConflict: { ...conflict, head: 'f'.repeat(40) } }, told: [notice!.key] }));
  assert.deepEqual([moved.length, moved[0]!.key], [1, `STACK_OWN_TRUNK_CONFLICT:${'f'.repeat(40)}`]);
  assert.deepEqual(noticesDue(work({ result: 'closed-unmerged', stack })), []);
  // A Base that names no Ticket is told the same, without the parenthesis.
  const withoutTicket = { base: stack.base, basePullRequest: stack.basePullRequest, trunkConflict: conflict };
  assert.match(noticesDue(work({ stack: withoutTicket }))[0]!.body, /its Base, pull request #7, and the Base does not conflict/);
});

test('a pull request that conflicts with its base in a repository that accepts only rebase, with a commit someone else pushed, tells the developer to rebase, once per head', () => {
  const head = 'e'.repeat(40);
  const human = '1'.repeat(40);
  const rebaseOnly = { state: 'complete' as const, value: ['rebase' as const] };
  const latest = (extra: object = {}) =>
    ({ conflict: 'conflict', acceptedMergeMethods: rebaseOnly, pullRequest: { headSha: head, baseRef: 'main' }, ...extra }) as never;
  const divergence = { current: human, state: 'resolved' } as never;
  const publication = { state: 'published', branch: 'factory/3-abc', divergences: [divergence], reconciliation: null };
  const [notice, ...rest] = noticesDue(work({ checks: { latest: latest() }, publication }));
  assert.deepEqual(rest, []);
  assert.deepEqual(
    [notice!.key, notice!.code, notice!.owner, notice!.onPullRequest],
    [`HUMAN_COMMIT_REBASE_REQUIRED:${head}`, 'HUMAN_COMMIT_REBASE_REQUIRED', 'developer', true],
  );
  assert.equal(
    notice!.body,
    [
      '**Software Factory notice**',
      '',
      `This pull request conflicts with its base \`main\`, and its branch holds a commit someone else pushed (\`${human}\`). The repository ` +
        'accepts only rebase merges, and the Software Factory never rewrites a commit someone else pushed: it does not repair this conflict, ' +
        'and the Work waits.',
      '',
      'Who resolves it: you, on GitHub.',
      '',
      'Rebase the branch `factory/3-abc` onto `main` and force-push it. The Software Factory reads it again on each pass, incorporates the ' +
        'rebased branch and continues the Work.',
    ].join('\n'),
  );
  // Told once per head; gone with any of its three facts.
  assert.deepEqual(noticesDue(work({ checks: { latest: latest() }, publication, told: [notice!.key] })), []);
  assert.deepEqual(noticesDue(work({ checks: { latest: latest({ conflict: 'unknown' }) }, publication })), [], 'no confirmed conflict');
  assert.deepEqual(noticesDue(work({ checks: { latest: latest({ conflict: 'none' }) }, publication })), [], 'the conflict ended');
  const both = { state: 'complete' as const, value: ['merge' as const, 'rebase' as const] };
  assert.deepEqual(noticesDue(work({ checks: { latest: latest({ acceptedMergeMethods: both }) }, publication })), [], 'a merge commit integrates it');
  assert.deepEqual(noticesDue(work({ checks: { latest: latest() }, publication: { ...publication, divergences: [] } })), [], 'no human commit: a Repair');
  assert.deepEqual(noticesDue(work({ checks: null, publication })), []);
  assert.deepEqual(noticesDue(work({ result: 'closed-unmerged', checks: { latest: latest() }, publication })), []);
});
