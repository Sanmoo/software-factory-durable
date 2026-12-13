import { listBootEnvironments, listBoots } from '../boot/life.js';
import type { ImageCleanupItem, ImageCleanupResult } from '../lambda/image-cleanup.js';
import { readApiKey } from '../api-key-file.js';
import { describeFailure } from './failure.js';
import { readLizardWorkImage } from './image.js';
import type { LizardProfile } from './profile.js';
import type { LizardService, LizardServiceFactory, LizardServiceFailure, LizardSnapshot } from './service.js';

/**
 * The explicit cleanup of the installation's Lizard snapshots, with the rules of the other adapters. A snapshot carries no metadata, so only
 * one NAMED `factory-<installation>-<32 hex>` is considered at all. A snapshot is IN USE, and never deleted, while the environment of a Work
 * records it, a boot that has not ended runs from it, or it is still `building` (a Prepare is taking it). The plan reads; only `confirm`
 * deletes. `imageArn` of an item is the Lizard snapshot id.
 */
const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const describe = (failure: LizardServiceFailure) => describeFailure(failure).slice(0, 400);

export async function cleanupLizardInstallationImages({
  root,
  service: factory,
  profile,
  image,
  confirm,
}: {
  root: string;
  service: LizardServiceFactory;
  profile: LizardProfile;
  image?: string | undefined;
  confirm: boolean;
}): Promise<ImageCleanupResult> {
  const unavailable = (detail: string): ImageCleanupResult => ({ status: 'unavailable', code: 'IMAGE_INVENTORY_UNAVAILABLE', detail, images: [] });
  const apiKey = await readApiKey(root, profile.apiKeyFile);
  if (!apiKey) return unavailable(`the API key file ${profile.apiKeyFile} is unreadable`);
  const service = factory({ apiKey, projectId: profile.projectId });
  // Everything that decides "in use" is read before anything is deleted; one unreadable part plans nothing.
  const prefix = `factory-${profile.installation}-`;
  const listed = await service.snapshots(prefix);
  if (!listed.ok) return unavailable(`listing the snapshots: ${describe(listed.failure)}`);
  const held = await holders(root).catch(() => null);
  if (!held) return unavailable('a snapshot or boot record of a Work is unreadable');
  const named = new RegExp(`^${escaped(prefix)}[a-f0-9]{32}$`);
  const planned = listed.value
    .filter(item => named.test(item.name))
    .map(item => planItem(item, held))
    .sort((left, right) => left.imageName.localeCompare(right.imageName));
  const selected = image === undefined ? planned : planned.filter(item => item.imageName === image);
  const refused = image === undefined ? null : refusal(image, selected);
  if (refused) return refused;
  if (!confirm) return { status: 'planned', images: selected };
  const failed = await removeSnapshots(service, selected);
  return { status: 'cleaned', ...(failed ? { code: 'IMAGE_CLEANUP_INCOMPLETE' as const } : {}), images: selected };
}

type Holders = { works: { workId: string; snapshotId: string }[]; running: Map<string, number> };

/** The Works whose environment records a snapshot, and the boots that have not ended, per snapshot id. An unreadable record throws. */
async function holders(root: string): Promise<Holders> {
  const works: Holders['works'] = [];
  const running = new Map<string, number>();
  for (const environment of await listBootEnvironments(root, 'lizard')) {
    const record = await readLizardWorkImage(root, environment);
    if (record) works.push({ workId: record.workId, snapshotId: record.snapshotId });
    for (const boot of await listBoots(root, environment, 'lizard'))
      if (boot.phase !== 'ended') running.set(boot.snapshotId, (running.get(boot.snapshotId) ?? 0) + 1);
  }
  return { works, running };
}

function planItem(item: LizardSnapshot, { works, running }: Holders): ImageCleanupItem {
  const holding = [...new Set(works.filter(work => work.snapshotId === item.id).map(work => work.workId))].sort();
  const count = running.get(item.id) ?? 0;
  const building = item.status === 'building';
  return {
    imageName: item.name,
    imageArn: item.id,
    state: item.status,
    works: holding,
    running: count,
    decision: holding.length > 0 || count > 0 || building ? 'in-use' : 'removable',
  };
}

/** A named snapshot that is not the installation's, or is in use, refuses the whole command. */
function refusal(image: string, selected: ImageCleanupItem[]): ImageCleanupResult | null {
  const [only] = selected;
  if (!only) return { status: 'refused', code: 'IMAGE_NOT_FOUND', detail: `${image} is not a snapshot of this installation.`, images: [] };
  if (only.decision !== 'in-use') return null;
  const detail =
    only.works.length > 0
      ? `held by Work ${only.works.join(', ')}`
      : only.running > 0
        ? `${only.running} Sandbox(es) still run from it`
        : 'it is still being taken';
  return { status: 'refused', code: 'IMAGE_IN_USE', images: selected, detail };
}

/** Deletes every removable snapshot of the plan, marking each item's outcome; `true` when a deletion failed. */
async function removeSnapshots(service: LizardService, selected: ImageCleanupItem[]): Promise<boolean> {
  let failed = false;
  for (const item of selected) {
    if (item.decision !== 'removable') {
      item.outcome = 'kept';
      continue;
    }
    const removed = await service.deleteSnapshot(item.imageArn);
    if (removed.ok || removed.failure.kind === 'not-found') item.outcome = 'removed';
    else {
      item.outcome = 'failed';
      item.detail = `deleting the snapshot: ${describe(removed.failure)}`;
      failed = true;
    }
  }
  return failed;
}
