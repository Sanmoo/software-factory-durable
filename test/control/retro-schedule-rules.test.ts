import assert from 'node:assert/strict';
import { test } from 'node:test';
import { retroDayMs, retroDue, retroNextDueAt, type RetroScheduleFacts } from '../../src/control/rules/retro-schedule.js';

// The due rule alone, with the clock injected: no storage, no Retros and no Works, only the facts of one repository at one instant.
const facts = (patch: Partial<RetroScheduleFacts> = {}): RetroScheduleFacts => ({
  everyDays: 7,
  lastStartedAt: null,
  now: Date.UTC(2026, 0, 8),
  hasEligibleWork: true,
  pending: false,
  ...patch,
});

test('without a previous Retro the first one is due as soon as an eligible Work exists', () => {
  assert.equal(retroDue(facts()), true);
  assert.equal(retroDue(facts({ hasEligibleWork: false })), false, 'no eligible Work: nothing to evaluate');
  assert.equal(retroDue(facts({ pending: true })), false, 'one already queued or investigating keeps its place');
});

test('the following Retro waits the whole period since the start of the previous one, completed or failed', () => {
  const start = Date.UTC(2026, 0, 1);
  const dueAt = (now: number, pending = false) => retroDue(facts({ lastStartedAt: start, now, pending }));
  assert.equal(dueAt(start + 7 * retroDayMs - 1), false, 'one millisecond short of the period');
  assert.equal(dueAt(start + 7 * retroDayMs), true, 'the period counts from the start of the previous Retro');
  assert.equal(dueAt(start + 7 * retroDayMs, true), false, 'a Retro of the repository is still queued or investigating');
  assert.equal(dueAt(start + 7 * retroDayMs, false), dueAt(start + 30 * retroDayMs), 'the state of the previous one never changes the rule');
});

test('a period passed without an eligible Work registers nothing; the Retro is due when one appears', () => {
  const start = Date.UTC(2026, 0, 1);
  const now = start + 3 * 7 * retroDayMs;
  assert.equal(retroDue(facts({ lastStartedAt: start, now, hasEligibleWork: false })), false);
  assert.equal(retroDue(facts({ lastStartedAt: start, now, hasEligibleWork: true })), true);
});

test('one Retro runs on the return after a long stop, never one per lost period: its start restarts the count', () => {
  const start = Date.UTC(2026, 0, 1);
  const returned = start + 3 * 7 * retroDayMs;
  assert.equal(retroDue(facts({ lastStartedAt: start, now: returned })), true, 'due at once on return');
  assert.equal(retroDue(facts({ lastStartedAt: returned, now: returned })), false, 'the one that ran restarts the period');
  assert.equal(retroDue(facts({ lastStartedAt: returned, now: returned + 7 * retroDayMs - 1 })), false);
});

test('the next due instant counts the period from the last start, and none exists without a started Retro', () => {
  const start = Date.UTC(2026, 0, 1);
  assert.equal(retroNextDueAt(7, null), null);
  assert.equal(retroNextDueAt(7, start), start + 7 * retroDayMs);
  assert.equal(retroNextDueAt(1, start), start + retroDayMs);
});
