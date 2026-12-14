import { chmod, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { upgrade } from '../../src/entrypoints/controller/upgrade.js';
import { storageWithPendingQuestion, writeFormatFour, writeFormatOne, writeFormatThree, writeFormatTwo } from '../control/upgrade-fixture.js';
import { installation } from './upgrade-fixture.js';

// An installation whose storage an earlier format left, and the upgrade frozen at a durable step: shared by the upgrade proved in this
// process (upgrade.test.ts) and the controller owner run against it (upgrade-controller.test.ts).
/** Format 1 reaches the current format only through the existing 1→2 step, then 2→3, 3→4, 4→5, 5→6, 6→7, 7→8, 8→9 and 9→10 (one commit, requested explicitly as this path). */
export const fromOne =
  'factory-storage-1-to-2,factory-storage-2-to-3,factory-storage-3-to-4,factory-storage-4-to-5,factory-storage-5-to-6,factory-storage-6-to-7,factory-storage-7-to-8,factory-storage-8-to-9,factory-storage-9-to-10';
export const fromTwo =
  'factory-storage-2-to-3,factory-storage-3-to-4,factory-storage-4-to-5,factory-storage-5-to-6,factory-storage-6-to-7,factory-storage-7-to-8,factory-storage-8-to-9,factory-storage-9-to-10';
export async function rootWithFormatOne(
  t: { after(fn: () => Promise<void>): void },
  options: Parameters<typeof installation>[0] = {},
  format: 1 | 2 | 3 | 4 = 1,
  pendingOptions: Parameters<typeof storageWithPendingQuestion>[1] = {},
) {
  const fixture = await installation(options);
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const source = join(fixture.root, 'run', 'source.sqlite');
  const pending = await storageWithPendingQuestion(source, pendingOptions);
  await { 1: writeFormatOne, 2: writeFormatTwo, 3: writeFormatThree, 4: writeFormatFour }[format](source, fixture.context.storagePath);
  await rm(source);
  await rm(`${source}-wal`, { force: true });
  await rm(`${source}-shm`, { force: true });
  await chmod(fixture.context.storagePath, 0o600); // As the controller creates it (umask 077).
  return { ...fixture, pending };
}

/**
 * Ticket 37 P5 (approved): the upgrade stopped right after `cut` without a second process. Its observe hook never returns at that step,
 * so the call stays frozen there (as a killed process, it does nothing more) and what is durable is exactly what that step left.
 */
export function frozenAt(context: Parameters<typeof upgrade>[0], cut: 'journal' | 'migrated' | 'selected', migrate = fromTwo): Promise<void> {
  return new Promise(reached => {
    void upgrade(
      {
        ...context,
        observe: step => {
          if (step !== cut) return;
          reached();
          return new Promise<never>(() => {});
        },
      },
      'apply',
      { migrate },
    );
  });
}
