import { bootWaits, type BootClock } from '../boot/cessation.js';
import type { LambdaMicrovm, LambdaService } from './service.js';

/** TerminateMicrovm only asks; cessation is a later GetMicrovm saying `TERMINATED`. Not seen within the wait: NOT confirmed. */
export async function terminateAndConfirm(
  service: LambdaService,
  microvmId: string,
  clock: BootClock,
): Promise<{ confirmed: true; microvm: LambdaMicrovm } | { confirmed: false }> {
  await service.terminateMicrovm(microvmId);
  const deadline = clock.now() + bootWaits.cessationSeconds * 1000;
  for (;;) {
    const read = await service.microvm(microvmId);
    if (read.ok && read.value.state === 'TERMINATED') return { confirmed: true, microvm: read.value };
    if (clock.now() >= deadline) return { confirmed: false };
    await clock.sleep(bootWaits.intervalSeconds * 1000);
  }
}
