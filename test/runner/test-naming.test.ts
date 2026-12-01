import assert from 'node:assert/strict';
import { test } from 'node:test';
import { judgeTestNames, parseTestNamingTolerance } from '../../scripts/test-runner/test-naming.ts';

test('a new test file named after a ticket, a review or a proof is refused, naming the file and the reason', () => {
  const findings = judgeTestNames(
    [
      'test/entrypoints/ghchecks34-qualification.test.ts',
      'test/control/forget31.test.ts',
      'test/workers/review-fixes.test.ts',
      'test/runner/crasha34.test.mjs',
    ],
    [],
  );
  assert.deepEqual(findings, [
    {
      rule: 'test-naming:ticket',
      location: 'test/entrypoints/ghchecks34-qualification.test.ts: ghchecks34 carries a ticket number; name the file after the behavior or module it proves',
    },
    {
      rule: 'test-naming:qualification',
      location:
        'test/entrypoints/ghchecks34-qualification.test.ts: the -qualification suffix names a proof; name the file after the behavior or module it proves',
    },
    {
      rule: 'test-naming:ticket',
      location: 'test/control/forget31.test.ts: forget31 carries a ticket number; name the file after the behavior or module it proves',
    },
    {
      rule: 'test-naming:review',
      location: 'test/workers/review-fixes.test.ts: the review prefix names a review; name the file after the behavior or module it proves',
    },
    {
      rule: 'test-naming:ticket',
      location: 'test/runner/crasha34.test.mjs: crasha34 carries a ticket number; name the file after the behavior or module it proves',
    },
  ]);
});

test('a file named after a behavior or module passes, versioned modules and the Reviewers included', () => {
  assert.deepEqual(
    judgeTestNames(
      [
        'test/runner/test-cost.test.ts',
        'test/workers/skill-pack-v10.test.ts',
        'test/workers/reviewer-budget.test.ts',
        'test/entrypoints/qualification-matrix.test.ts',
      ],
      [],
    ),
    [],
  );
});

test('files that are not test files are not judged: the existing qualification recipes stay out', () => {
  assert.deepEqual(judgeTestNames(['test/entrypoints/question10-qualification.ts', 'src/control/review12.ts'], []), []);
});

test('a tolerated existing file passes; an entry whose file no longer exists fails asking for its removal', () => {
  const tolerated = parseTestNamingTolerance({ schemaVersion: 1, files: ['test/control/forget31.test.ts', 'test/control/renamed41.test.ts'] });
  assert.deepEqual(judgeTestNames(['test/control/forget31.test.ts'], tolerated), [
    { rule: 'test-naming:missing-file', location: 'test/control/renamed41.test.ts: no such test file; remove its entry' },
  ]);
});

test('the tolerance list must be versioned, a list of paths, without duplicates', () => {
  assert.throws(() => parseTestNamingTolerance({ files: [] }), /TEST_NAMING_POLICY_INVALID/);
  assert.throws(() => parseTestNamingTolerance({ schemaVersion: 1, files: [1] }), /TEST_NAMING_POLICY_INVALID/);
  assert.throws(() => parseTestNamingTolerance({ schemaVersion: 1, files: ['a.test.ts', 'a.test.ts'] }), /duplicate/);
});
