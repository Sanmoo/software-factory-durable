import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ChannelReport } from '../../src/contracts/index.js';
import {
  asksChannelReport,
  channelLossRecorded,
  channelLossReason,
  failureCodeAfter,
  indeterminateEffectsLimit,
  mergeEffects,
} from '../../src/control/rules/channel-report.js';
import { classifyInterruption } from '../../src/control/rules/recovery.js';

// v2 ticket 11 (V2-21), pure rules: what Control keeps of a sandbox's channel report.
const effect = (callId: string): ChannelReport['indeterminateEffects'][number] => ({
  at: '2026-11-21T10:00:00.000Z',
  executionId: 'as-the-sandbox-said',
  invocationId: 'i-1',
  role: 'builder',
  tool: 'bash',
  callId,
  description: 'mvn deploy',
  outcome: 'orphan-ended',
});
const context = { executionId: 'execution-1', boot: 'boot-1', recordedAt: '2026-11-21T10:05:00.000Z' };

test('effects are recorded once per call and boot, under the Execution Control read the report for', () => {
  const first = mergeEffects([], { indeterminateEffects: [effect('a')], unrecoverable: null }, context);
  assert.deepEqual(first, [{ ...effect('a'), executionId: 'execution-1', boot: 'boot-1', recordedAt: '2026-11-21T10:05:00.000Z' }]);
  const again = mergeEffects(
    first,
    { indeterminateEffects: [effect('a'), effect('b')], unrecoverable: null },
    { ...context, recordedAt: '2026-11-21T10:09:00.000Z' },
  );
  assert.deepEqual(
    again.map(item => [item.callId, item.recordedAt]),
    [
      ['a', '2026-11-21T10:05:00.000Z'],
      ['b', '2026-11-21T10:09:00.000Z'],
    ],
  );
  // The same call id on another boot of the Execution is another call.
  assert.equal(mergeEffects(again, { indeterminateEffects: [effect('a')], unrecoverable: null }, { ...context, boot: 'boot-2' }).length, 3);
});

test('the record is bounded and keeps the earliest effects', () => {
  const many = { indeterminateEffects: Array.from({ length: indeterminateEffectsLimit + 5 }, (_, index) => effect(`call-${index}`)), unrecoverable: null };
  const merged = mergeEffects([], many, context);
  assert.equal(merged.length, 64);
  assert.deepEqual([merged[0]!.callId, merged.at(-1)!.callId], ['call-0', 'call-63']);
});

test('only a channel that reached its reconnection limit renames a failure; that failure is transient (Operator decision 6) and names the loss it causes', () => {
  const unrecoverable = { at: '2026-11-21T10:01:00.000Z', attempts: 5 };
  assert.equal(failureCodeAfter('WORKER_INTERRUPTED', null), 'WORKER_INTERRUPTED');
  assert.equal(failureCodeAfter('WORKER_INTERRUPTED', { indeterminateEffects: [effect('a')], unrecoverable: null }), 'WORKER_INTERRUPTED');
  assert.equal(failureCodeAfter('WORKER_INTERRUPTED', { indeterminateEffects: [], unrecoverable }), 'SANDBOX_CHANNEL_UNRECOVERABLE');
  assert.deepEqual(classifyInterruption('SANDBOX_CHANNEL_UNRECOVERABLE'), { kind: 'recoverable' });
  assert.equal(
    channelLossReason(unrecoverable),
    'SANDBOX_CHANNEL_UNRECOVERABLE: the tool channel could not be re-established in 5 attempts with the environment alive; Control ended the boot',
  );
});

test('the loss of a channel that could not be recovered says what the Factory found in the workspace, within the bound of a reason', () => {
  const unrecoverable = { at: '2026-11-21T10:01:00.000Z', attempts: 5 };
  const base = channelLossReason(unrecoverable);
  assert.equal(channelLossReason(unrecoverable, null), base);
  assert.equal(
    channelLossReason(unrecoverable, "the Factory's checkpoint saved the workspace as abc"),
    `${base}; the Factory's checkpoint saved the workspace as abc`,
  );
  assert.equal(channelLossReason(unrecoverable, 'x'.repeat(900)).length, 512);
  assert.ok(channelLossReason(unrecoverable, 'x'.repeat(900)).startsWith(`${base}; xxx`));
});

test('only a sandbox that declares channel recovery is asked for a report', () => {
  assert.equal(asksChannelReport({ channelRecovery: true }), true);
  for (const capabilities of [{ channelRecovery: false }, {}, undefined]) assert.equal(asksChannelReport(capabilities), false, JSON.stringify(capabilities));
});

test('an unrecoverable channel is a recorded loss only without a persistent disk: with one, the workspace survives the boot', () => {
  const unrecoverable = { at: '2026-11-21T10:01:00.000Z', attempts: 5 };
  assert.equal(channelLossRecorded({ persistentDisk: false }, unrecoverable), true);
  assert.equal(channelLossRecorded({ persistentDisk: true }, unrecoverable), false);
  assert.equal(channelLossRecorded(undefined, unrecoverable), false);
  assert.equal(channelLossRecorded({ persistentDisk: false }, null), false);
});
