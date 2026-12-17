// Pure reading of a publication discovery's GitHub payloads into facts (no request).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  associationOf,
  baseProtectionOf,
  branchCandidatesOf,
  classicSources,
  comparedTips,
  comparisonOf,
  pullRequestRulesets,
  rulesetSources,
  validCorrelation,
  type Pull,
} from '../../src/code-repository/publication-facts.js';

const head = 'd'.repeat(40);
const bot = { id: 41898282, login: 'factory-app[bot]', type: 'Bot' };
const pull = (number: number, fields: Partial<Pull> = {}): Pull => ({
  id: 9000 + number,
  node_id: `PR_${number}`,
  number,
  html_url: `https://github.com/acme/project/pull/${number}`,
  state: 'open',
  draft: false,
  head: { ref: `human/${number}`, sha: head, repo: { id: 3 } },
  base: { ref: 'main' },
  user: { id: 7, login: 'ana', type: 'User' },
  ...fields,
});
const reference = (event: string, number: number | null, url = `https://github.com/acme/project/pull/${number}`) => ({
  event,
  ...(number === null ? {} : { source: { issue: { number, html_url: url, pull_request: {} } } }),
});
const associated = (timeline: unknown[], pulls: Pull[], knownBranches: string[] = []) =>
  associationOf('acme/project', 3, timeline as Parameters<typeof associationOf>[2], pulls, 3, knownBranches);
const numbers = (publication: ReturnType<typeof associated>) =>
  publication.completeness === 'complete' ? publication.candidates.map(item => [item.number, item.association]) : publication.code;

test('closing keywords of this repository’s issue associate a linked pull request; a mention, another issue or another repository do not', () => {
  const pulls = [
    pull(4, { body: 'Closes #3' }),
    pull(5, { title: 'fixes: acme/project#3' }),
    pull(6, { body: 'Resolved https://github.com/acme/project/issues/3.' }),
    pull(7, { body: 'See #3' }),
    pull(8, { body: 'Closes #30' }),
    pull(9, { body: 'Closes other/repo#3' }),
    pull(10, { body: 'closes https://github.com/acme/project/issues/3/x' }),
    pull(11, { body: 'preclose #3' }),
    pull(12, { body: 'FIX #3' }),
  ];
  const read = associated(
    pulls.map(item => reference('cross-referenced', item.number)),
    pulls,
  );
  assert.ok(read.completeness === 'complete');
  assert.deepEqual(
    read.candidates.filter(item => item.association.includes('closing-reference')).map(item => [item.number, item.association]),
    [4, 5, 6, 12].map(number => [number, ['closing-reference', 'cross-reference']]),
  );
});

test('a closing keyword counts only on a pull request the timeline links or a known branch holds', () => {
  const own = { ref: 'factory/3-x', sha: head, repo: { id: 3 } };
  assert.deepEqual(numbers(associated([], [pull(4, { title: 'Closes #3' }), pull(5, { body: 'Closes #3' })])), [], 'not linked: not associated');
  assert.deepEqual(numbers(associated([], [pull(6, { body: 'Closes #3', head: own })], ['factory/3-x'])), [[6, ['closing-reference', 'known-branch']]]);
});

test('timeline cross-references and Development links of own pull requests associate; a disconnect removes only the link', () => {
  const pulls = [pull(4), pull(5), pull(6), pull(7, { head: { ref: 'factory/3-x', sha: head, repo: { id: 3 } }, user: bot })];
  assert.deepEqual(
    numbers(
      associated(
        [
          reference('cross-referenced', 4),
          reference('connected', 5),
          reference('connected', 6),
          reference('disconnected', 6),
          reference('cross-referenced', 9, 'https://github.com/other/repo/pull/9'),
          reference('labeled', 4),
          { event: 'cross-referenced', source: { issue: { number: 8, html_url: 'https://github.com/acme/project/issues/8' } } },
        ],
        pulls,
        ['factory/3-x'],
      ),
    ),
    [
      [4, ['cross-reference']],
      [5, ['development-link']],
      [7, ['known-branch']],
    ],
  );
  assert.deepEqual(numbers(associated([reference('connected', 4)], [pull(4, { body: 'closes #3' })])), [[4, ['closing-reference', 'development-link']]]);
});

test('a known branch associates only a pull request whose head is in this repository', () => {
  const own = { ref: 'factory/3-x', sha: head, repo: { id: 3 } };
  assert.deepEqual(
    numbers(
      associated([], [pull(4, { head: own }), pull(5, { head: { ...own, repo: { id: 99 } } }), pull(6, { head: { ...own, repo: null } })], ['factory/3-x']),
    ),
    [[4, ['known-branch']]],
  );
});

