import type { BootUsage, BootUsageReport, EnvironmentBuildReport } from '../../contracts/index.js';
import type { EnvironmentRef } from '../prepare.js';
import type { LizardBootRecord } from '../boot/records.js';
import { isBootEnvironment, listBoots, serviceSeconds } from '../boot/life.js';
import { imageBuilds } from '../lambda/usage.js';
import { readLizardWorkImage } from './image.js';

/**
 * Consumption as the Lizard adapter reports it, from the host records only (no spending API, no price). Per boot, Sandbox-seconds from the
 * Sandbox's own `startedAt` (Lizard's instant, read directly) to the instant the Factory confirmed it gone: Lizard keeps no instant of a
 * killed Sandbox, so the figure is an upper bound by at most one read of the end. A boot without one of the two instants is `unknown`,
 * never zero. Per environment key, the image builds this installation requested.
 */
export const lizardUsageUnit = 'sandbox-seconds';
export const lizardSandboxName = 'Lizard Sandboxes';

/** One boot's usage from its record. */
export function lizardBootUsage(record: LizardBootRecord): BootUsage {
  const base = usageBase(record);
  if (record.phase !== 'ended') {
    const running = (record.phase === 'running' || record.phase === 'active') && Boolean(record.sandboxId);
    return { ...base, endedAt: null, seconds: null, state: running ? 'running' : 'unknown' };
  }
  // Lizard refused to create anything (its answer was read): no Sandbox ever existed for this boot.
  if (!record.sandboxId) return { ...base, startedAt: null, endedAt: null, seconds: 0, state: 'not-run' };
  const endedAt = record.end?.at ?? null;
  const seconds = serviceSeconds(record.startedAt, endedAt ?? undefined);
  return seconds === null ? { ...base, endedAt, seconds: null, state: 'unknown' } : { ...base, endedAt, seconds, state: 'measured' };
}

function usageBase(record: LizardBootRecord) {
  return {
    boot: record.boot,
    begin: record.begin.reason,
    end: record.end?.reason ?? record.stop?.reason ?? null,
    ...(record.end?.code ? { code: record.end.code } : {}),
    // The profile's size is Lizard's own label of the machine; a snapshot restores at any of them.
    size: record.size,
    startedAt: record.startedAt ?? null,
  };
}

/** Every boot recorded for the environment, oldest first. */
export async function lizardEnvironmentUsage(root: string, environment: EnvironmentRef): Promise<BootUsageReport> {
  if (!(await isBootEnvironment(root, environment, 'lizard'))) return { status: 'unavailable', code: 'BOOT_USAGE_NOT_MEASURED' };
  try {
    return {
      status: 'reported',
      name: lizardSandboxName,
      unit: lizardUsageUnit,
      boots: (await listBoots(root, environment, 'lizard')).map(lizardBootUsage),
    };
  } catch {
    // An unreadable boot record is not an empty history.
    return { status: 'unavailable', code: 'BOOT_RECORDS_UNREADABLE' };
  }
}

/** Image builds per environment key, with how many Works of this installation use each key. */
export const lizardImageBuilds = (root: string): Promise<EnvironmentBuildReport> =>
  imageBuilds(root, 'lizard', environment => readLizardWorkImage(root, environment));
