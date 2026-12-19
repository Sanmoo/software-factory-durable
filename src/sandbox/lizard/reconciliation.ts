import { randomUUID } from 'node:crypto';
import { mkdir, realpath, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { LizardBootRecord } from '../boot/records.js';
import {
  bootWaits,
  closeUnansweredStarts,
  listBoots,
  listBootEnvironments,
  probeUnansweredStarts,
  unansweredStartOutcomes,
  type BootClock,
  type InventoryAbsenceFacts,
  type RuntimeProbeResult,
} from '../boot/life.js';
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
  /** The periodic probe of an Unconfirmed start: only those Works' unanswered starts may be closed, and nothing is deleted. */
  probe?: { workIds: readonly string[] },
): Promise<LizardRuntimeReconciliation | RuntimeProbeResult> {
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
  if (probe) {
    const facts = await probeFacts(service, found.value, open, profile.installation);
    return probeUnansweredStarts(dependencies, open, 'lizard', 'SANDBOX_START_UNCONFIRMED', facts, probe.workIds, at);
  }
  const { held, sandboxes } = await settleFoundSandboxes(service, found.value, open, profile.installation, clock);
  const unknown = unknownSandboxEntries(sandboxes);
  // The same decision the periodic probe calls: close unanswered starts only when nothing of the installation is left running
  // unaccounted and nothing is unverifiable.
  const closed = await closeUnansweredStarts(dependencies, open, 'lizard', 'SANDBOX_START_UNCONFIRMED', {
    running: sandboxes.filter(entry => entry.action === 'deleted' && entry.cessation === 'unconfirmed').length,
    unverifiable: sandboxes.filter(entry => entry.action === 'unverifiable').length,
  });
  const boots = unansweredStartOutcomes(closed);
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

/**
 * What the probe's inventory found: the probe never deletes or stops a Sandbox, so an own Sandbox no open boot record holds is an
 * unaccounted running resource and one that cannot be read directly is unverifiable; a Sandbox a record holds belongs to its boot.
 */
async function probeFacts(
  service: LizardService,
  found: readonly { id: string }[],
  open: readonly LizardBootRecord[],
  installation: string,
): Promise<InventoryAbsenceFacts> {
  let running = 0,
    unverifiable = 0;
  for (const { id } of found) {
    const read = await service.sandbox(id);
    if (!read.ok) {
      if (read.failure.kind !== 'not-found') unverifiable++;
      continue;
    }
    const sandbox = read.value;
    if (sandbox.metadata[installationTagKey] !== installation || sandbox.state === 'deleted') continue;
    if (!open.some(record => record.sandboxId === id)) running++;
  }
  return { running, unverifiable };
}

async function settleFoundSandboxes(
  service: LizardService,
  found: readonly { id: string }[],
  open: readonly LizardBootRecord[],
  installation: string,
  clock: BootClock,
) {
  const held = new Map<string, { environment: string; workId: string }>();
  const sandboxes: SandboxEntry[] = [];
  for (const { id } of found) {
    const entry = await settleSandbox(service, id, { installation, open, clock });
    if (!entry) continue;
    sandboxes.push(entry);
    const holder = entry.action === 'listed' ? open.find(record => record.sandboxId === id) : undefined;
    if (holder) held.set(holder.environment, { environment: holder.environment, workId: holder.workId });
  }
  return { held, sandboxes };
}

/** The boot records of the installation's Lizard environments that have not ended. An unreadable record throws. */
async function openRecords(root: string): Promise<LizardBootRecord[]> {
  const records: LizardBootRecord[] = [];
  for (const environment of await listBootEnvironments(root, 'lizard')) records.push(...(await listBoots(root, environment, 'lizard')));
  return records.filter(record => record.phase !== 'ended');
}

const unknownSandboxEntries = (sandboxes: readonly SandboxEntry[]) =>
  sandboxes.filter(entry => entry.action === 'unverifiable' || entry.cessation === 'unconfirmed').map(entry => `lizard/sandbox/${entry.sandboxId}`);

/** What the direct read of one Sandbox found decides: nothing (gone, another installation's), listed, killed or unverifiable. */
async function settleSandbox(
  service: LizardService,
  id: string,
  { installation, open, clock }: { installation: string; open: readonly LizardBootRecord[]; clock: BootClock },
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

async function recordRound(root: string, body: { at: string } & Record<string, unknown>) {
  const directory = join(await realpath(root), 'lizard', 'reconciliations');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const name = `${body.at.replace(/[:.]/g, '-')}-${randomUUID()}.json`;
  await writeFile(join(directory, `${name}.tmp`), JSON.stringify(body), { mode: 0o600, flag: 'wx' });
  await rename(join(directory, `${name}.tmp`), join(directory, name));
}
