import type { BootUsage, BootUsageReport, EnvironmentBuildReport } from '../../contracts/index.js';
import type { EnvironmentRef } from '../prepare.js';
import type { DaytonaBootRecord } from '../boot-records.js';
import { isLambdaEnvironment, listLambdaBoots, serviceSeconds } from '../lambda/boot.js';
import { imageBuilds } from '../lambda/usage.js';
import { readDaytonaWorkImage } from './image.js';

/**
 * Consumption as the Daytona adapter reports it, from the host records only (no spending API, no price). Per boot, Sandbox-seconds from
 * Daytona's own `createdAt` of its Sandbox to the instant the Factory confirmed it gone (Daytona keeps no instant of a deleted Sandbox):
 * an upper bound by at most one read of the end. A boot without one of the two instants is `unknown`, never zero. Per environment key, the
 * image builds this installation requested.
 */
export const daytonaUsageUnit = 'sandbox-seconds';
export const daytonaSandboxName = 'Daytona Sandboxes';

const sizeLabel = (size: DaytonaBootRecord['size']) => `${size.cpu} vCPU / ${size.memoryGiB} GiB / ${size.diskGiB} GiB disk`;

/** One boot's usage from its record. */
export function daytonaBootUsage(record: DaytonaBootRecord): BootUsage {
  const base = usageBase(record);
  if (record.phase !== 'ended') {
    const running = (record.phase === 'running' || record.phase === 'active') && Boolean(record.sandboxId);
    return { ...base, endedAt: null, seconds: null, state: running ? 'running' : 'unknown' };
  }
  // Daytona refused to create anything (its answer was read): no Sandbox ever existed for this boot.
  if (!record.sandboxId) return { ...base, startedAt: null, endedAt: null, seconds: 0, state: 'not-run' };
  const endedAt = record.end?.at ?? null;
  const seconds = serviceSeconds(record.startedAt, endedAt ?? undefined);
  return seconds === null ? { ...base, endedAt, seconds: null, state: 'unknown' } : { ...base, endedAt, seconds, state: 'measured' };
}

function usageBase(record: DaytonaBootRecord) {
  return {
    boot: record.boot,
    begin: record.begin.reason,
    end: record.end?.reason ?? record.stop?.reason ?? null,
    ...(record.end?.code ? { code: record.end.code } : {}),
    size: sizeLabel(record.size),
    startedAt: record.startedAt ?? null,
  };
}

/** Every boot recorded for the environment, oldest first. */
export async function daytonaEnvironmentUsage(root: string, environment: EnvironmentRef): Promise<BootUsageReport> {
  if (!(await isLambdaEnvironment(root, environment, 'daytona'))) return { status: 'unavailable', code: 'BOOT_USAGE_NOT_MEASURED' };
  try {
    return {
      status: 'reported',
      name: daytonaSandboxName,
      unit: daytonaUsageUnit,
      boots: (await listLambdaBoots(root, environment, 'daytona')).map(daytonaBootUsage),
    };
  } catch {
    // An unreadable boot record is not an empty history.
    return { status: 'unavailable', code: 'BOOT_RECORDS_UNREADABLE' };
  }
}

/** Image builds per environment key, with how many Works of this installation use each key. */
export const daytonaImageBuilds = (root: string): Promise<EnvironmentBuildReport> =>
  imageBuilds(root, 'daytona', environment => readDaytonaWorkImage(root, environment));
