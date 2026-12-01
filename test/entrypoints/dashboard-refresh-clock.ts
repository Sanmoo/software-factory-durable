// TEST ONLY, loaded with --import into `factory web`: the Painel's refresh period runs on a clock the test advances by one period with
// SIGUSR2, never in real time. Every other timer stays real.
import { refreshSeconds } from '../../src/dashboard/index.js';

const interval = globalThis.setInterval;
const periods: (() => void)[] = [];
globalThis.setInterval = ((callback: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
  if (ms !== refreshSeconds * 1000) return interval(callback, ms, ...args);
  periods.push(() => callback(...args));
  // Never fires by itself; the handle still answers unref() as the Painel expects.
  return interval(() => {}, 2 ** 31 - 1);
}) as typeof setInterval;
process.on('SIGUSR2', () => {
  for (const period of periods) period();
});
