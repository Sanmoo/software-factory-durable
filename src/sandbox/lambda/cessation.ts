/** The clock of the Lambda MicroVM waits and the confirmed end of a MicroVM, shared by boots and by the verification of a new image. */
import type { LambdaMicrovm, LambdaService } from './service.js';

/** Time as the boot waits see it. Injected so tests move a fake clock; production uses the wall clock. */
export type LambdaBootClock = { now(): number; sleep(milliseconds: number): Promise<void> };
export const defaultLambdaBootClock: LambdaBootClock = Object.freeze({
  now: () => Date.now(),
  sleep: (milliseconds: number) =>
    new Promise<void>(resolve => {
      setTimeout(resolve, milliseconds);
    }),
});

/** Bounded waits of a boot (observed: Run to SSH usable about 7 s; Terminate to `TERMINATED` 4 to 8 s). One service read per interval. */
export const lambdaBootWaits = Object.freeze({ intervalSeconds: 2, runningSeconds: 120, channelSeconds: 90, cessationSeconds: 120 });

/** TerminateMicrovm only asks; cessation is a later GetMicrovm saying `TERMINATED`. Not seen within the wait: NOT confirmed. */
export async function terminateAndConfirm(
  service: LambdaService,
  microvmId: string,
  clock: LambdaBootClock,
): Promise<{ confirmed: true; microvm: LambdaMicrovm } | { confirmed: false }> {
  await service.terminateMicrovm(microvmId);
  const deadline = clock.now() + lambdaBootWaits.cessationSeconds * 1000;
  for (;;) {
    const read = await service.microvm(microvmId);
    if (read.ok && read.value.state === 'TERMINATED') return { confirmed: true, microvm: read.value };
    if (clock.now() >= deadline) return { confirmed: false };
    await clock.sleep(lambdaBootWaits.intervalSeconds * 1000);
  }
}
