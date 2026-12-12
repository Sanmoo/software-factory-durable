import assert from 'node:assert/strict';
import { test } from 'node:test';
import { decideDiscovery, otherWorkCleanups, type PushActivity } from '../../src/control/rules/publication.js';
import type { PublicationView } from '../../src/control/types.js';
import { app, expectOf, main, observed, type Side } from './publication-discovery-fixture.js';

// Rule level (R): the Cleanup of a Delivered Work deletes that Work's own branch, and GitHub's push activity names the Factory App for it (the
// App of Control and the App of the guest are the same). Another Work's publication window is not the guest's effect just because of that:
// what Control's own Cleanup recorded explains the deletion — the resource `remote-branch:<branch>` of that Work at exactly the merged own
// pull request head, with a `removed` attempt. No I/O: the other Works' records are plain data.
const a: Side = { workId: '2dd8c691-0000-4000-8000-000000000815', ticket: 815, branch: 'factory/815-2dd8c691', head: '3'.repeat(40), pull: 141 };
const b: Side = { workId: 'f4f421b6-0000-4000-8000-000000000138', ticket: 138, branch: 'factory/138-f4f421b6', head: 'c'.repeat(40), pull: 137 };
const c: Side = { workId: '9e0b1c34-0000-4000-8000-000000000900', ticket: 900, branch: 'factory/900-9e0b1c34', head: 'f'.repeat(40), pull: 901 };
/** The snapshot of Work A's request, taken while Work B's branch was still there at its merged own pull request head. */
const snapshot = { ...main, [`refs/heads/${b.branch}`]: b.head };
/** The read after Work B's Cleanup deleted its branch: the ref is gone from the listing. */
const deleted = { ...main, [`refs/heads/${a.branch}`]: a.head };
/** GitHub's push activity of that ref: the Factory App deleted it from its merged head to the zero tip (the App of Control and of the guest). */
const appDeletion: Record<string, PushActivity> = {
  [`refs/heads/${b.branch}`]: {
    state: 'complete',
    entries: [{ before: b.head, after: '0'.repeat(40), type: 'delete', actor: { login: app.login, id: app.id }, at: 'x' }],
    truncated: false,
  },
};
const unreadable: Record<string, PushActivity> = { [`refs/heads/${b.branch}`]: { state: 'unknown', code: 'GITHUB_QUERY_FAILED' } };
/** Another Work's Cleanup as Control records it: its own branch resource, at the merged head of the delivery that made it Delivered. */
const cleanupOf = (outcome: string | null, headSha: string | null = b.head) => ({
  branch: b.branch,
  headSha,
  outcome: (outcome ?? 'other') as 'removed' | 'intended' | 'other',
});
const decide = (input: {
  refs?: Record<string, string>;
  activity?: Record<string, PushActivity>;
  cleanups?: ReturnType<typeof cleanupOf>[];
  before?: Record<string, string>;
}) =>
  decideDiscovery({
    expect: expectOf(a),
    attempted: true,
    refsBefore: input.before ?? snapshot,
    cleanups: input.cleanups ?? [cleanupOf('removed')],
    observation: observed(a, input.refs ?? deleted, input.activity ?? appDeletion),
  });
const outcome = (decision: { outcome: string; reasons: string[] }) => [decision.outcome, decision.reasons];

test("the deletion another Work's own Cleanup recorded is not the guest's effect", () => {
  // The `removed` result at exactly the merged own pull request head explains the deletion, although the App deleted it on GitHub's account.
  assert.deepEqual(outcome(decide({})), ['linked', []]);
  // GitHub's account of the ref is not required: the record Control wrote is the evidence.
  assert.deepEqual(outcome(decide({ activity: unreadable })), ['linked', []], 'a truncated or unknown activity does not bring the block back');
  assert.deepEqual(
    outcome(decide({ activity: { [`refs/heads/${b.branch}`]: { state: 'complete', entries: [], truncated: false } } })),
    ['linked', []],
    'the deletion is explained even when the activity is complete and names nobody',
  );
});

