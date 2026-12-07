import { randomUUID } from 'node:crypto';
import { mkdir, realpath, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { DaytonaBootRecord } from '../boot-records.js';
import type { BootRef } from '../lifecycle.js';
import type { EnvironmentRef } from '../prepare.js';
import {
  closeUnansweredLambdaStart,
  lambdaBootWaits,
  listLambdaBoots,
  listLambdaEnvironments,
  type LambdaBootClock,
  type LambdaBootDependencies,
} from '../lambda/boot.js';
import { installationTagKey, workTagKey } from '../lambda/installation.js';
import { bootLabelKey } from './boot.js';
import type { DaytonaProfile } from './profile.js';
import type { DaytonaService, DaytonaServiceFactory, DaytonaServiceFailure } from './service.js';
import { readApiKey } from './validate.js';

/**
 * The inventory of the installation's Daytona Sandboxes at controller start (after the exclusive lock, before the storage opens), with the
 * plan of the Lambda adapter (`lambda/reconciliation.ts`):
 * - The Sandboxes are found by the installation label. Search is eventually consistent (a deleted Sandbox may still be listed, a new one
 *   missing), so each one found is read DIRECTLY before anything is decided: gone or destroyed → nothing to do; unreadable → reported and
 *   left alone; another installation's label → never touched.
 * - One an open boot record holds is LISTED with its environment and Work: Control stops it if its Execution is not alive.
 * - One no open record holds (a host that died before writing the id, the verification Sandbox of a Prepare cut short) is deleted, and its
 *   end confirmed only by a direct read that no longer finds it.
 * - A start that never recorded an id is closed only when nothing found was left running or unverifiable.
 * Every inventory that found something leaves a record under `<root>/daytona/reconciliations/`.
 */
export type DaytonaRuntimeReconciliation =
  | { status: 'reconciled'; at: string; environments: { environment: string; workId: string }[]; unknown: string[] }
  | { status: 'unavailable'; code: 'SANDBOX_INVENTORY_UNAVAILABLE'; detail: string };

const describe = (failure: DaytonaServiceFailure) => [failure.kind, failure.detail].filter(Boolean).join(': ').slice(0, 400);

/** Deletes a Sandbox and confirms it ONLY when a later direct read no longer finds it (or finds it destroyed). */
async function deleteAndConfirm(service: DaytonaService, id: string, clock: LambdaBootClock): Promise<boolean> {
  await service.deleteSandbox(id);
  const deadline = clock.now() + lambdaBootWaits.cessationSeconds * 1000;
  for (;;) {
    const read = await service.sandbox(id);
    if (read.ok ? read.value.state === 'destroyed' : read.failure.kind === 'not-found') return true;
    if (clock.now() >= deadline) return false;
    await clock.sleep(lambdaBootWaits.intervalSeconds * 1000);
  }
}

type SandboxEntry = {
  sandboxId: string;
  workId: string | null;
  boot?: string;
  action: 'listed' | 'deleted' | 'unverifiable';
  cessation: 'confirmed' | 'unconfirmed' | 'not-requested';
  state?: string;
};

export async function reconcileDaytonaInstallation(
  dependencies: { root: string; service: DaytonaServiceFactory; clock: LambdaBootClock },
  profile: DaytonaProfile,
): Promise<DaytonaRuntimeReconciliation> {
  const { root, clock } = dependencies;
  const unavailable = (detail: string): DaytonaRuntimeReconciliation => ({ status: 'unavailable', code: 'SANDBOX_INVENTORY_UNAVAILABLE', detail });
  const apiKey = await readApiKey(root, profile.apiKeyFile);
  if (!apiKey) return unavailable(`the API key file ${profile.apiKeyFile} is unreadable`);
  const service = dependencies.service({ apiKey });
  const found = await service.searchSandboxes({ [installationTagKey]: profile.installation });
  if (!found.ok) return unavailable(describe(found.failure));
  const open = await openRecords(root).catch(() => null);
  if (!open) return unavailable('a boot record of this installation is unreadable');
  const at = new Date(clock.now()).toISOString();
  const held = new Map<string, { environment: string; workId: string }>();
  const sandboxes: SandboxEntry[] = [];
  for (const { id } of found.value) {
    const entry = await settleSandbox(service, id, { installation: profile.installation, open, clock });
    if (!entry) continue;
    sandboxes.push(entry);
    const holder = entry.action === 'listed' ? open.find(record => record.sandboxId === id) : undefined;
    if (holder) held.set(holder.environment, { environment: holder.environment, workId: holder.workId });
  }
  const unknown = sandboxes
    .filter(entry => entry.action === 'unverifiable' || entry.cessation === 'unconfirmed')
    .map(entry => `daytona/sandbox/${entry.sandboxId}`);
  const boots = await closeUnansweredStarts(dependencies, open, unknown.length === 0);
  if (sandboxes.length > 0 || boots.length > 0)
    await recordRound(root, {
      version: 1,
      at,
      installation: profile.installation,
      evidence: 'direct Sandbox read',
      listed: found.value.length,
      sandboxes,
      boots,
    });
  return { status: 'reconciled', at, environments: [...held.values()], unknown };
}

/** The boot records of the installation's Daytona environments that have not ended. An unreadable record throws. */
async function openRecords(root: string): Promise<DaytonaBootRecord[]> {
  const records: DaytonaBootRecord[] = [];
  for (const environment of await listLambdaEnvironments(root, 'daytona')) records.push(...(await listLambdaBoots(root, environment, 'daytona')));
  return records.filter(record => record.phase !== 'ended');
}

/** What the direct read of one Sandbox found decides: nothing (gone, another installation's), listed, deleted or unverifiable. */
async function settleSandbox(
  service: DaytonaService,
  id: string,
  { installation, open, clock }: { installation: string; open: DaytonaBootRecord[]; clock: LambdaBootClock },
): Promise<SandboxEntry | null> {
  const read = await service.sandbox(id);
  if (!read.ok) return read.failure.kind === 'not-found' ? null : { sandboxId: id, workId: null, action: 'unverifiable', cessation: 'not-requested' };
  const sandbox = read.value;
  if (sandbox.labels[installationTagKey] !== installation || sandbox.state === 'destroyed') return null;
  const holder = open.find(record => record.sandboxId === id);
  if (holder) return { sandboxId: id, workId: holder.workId, boot: holder.boot, action: 'listed', cessation: 'not-requested', state: sandbox.state };
  const confirmed = await deleteAndConfirm(service, id, clock);
  const boot = sandbox.labels[bootLabelKey];
  return {
    sandboxId: id,
    workId: sandbox.labels[workTagKey] ?? null,
    ...(boot ? { boot } : {}),
    action: 'deleted',
    cessation: confirmed ? 'confirmed' : 'unconfirmed',
    state: sandbox.state,
  };
}

/** Closes the starts that never recorded a Sandbox id, only when nothing found was left running or unverifiable. */
async function closeUnansweredStarts(dependencies: Pick<LambdaBootDependencies, 'root' | 'clock'>, open: DaytonaBootRecord[], allEnded: boolean) {
  const boots: { environment: string; boot: string; workId: string; action: 'closed' | 'left-open' }[] = [];
  for (const record of open.filter(item => item.phase === 'requested' && !item.sandboxId)) {
    const ref = { environment: record.environment as EnvironmentRef, boot: record.boot as BootRef };
    const closed = allEnded && (await closeUnansweredLambdaStart(dependencies, ref, 'daytona', 'SANDBOX_START_UNCONFIRMED').catch(() => false));
    boots.push({ environment: record.environment, boot: record.boot, workId: record.workId, action: closed ? 'closed' : 'left-open' });
  }
  return boots;
}

async function recordRound(root: string, body: { at: string } & Record<string, unknown>) {
  const directory = join(await realpath(root), 'daytona', 'reconciliations');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const name = `${body.at.replace(/[:.]/g, '-')}-${randomUUID()}.json`;
  await writeFile(join(directory, `${name}.tmp`), JSON.stringify(body), { mode: 0o600, flag: 'wx' });
  await rename(join(directory, `${name}.tmp`), join(directory, name));
}
