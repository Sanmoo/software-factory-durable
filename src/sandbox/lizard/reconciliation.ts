import { randomUUID } from 'node:crypto';
import { mkdir, realpath, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { LizardBootRecord } from '../boot/records.js';
import type { BootRef } from '../lifecycle.js';
import type { EnvironmentRef } from '../prepare.js';
import { closeUnansweredStart, bootWaits, listBoots, listBootEnvironments, type BootClock, type BootDependencies } from '../boot/life.js';
import { installationTagKey, workTagKey } from '../lambda/installation.js';
import { bootLabelKey } from '../boot/records.js';
import type { LizardProfile } from './profile.js';
import { describeFailure } from './failure.js';
import type { LizardSandbox, LizardService, LizardServiceFactory, LizardServiceFailure } from './service.js';
import { readApiKey } from '../api-key-file.js';

/**
 * The inventory of the installation's Lizard Sandboxes at controller start (after the exclusive lock, before the storage opens), with the
 * plan of the other adapters:
 * - The project's Sandboxes are listed first, and Lizard's list carries no metadata: each one found is read DIRECTLY before anything is
 *   decided. Gone or deleted → nothing to do; unreadable → reported and left alone; another installation's metadata (or none) → never
 *   touched.
 * - One an open boot record holds is LISTED with its environment and Work: Control stops it if its Execution is not alive.
 * - One no open record holds (a host that died before writing the id, the build or verification Sandbox of a Prepare cut short) is killed,
 *   and its end confirmed only by a direct read that no longer finds it running.
 * - A start that never recorded an id is closed only when nothing found was left running or unverifiable.
 * Every inventory that found something leaves a record under `<root>/lizard/reconciliations/`; the rounds before it stay.
 */
export type LizardRuntimeReconciliation =
  | { status: 'reconciled'; at: string; environments: { environment: string; workId: string }[]; unknown: string[] }
  | { status: 'unavailable'; code: 'SANDBOX_INVENTORY_UNAVAILABLE'; detail: string };

const describe = (failure: LizardServiceFailure) => describeFailure(failure).slice(0, 400);
/** Kills a Sandbox and confirms it ONLY when a later direct read no longer finds it (or finds it deleted). */
async function killAndConfirm(service: LizardService, id: string, clock: BootClock): Promise<boolean> {
  await service.deleteSandbox(id);
  const deadline = clock.now() + bootWaits.cessationSeconds * 1000;
  for (;;) {
    const read = await service.sandbox(id);
    if (read.ok ? read.value.state === 'deleted' : read.failure.kind === 'not-found') return true;
    if (clock.now() >= deadline) return false;
    await clock.sleep(bootWaits.intervalSeconds * 1000);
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

export async function reconcileLizardInstallation(
  dependencies: { root: string; service: LizardServiceFactory; clock: BootClock },
  profile: LizardProfile,
): Promise<LizardRuntimeReconciliation> {
  const { root, clock } = dependencies;
  const unavailable = (detail: string): LizardRuntimeReconciliation => ({
    status: 'unavailable',
    code: 'SANDBOX_INVENTORY_UNAVAILABLE',
    detail,
  });
  const apiKey = await readApiKey(root, profile.apiKeyFile);
  if (!apiKey) return unavailable(`the API key file ${profile.apiKeyFile} is unreadable`);
  const service = dependencies.service({ apiKey, projectId: profile.projectId });
  const found = await service.listSandboxes();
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
    .map(entry => `lizard/sandbox/${entry.sandboxId}`);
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

/** The boot records of the installation's Lizard environments that have not ended. An unreadable record throws. */
async function openRecords(root: string): Promise<LizardBootRecord[]> {
  const records: LizardBootRecord[] = [];
  for (const environment of await listBootEnvironments(root, 'lizard')) records.push(...(await listBoots(root, environment, 'lizard')));
  return records.filter(record => record.phase !== 'ended');
}

/** What the direct read of one Sandbox found decides: nothing (gone, another installation's), listed, killed or unverifiable. */
async function settleSandbox(
  service: LizardService,
  id: string,
  { installation, open, clock }: { installation: string; open: LizardBootRecord[]; clock: BootClock },
): Promise<SandboxEntry | null> {
  const read = await service.sandbox(id);
  if (!read.ok) return read.failure.kind === 'not-found' ? null : { sandboxId: id, workId: null, action: 'unverifiable', cessation: 'not-requested' };
  const sandbox: LizardSandbox = read.value;
  // Lizard's list carries no metadata: the direct read is what tells the Installation's Sandboxes from the others.
  if (sandbox.metadata[installationTagKey] !== installation || sandbox.state === 'deleted') return null;
  const holder = open.find(record => record.sandboxId === id);
  if (holder) return { sandboxId: id, workId: holder.workId, boot: holder.boot, action: 'listed', cessation: 'not-requested', state: sandbox.state };
  const confirmed = await killAndConfirm(service, id, clock);
  const boot = sandbox.metadata[bootLabelKey];
  return {
    sandboxId: id,
    workId: sandbox.metadata[workTagKey] ?? null,
    ...(boot ? { boot } : {}),
    action: 'deleted',
    cessation: confirmed ? 'confirmed' : 'unconfirmed',
    state: sandbox.state,
  };
}

/** Closes the starts that never recorded a Sandbox id, only when nothing found was left running or unverifiable. */
async function closeUnansweredStarts(dependencies: Pick<BootDependencies, 'root' | 'clock'>, open: LizardBootRecord[], allEnded: boolean) {
  const boots: { environment: string; boot: string; workId: string; action: 'closed' | 'left-open' }[] = [];
  for (const record of open.filter(item => item.phase === 'requested' && !item.sandboxId)) {
    const ref = { environment: record.environment as EnvironmentRef, boot: record.boot as BootRef };
    const closed = allEnded && (await closeUnansweredStart(dependencies, ref, 'lizard', 'SANDBOX_START_UNCONFIRMED').catch(() => false));
    boots.push({ environment: record.environment, boot: record.boot, workId: record.workId, action: closed ? 'closed' : 'left-open' });
  }
  return boots;
}

async function recordRound(root: string, body: { at: string } & Record<string, unknown>) {
  const directory = join(await realpath(root), 'lizard', 'reconciliations');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const name = `${body.at.replace(/[:.]/g, '-')}-${randomUUID()}.json`;
  await writeFile(join(directory, `${name}.tmp`), JSON.stringify(body), { mode: 0o600, flag: 'wx' });
  await rename(join(directory, `${name}.tmp`), join(directory, name));
}