test('a deletion no recorded Cleanup explains keeps blocking', () => {
  const blocking = (input: Parameters<typeof decide>[0]) => outcome(decide(input));
  assert.deepEqual(blocking({ cleanups: [] }), ['blocked', [`UNEXPECTED_REF_CHANGE:refs/heads/${b.branch}`]], 'no registered cleanup');
  assert.deepEqual(
    blocking({ activity: unreadable, cleanups: [] }),
    ['blocked', [`UNEXPECTED_REF_CHANGE:refs/heads/${b.branch}`]],
    'an unread activity counts',
  );
  assert.deepEqual(blocking({ cleanups: [cleanupOf('absent')] }), ['blocked', [`UNEXPECTED_REF_CHANGE:refs/heads/${b.branch}`]], 'the branch was already gone');
  assert.deepEqual(blocking({ cleanups: [cleanupOf('failed')] }), ['blocked', [`UNEXPECTED_REF_CHANGE:refs/heads/${b.branch}`]], 'the cleanup failed');
  assert.deepEqual(blocking({ cleanups: [cleanupOf('kept')] }), ['blocked', [`UNEXPECTED_REF_CHANGE:refs/heads/${b.branch}`]], 'the cleanup kept the branch');
  assert.deepEqual(blocking({ cleanups: [cleanupOf(null)] }), ['blocked', [`UNEXPECTED_REF_CHANGE:refs/heads/${b.branch}`]], 'no attempt recorded');
  assert.deepEqual(
    blocking({ cleanups: [cleanupOf('removed', 'd'.repeat(40))] }),
    ['blocked', [`UNEXPECTED_REF_CHANGE:refs/heads/${b.branch}`]],
    'deleted at another commit than the one the Cleanup deletes the branch at',
  );
  assert.deepEqual(
    blocking({ cleanups: [cleanupOf('removed', null)] }),
    ['blocked', [`UNEXPECTED_REF_CHANGE:refs/heads/${b.branch}`]],
    'no merged own pull request head: the Work was never Delivered, so its branch is never cleaned',
  );
  assert.deepEqual(
    blocking({ cleanups: [cleanupOf('removed'), { ...cleanupOf('removed'), branch: 'factory/900-unrelated' }] }),
    ['linked', []],
    'the entry of another branch explains nothing and hides nothing',
  );
  assert.deepEqual(
    blocking({ cleanups: [{ ...cleanupOf('removed'), branch: 'factory/900-unrelated' }] }),
    ['blocked', [`UNEXPECTED_REF_CHANGE:refs/heads/${b.branch}`]],
    'a Cleanup of another branch deleted nothing here, even at that same head',
  );
  // A registered cleanup of another Work's branch explains a DELETION only: a move to another tip is not what a Cleanup makes.
  assert.deepEqual(blocking({ refs: { ...main, [`refs/heads/${b.branch}`]: 'e'.repeat(40) } }), ['blocked', [`UNEXPECTED_REF_CHANGE:refs/heads/${b.branch}`]]);
  assert.deepEqual(
    blocking({ refs: { ...main, [`refs/heads/${b.branch}`]: b.head }, before: main }),
    ['blocked', [`UNEXPECTED_REF_CHANGE:refs/heads/${b.branch}`]],
    'created, not deleted',
  );
});

test('a Cleanup whose result is not recorded yet decides nothing, as a concurrent push whose gate has not confirmed it', () => {
  assert.deepEqual(outcome(decide({ cleanups: [cleanupOf('intended')] })), ['incomplete', [`CLEANUP_UNSETTLED:refs/heads/${b.branch}`]]);
  assert.deepEqual(
    outcome(decide({ cleanups: [cleanupOf('intended')], activity: unreadable })),
    ['incomplete', [`CLEANUP_UNSETTLED:refs/heads/${b.branch}`]],
    'nothing is decided on a read between the intent and its result',
  );
  assert.deepEqual(outcome(decide({ cleanups: [cleanupOf('removed')] })), ['linked', []], 'the result recorded, the next read decides');
  // Another real change is never held back by an unsettled cleanup.
  assert.deepEqual(outcome(decide({ cleanups: [cleanupOf('intended')], refs: { ...deleted, 'refs/tags/v9': a.head } })), [
    'blocked',
    [`UNEXPECTED_REF_CHANGE:refs/heads/${b.branch},refs/tags/v9`],
  ]);
  // An intent for a branch at another tip cannot be the deletion read now: it is judged by the activity, as any other change.
  assert.deepEqual(outcome(decide({ cleanups: [cleanupOf('intended', 'd'.repeat(40))] })), ['blocked', [`UNEXPECTED_REF_CHANGE:refs/heads/${b.branch}`]]);
  // Two works waited for at once are both named, in the order the refs are listed: the wait is read again on a later pass.
  const both = { ...snapshot, [`refs/heads/${c.branch}`]: c.head };
  assert.deepEqual(
    outcome(
      decide({
        before: both,
        cleanups: [cleanupOf('intended'), { branch: c.branch, headSha: c.head, outcome: 'intended' }],
      }),
    ),
    ['incomplete', [`CLEANUP_UNSETTLED:refs/heads/${b.branch},refs/heads/${c.branch}`]],
  );
});