test('an unidentified Development link or a linked pull request that was not read makes the association incomplete', () => {
  assert.equal(numbers(associated([reference('connected', null)], [])), 'ASSOCIATION_UNIDENTIFIED');
  assert.deepEqual(numbers(associated([reference('connected', null), reference('disconnected', null)], [])), [], 'a disconnected unidentified link');
  assert.equal(numbers(associated([reference('cross-referenced', 4)], [])), 'ASSOCIATED_PULL_REQUEST_NOT_READ');
});

test('a candidate carries the facts Control recognises its own publication by, with a bounded body', () => {
  const read = associated(
    [reference('cross-referenced', 4)],
    [pull(4, { body: `Closes #3 ${'x'.repeat(70000)}`, draft: true, merged_at: '2026-11-14T12:00:00Z', state: 'closed', user: bot })],
  );
  assert.ok(read.completeness === 'complete');
  const { body, ...facts } = read.candidates[0]!;
  assert.equal(body!.length, 65536);
  assert.deepEqual(facts, {
    pullRequestId: 9004,
    nodeId: 'PR_4',
    number: 4,
    url: 'https://github.com/acme/project/pull/4',
    state: 'closed',
    merged: true,
    headRef: 'human/4',
    headRepositoryId: 3,
    author: { id: 41898282, login: 'factory-app[bot]', type: 'Bot' },
    association: ['closing-reference', 'cross-reference'],
    headSha: head,
    baseRef: 'main',
    draft: true,
  });
  assert.equal(
    (associated([reference('cross-referenced', 4)], [pull(4, { body: null, title: 'Closes #3' })]) as { candidates: { body: unknown }[] }).candidates[0]!.body,
    null,
  );
});

test('a branch-only read reports every pull request of each known branch in this repository, by number', () => {
  const own = { ref: 'factory/jira-81017-0b9c6a52', sha: head, repo: { id: 3 } };
  const candidates = branchCandidatesOf(
    [own.ref, own.ref, 'factory/none'],
    [pull(6, { head: own, user: bot }), pull(4, { head: own, user: bot }), pull(5, { head: { ...own, repo: { id: 99 } } }), pull(7)],
    3,
  );
  assert.deepEqual(Object.keys(candidates), [own.ref, 'factory/none']);
  assert.deepEqual(
    candidates[own.ref]!.map(item => [item.number, item.association]),
    [
      [4, ['known-branch']],
      [6, ['known-branch']],
    ],
  );
  assert.deepEqual(candidates['factory/none'], []);
});

test('a correlation names an issue or a known branch, and only positive issue numbers', () => {
  assert.equal(validCorrelation([3], []), true);
  assert.equal(validCorrelation([], ['factory/jira-1']), true);
  assert.equal(validCorrelation([], []), false);
  assert.equal(validCorrelation([3, 0], ['b']), false);
  assert.equal(validCorrelation([-1], []), false);
  assert.equal(validCorrelation([1.5], []), false);
});

test('the base requires pull requests only through an active ruleset the App can never bypass, or classic reviews without App bypass', () => {
  assert.deepEqual(
    pullRequestRulesets([
      { type: 'pull_request', ruleset_id: 7 },
      { type: 'deletion', ruleset_id: 7 },
      { type: 'pull_request', ruleset_id: 7 },
      { type: 'pull_request' },
      { type: 'required_status_checks', ruleset_id: 8 },
      { type: 'pull_request', ruleset_id: 9 },
    ]),
    [7, 9],
  );
  assert.equal(pullRequestRulesets(Array.from({ length: 12 }, (_, i) => ({ type: 'pull_request', ruleset_id: i + 1 })))?.length, 10, 'at most 10 rulesets');
  assert.equal(pullRequestRulesets([{ type: 1 }]), null);
  const ruleset = (id: number, enforcement: string, bypass?: string) => [id, { id, enforcement, current_user_can_bypass: bypass }] as [number, unknown];
  // The read's composition: every ruleset and the classic protection must be valid before the sources decide.
  const protectionOf = (rulesets: [number, unknown][], classic: unknown) => {
    const sources = [...rulesets.map(([id, raw]) => rulesetSources(id, raw)), classicSources(classic)];
    return sources.every(source => source !== null) ? baseProtectionOf(sources.flat()) : null;
  };
  assert.deepEqual(protectionOf([ruleset(7, 'active', 'never')], null), { state: 'pull-request-required', sources: ['ruleset:7'] });
  for (const bypassable of [ruleset(7, 'active', 'always'), ruleset(7, 'active', 'pull_requests_only'), ruleset(7, 'active'), ruleset(7, 'evaluate', 'never')])
    assert.deepEqual(protectionOf([bypassable], null), { state: 'not-required', reason: 'NO_PULL_REQUEST_RULE_WITHOUT_APP_BYPASS' });
  assert.deepEqual(protectionOf([], { required_pull_request_reviews: { required_approving_review_count: 1 } }), {
    state: 'pull-request-required',
    sources: ['classic'],
  });
  assert.deepEqual(protectionOf([ruleset(7, 'active', 'never')], { required_pull_request_reviews: { bypass_pull_request_allowances: { apps: [] } } }), {
    state: 'pull-request-required',
    sources: ['ruleset:7', 'classic'],
  });
  assert.equal(
    protectionOf([], { required_pull_request_reviews: { bypass_pull_request_allowances: { apps: [{ slug: 'factory-app' }] } } })?.state,
    'not-required',
  );
  assert.equal(protectionOf([], { required_status_checks: {} })?.state, 'not-required', 'classic protection without required reviews');
  assert.equal(protectionOf([[7, { id: 8, enforcement: 'active' }]], null), null, 'another ruleset than the one read');
  assert.equal(protectionOf([], { required_pull_request_reviews: 'x' }), null);
});

