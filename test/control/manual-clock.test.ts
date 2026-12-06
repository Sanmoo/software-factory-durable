import assert from 'node:assert/strict';
import test from 'node:test';
import { manualClock } from './doubles.js';

test('sleeping() resolves with the delay of a poller already sleeping', async () => {
  const time = manualClock();
  void time.clock.sleep(60_000, new AbortController().signal);
  assert.equal(await time.sleeping(), 60_000);
});

test('sleeping() resolves once the poller sleeps after the wait began', async () => {
  const time = manualClock();
  const stop = new AbortController();
  void time.clock.sleep(1_000, stop.signal);
  time.advance();
  const waited = time.sleeping();
  void time.clock.sleep(60_000, stop.signal);
  assert.equal(await waited, 60_000);
});

test('sleeping() rejects at once when the poller is stopped mid-cycle and never sleeps again', async () => {
  const time = manualClock();
  const stop = new AbortController();
  const slept = time.clock.sleep(1_000, stop.signal);
  time.advance();
  await slept;
  const waited = time.sleeping();
  stop.abort();
  await assert.rejects(waited, /POLLER_STOPPED/);
});

test('a watched run that ends before the poller ever sleeps fails the wait with its outcome, before or after it began', async () => {
  const time = manualClock();
  let end!: (outcome: { kind: string }) => void;
  const running = time.watch(new Promise<{ kind: string }>(resolve => (end = resolve)));
  const waited = time.sleeping();
  end({ kind: 'failed' });
  assert.deepEqual(await running, { kind: 'failed' });
  await assert.rejects(waited, /POLLER_STOPPED.*failed/);
  await assert.rejects(time.sleeping(), /POLLER_STOPPED/);
});

test('a new run of a restarted controller waits normally after the previous watched run ended', async () => {
  const time = manualClock();
  await time.watch(Promise.resolve({ kind: 'clean' }));
  time.watch(new Promise(() => {}));
  const waited = time.sleeping();
  void time.clock.sleep(60_000, new AbortController().signal);
  assert.equal(await waited, 60_000);
});