// The facts the rule decides on are built from the listing of Works, as `otherPublications` and `otherWorkBranches` already are.
const listed = (side: Side, change: Record<string, unknown> = {}, repositoryId = 3) => ({
  work_id: side.workId,
  repository: { repositoryId },
  branch: side.branch,
  publication: { state: 'published', branch: side.branch, verified: { head: side.head } } as unknown as PublicationView,
  ...change,
});
const delivered = (side: Side, mergeHead: string | null, attempts: string[]) => ({
  result: 'delivered',
  delivery: { merge: mergeHead === null ? null : { headSha: mergeHead } },
  cleanup: { resources: [{ id: `remote-branch:${side.branch}`, kind: 'remote-branch', attempts: attempts.map(outcome => ({ outcome })) }] },
});
test('the cleaned branches are built from the listing of Works: branch, the merged head and the last recorded attempt', () => {
  const works = [listed(a, delivered(a, a.head, ['removed'])), listed(b, delivered(b, b.head, ['removed']))];
  assert.deepEqual(otherWorkCleanups(works, { workId: a.workId, repositoryId: 3 }), [{ branch: b.branch, headSha: b.head, outcome: 'removed' }]);
  const of = (items: ReturnType<typeof listed>[]) => otherWorkCleanups(items, { workId: a.workId, repositoryId: 3 });
  const cleanup = delivered(b, b.head, ['removed']).cleanup;
  assert.deepEqual(of([listed(a, delivered(a, a.head, ['removed']))]), [], 'the Work itself is not "another" Work');
  assert.deepEqual(of([listed(b, delivered(b, b.head, ['removed']), 99)]), [], 'another repository');
  assert.deepEqual(of([listed(b, { result: 'delivered' })]), [], 'no `remote-branch` resource: nothing was planned');
  assert.deepEqual(of([listed(b, delivered(b, b.head, ['removed', 'intended']))])[0]!.outcome, 'intended', 'the last attempt decides');
  assert.deepEqual(of([listed(b, delivered(b, b.head, ['intended', 'removed']))])[0]!.outcome, 'removed');
  assert.deepEqual(of([listed(b, delivered(b, b.head, ['removed', 'failed']))])[0]!.outcome, 'other', 'a later failed attempt explains nothing');
  assert.deepEqual(of([listed(b, delivered(b, b.head, []))])[0]!.outcome, 'other', 'no attempt yet');
  assert.deepEqual(of([listed(b, { result: 'cancelled', cleanup })]), [{ branch: b.branch, headSha: null, outcome: 'removed' }]);
  assert.deepEqual(
    of([listed(b, { ...delivered(b, b.head, ['removed']), result: 'cancelled' })]),
    [{ branch: b.branch, headSha: null, outcome: 'removed' }],
    'only a Delivered Work names the head of its own pull request',
  );
  assert.deepEqual(
    of([listed(b, { result: 'delivered', cleanup })]),
    [{ branch: b.branch, headSha: null, outcome: 'removed' }],
    'a delivery without a merge record names no head',
  );
  assert.deepEqual(
    of([listed(b, { result: 'delivered', delivery: { merge: null }, cleanup })]),
    [{ branch: b.branch, headSha: null, outcome: 'removed' }],
    'a merge without its head names none',
  );
  assert.deepEqual(
    of([
      listed(b, {
        ...delivered(b, b.head, ['removed']),
        cleanup: { resources: [{ id: 'remote-branch:factory/900-unrelated', kind: 'remote-branch', attempts: [{ outcome: 'removed' }] }] },
      }),
    ]),
    [],
    'a Cleanup resource of another branch says nothing about this branch',
  );
  // The assembled facts decide the case end to end at rule level: the Work A blocked by that deletion links on the next read.
  const decision = decideDiscovery({
    expect: expectOf(a),
    attempted: true,
    refsBefore: snapshot,
    cleanups: otherWorkCleanups(works, { workId: a.workId, repositoryId: 3 }),
    observation: observed(a, deleted, appDeletion),
  });
  assert.deepEqual(outcome(decision), ['linked', []]);
  assert.deepEqual(
    outcome(
      decideDiscovery({
        expect: expectOf(a),
        attempted: true,
        refsBefore: snapshot,
        cleanups: otherWorkCleanups([listed(a, delivered(a, a.head, ['removed'])), listed(b, delivered(b, b.head, []))], {
          workId: a.workId,
          repositoryId: 3,
        }),
        observation: observed(a, deleted, appDeletion),
      }),
    ),
    ['blocked', [`UNEXPECTED_REF_CHANGE:refs/heads/${b.branch}`]],
    'a Work whose Cleanup recorded no removal explains nothing',
  );
});