test('a comparison reports commits oldest first with their subject, the files, and whether GitHub has more', () => {
  const commit = (n: number, author: { login: string; id: number } | null = null) => ({
    sha: String(n % 10).repeat(40),
    author,
    commit: { author: n === 1 ? null : { name: `Person ${n}` }, message: `Subject ${n}\n\nbody` },
  });
  const body = (commits: unknown[], files: unknown[] | undefined, total = commits.length) => ({
    status: 'ahead',
    ahead_by: total,
    behind_by: 0,
    total_commits: total,
    commits,
    ...(files ? { files } : {}),
  });
  assert.deepEqual(comparisonOf(head, 'e'.repeat(40), body([commit(2, { login: 'operator-one', id: 77 }), commit(1)], [{ filename: 'docs/a.md' }])), {
    state: 'complete',
    from: head,
    to: 'e'.repeat(40),
    status: 'ahead',
    aheadBy: 2,
    behindBy: 0,
    files: ['docs/a.md'],
    truncated: false,
    commits: [
      { sha: '2'.repeat(40), author: { login: 'operator-one', id: 77 }, authorName: 'Person 2', subject: 'Subject 2' },
      { sha: '1'.repeat(40), author: null, authorName: null, subject: 'Subject 1' },
    ],
  });
  assert.deepEqual((comparisonOf(head, head, body([], undefined)) as { files: string[] }).files, []);
  const many = comparisonOf(
    head,
    head,
    body(
      Array.from({ length: 60 }, (_, i) => commit(i + 2)),
      undefined,
    ),
  );
  assert.deepEqual([many?.state === 'complete' && many.commits.length, many?.state === 'complete' && many.truncated], [50, true]);
  assert.equal(
    (comparisonOf(head, head, body([commit(2)], undefined, 3)) as { truncated: boolean }).truncated,
    true,
    'GitHub listed fewer commits than it counts',
  );
  const files = comparisonOf(
    head,
    head,
    body(
      [],
      Array.from({ length: 101 }, (_, i) => ({ filename: `f${i}` })),
    ),
  );
  assert.deepEqual([files?.state === 'complete' && files.files.length, files?.state === 'complete' && files.truncated], [100, true]);
  const long = comparisonOf(head, head, body([{ ...commit(2), commit: { message: 'x'.repeat(300) } }], undefined));
  assert.equal(long?.state === 'complete' && long.commits[0]!.subject.length, 200);
  assert.equal(comparisonOf(head, head, { status: 'ahead' }), null);
  // A commit with more than one parent is a merge commit; one parent, or none listed, is not.
  const parents = (n: number) => Array.from({ length: n }, (_, i) => ({ sha: String(i).repeat(40) }));
  const merges = comparisonOf(
    head,
    head,
    body([{ ...commit(2), parents: parents(2) }, { ...commit(3), parents: parents(1) }, commit(4), { ...commit(5), parents: parents(3) }], undefined),
  );
  assert.deepEqual(merges?.state === 'complete' && merges.commits.map(item => [item.sha[0], item.merge]), [
    ['2', true],
    ['3', undefined],
    ['4', undefined],
    ['5', true],
  ]);
  assert.equal(comparisonOf(head, head, body([{ ...commit(2), parents: 'x' }], undefined)), null);
});

test('a comparison is read only from a well-formed expected tip that differs from the present tip of the own branch', () => {
  const present = { state: 'present' as const, sha: 'e'.repeat(40) };
  assert.deepEqual(comparedTips(head, present), { from: head, to: 'e'.repeat(40) });
  assert.equal(comparedTips('e'.repeat(40), present), null, 'nothing to compare when the tip is the expectation');
  assert.equal(comparedTips(undefined, present), null);
  assert.equal(comparedTips('D'.repeat(40), present), null);
  assert.equal(comparedTips(head, { state: 'absent' }), null);
  assert.equal(comparedTips(head, undefined), null);
});
