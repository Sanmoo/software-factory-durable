/** The clock of the boot waits and their bounds, shared by every adapter's boots and by the verification of a new image. */

/** Time as the boot waits see it. Injected so tests move a fake clock; production uses the wall clock. */
export type BootClock = { now(): number; sleep(milliseconds: number): Promise<void> };
export const defaultBootClock: BootClock = Object.freeze({
  now: () => Date.now(),
  sleep: (milliseconds: number) =>
    new Promise<void>(resolve => {
      setTimeout(resolve, milliseconds);
    }),
});

/** Bounded waits of a boot (observed: Run to SSH usable about 7 s; Terminate to `TERMINATED` 4 to 8 s). One service read per interval. */
export const bootWaits = Object.freeze({ intervalSeconds: 2, runningSeconds: 120, channelSeconds: 90, cessationSeconds: 120 });
/**
 * How far past `maxBootSeconds` the service's own deadline of a boot's machine is set, so the machine is deleted even when this host dies
 * before it ends the boot: an orphan costs about one boot at most.
 */
export const bootDeleteSlackSeconds = 300;
