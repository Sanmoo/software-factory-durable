import assert from 'node:assert/strict';
import { test } from 'node:test';
import { judgeTestCost, parseTestCostTolerance } from '../../scripts/test-runner/test-cost.ts';

const tests = ['test/a.test.ts', 'test/b.test.ts', 'test/slow.test.ts'];
const exists = (file: string) => tests.includes(file);
const tolerated = (file: string, seconds: number) => ({ file, seconds, reason: 'r' });

test('a test file measured over the 15 s ceiling and not tolerated fails, naming the file and its time', () => {
  const result = judgeTestCost({ 'test/a.test.ts': 15_000, 'test/slow.test.ts': 15_100 }, [], exists);
  assert.deepEqual(result.findings, [{ rule: 'test-cost:over-ceiling', location: 'test/slow.test.ts: 15.1 s, over the 15 s ceiling and not tolerated' }]);
  assert.deepEqual(result.section, [
    'validation cost: test files over the 15 s ceiling (nightly times)',
    '  new test/slow.test.ts: measured 15.1 s, recorded -',
  ]);
});

test('a tolerated file passes up to 120% of its recorded time and fails past it', () => {
  const at = (ms: number) => judgeTestCost({ 'test/slow.test.ts': ms }, [tolerated('test/slow.test.ts', 20)], exists);
  const worse19 = at(23_800);
  assert.deepEqual(worse19.findings, []);
  assert.deepEqual(worse19.section.slice(1), ['  tolerated test/slow.test.ts: measured 23.8 s, recorded 20.0 s']);
  const worse21 = at(24_200);
  assert.deepEqual(worse21.findings, [{ rule: 'test-cost:worsened', location: 'test/slow.test.ts: 24.2 s, over 120% of the recorded 20.0 s' }]);
  assert.deepEqual(worse21.section.slice(1), ['  worsened test/slow.test.ts: measured 24.2 s, recorded 20.0 s']);
});

test('a tolerated file at or under the ceiling fails asking to remove its entry', () => {
  const result = judgeTestCost({ 'test/slow.test.ts': 15_000 }, [tolerated('test/slow.test.ts', 20)], exists);
  assert.deepEqual(result.findings, [
    { rule: 'test-cost:under-ceiling', location: 'test/slow.test.ts: 15.0 s, not over the 15 s ceiling now; remove its entry' },
  ]);
  assert.deepEqual(result.section.slice(1), ['  must leave test/slow.test.ts: measured 15.0 s, recorded 20.0 s']);
});

test('an entry for a test file that no longer exists fails; an existing one not measured tonight is only reported', () => {
  const result = judgeTestCost({}, [tolerated('test/gone.test.ts', 30), tolerated('test/slow.test.ts', 20)], exists);
  assert.deepEqual(result.findings, [{ rule: 'test-cost:missing-file', location: 'test/gone.test.ts: no such test file; remove its entry' }]);
  assert.deepEqual(result.section.slice(1), [
    '  must leave test/gone.test.ts: measured -, recorded 30.0 s',
    '  not measured test/slow.test.ts: measured -, recorded 20.0 s',
  ]);
});

test('the tolerance list needs file, recorded seconds and a reason per entry, each file once', () => {
  assert.deepEqual(parseTestCostTolerance({ schemaVersion: 1, entries: [tolerated('test/a.test.ts', 16)] }), [tolerated('test/a.test.ts', 16)]);
  assert.throws(
    () => parseTestCostTolerance({ schemaVersion: 1, entries: [{ file: 'test/a.test.ts', seconds: 16, reason: ' ' }] }),
    /TEST_COST_POLICY_INVALID/,
  );
  assert.throws(() => parseTestCostTolerance({ schemaVersion: 1, entries: [tolerated('test/a.test.ts', 16), tolerated('test/a.test.ts', 17)] }), /duplicate/);
  assert.throws(() => parseTestCostTolerance({ entries: [] }), /TEST_COST_POLICY_INVALID/);
});
