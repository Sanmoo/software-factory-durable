import assert from 'node:assert/strict';
import { test } from 'node:test';
import { unsettledExecutions } from '../../src/control/rules/quiescence.js';

test('an Execution reserved, started or held is unsettled; one never started or cleanly ended is not', () => {
  assert.deepEqual(
    unsettledExecutions([
      { execution: { executionId: 'reserved', state: 'reserved' } },
      { execution: { executionId: 'started', state: 'started' } },
      { execution: { executionId: 'held', state: 'held' } },
      { execution: { executionId: 'ended', state: 'ended', slot: { held: false }, end: { cessation: 'confirmed' } } },
      { execution: { executionId: 'other', state: 'queued' } },
      { execution: null },
      {},
    ]),
    ['reserved', 'started', 'held'],
  );
});

test('a held Slot or an end without confirmed cessation keeps an Execution unsettled', () => {
  assert.deepEqual(
    unsettledExecutions([
      { execution: { executionId: 'slot', state: 'ended', slot: { held: true }, end: { cessation: 'confirmed' } } },
      { execution: { executionId: 'unconfirmed', state: 'ended', slot: null, end: { cessation: 'unconfirmed' } } },
      { execution: { executionId: 'truthy-slot', state: 'ended', slot: { held: 'yes' }, end: null } },
      { execution: { executionId: 'not-ended', state: 'cancelled', end: { cessation: 'unconfirmed' } } },
      { execution: { executionId: 'no-end', state: 'ended' } },
    ]),
    ['slot', 'unconfirmed'],
  );
});

test('an unsettled Execution without an id is reported as unknown, and ids are stringified', () => {
  assert.deepEqual(unsettledExecutions([{ execution: { state: 'started' } }, { execution: { executionId: 7, state: 'held' } }]), ['unknown', '7']);
  assert.deepEqual(unsettledExecutions([]), []);
});
