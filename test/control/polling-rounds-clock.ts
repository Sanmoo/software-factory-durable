import { systemClock } from '../../src/control/durable/polling.js';

/**
 * The controller's polling clock in a test process: the first `rounds` polling rounds run back to back on a virtual clock (each sleep
 * advances it by the delay asked), then the poller sleeps until its owner stops, so the test waits for rounds, never for real time.
 */
export function pollingRounds(rounds: number) {
  const monotonic = systemClock.monotonic;
  let offset = 0,
    sleeps = 0;
  systemClock.monotonic = () => monotonic() + offset;
  systemClock.sleep = (ms, signal) => {
    if (++sleeps < rounds) {
      offset += ms;
      return Promise.resolve();
    }
    return new Promise(resolve => {
      if (signal.aborted) resolve();
      else signal.addEventListener('abort', () => resolve(), { once: true });
    });
  };
}
