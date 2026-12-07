import { listLambdaBoots, listLambdaEnvironments } from '../lambda/boot.js';
import type { ImageCleanupItem, ImageCleanupResult } from '../lambda/image-cleanup.js';
import { readDaytonaWorkImage } from './image.js';
import type { DaytonaProfile } from './profile.js';
import type { DaytonaImage, DaytonaService, DaytonaServiceFactory, DaytonaServiceFailure } from './service.js';
import { readApiKey } from './validate.js';

/**
 * The explicit cleanup of the installation's Daytona images, with the rules of the Lambda adapter (`lambda/image-cleanup.ts`). Only images
 * NAMED `factory-<installation>-<32 hex>` are considered (Daytona images carry no labels). An image is IN USE, and never deleted, while the
 * environment of a Work records it, a boot that has not ended runs from it, or it is still `pending` or `building`. The plan reads; only
 * `confirm` deletes. `imageArn` of an item is the Daytona image id.
 */
const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const describe = (failure: DaytonaServiceFailure) => [failure.kind, failure.detail].filter(Boolean).join(': ').slice(0, 400);

export async function cleanupDaytonaInstallationImages({
  root,
  service: factory,
  profile,
  image,
  confirm,
}: {
  root: string;
  service: DaytonaServiceFactory;
  profile: DaytonaProfile;
  image?: string | undefined;
  confirm: boolean;
}): Promise<ImageCleanupResult> {
  const unavailable = (detail: string): ImageCleanupResult => ({ status: 'unavailable', code: 'IMAGE_INVENTORY_UNAVAILABLE', detail, images: [] });
  const apiKey = await readApiKey(root, profile.apiKeyFile);
  if (!apiKey) return unavailable(`the API key file ${profile.apiKeyFile} is unreadable`);
  const service = factory({ apiKey });
  // Everything that decides "in use" is read before anything is deleted; one unreadable part plans nothing.
  const prefix = `factory-${profile.installation}-`;
  const listed = await service.images(prefix);
  if (!listed.ok) return unavailable(`listing the images: ${describe(listed.failure)}`);
  const held = await holders(root).catch(() => null);
  if (!held) return unavailable('an image or boot record of a Work is unreadable');
  const named = new RegExp(`^${escaped(prefix)}[a-f0-9]{32}$`);
  const planned = listed.value
    .filter(item => named.test(item.name))
    .map(item => planItem(item, held))
    .sort((left, right) => left.imageName.localeCompare(right.imageName));
  const selected = image === undefined ? planned : planned.filter(item => item.imageName === image);
  const refused = image === undefined ? null : refusal(image, selected);
  if (refused) return refused;
  if (!confirm) return { status: 'planned', images: selected };
  const failed = await removeImages(service, selected);
  return { status: 'cleaned', ...(failed ? { code: 'IMAGE_CLEANUP_INCOMPLETE' as const } : {}), images: selected };
}

type Holders = { works: { workId: string; imageId: string }[]; running: Map<string, number> };

/** The Works whose environment records an image, and the boots that have not ended, per image id. An unreadable record throws. */
async function holders(root: string): Promise<Holders> {
  const works: Holders['works'] = [];
  const running = new Map<string, number>();
  for (const environment of await listLambdaEnvironments(root, 'daytona')) {
    const record = await readDaytonaWorkImage(root, environment);
    if (record) works.push({ workId: record.workId, imageId: record.imageId });
    for (const boot of await listLambdaBoots(root, environment, 'daytona'))
      if (boot.phase !== 'ended') running.set(boot.imageId, (running.get(boot.imageId) ?? 0) + 1);
  }
  return { works, running };
}

function planItem(item: DaytonaImage, { works, running }: Holders): ImageCleanupItem {
  const holding = [...new Set(works.filter(work => work.imageId === item.id).map(work => work.workId))].sort();
  const count = running.get(item.id) ?? 0;
  const building = item.status === 'pending' || item.status === 'building';
  return {
    imageName: item.name,
    imageArn: item.id,
    state: item.status,
    works: holding,
    running: count,
    decision: holding.length > 0 || count > 0 || building ? 'in-use' : 'removable',
  };
}

/** A named image that is not the installation's, or is in use, refuses the whole command. */
function refusal(image: string, selected: ImageCleanupItem[]): ImageCleanupResult | null {
  const [only] = selected;
  if (!only) return { status: 'refused', code: 'IMAGE_NOT_FOUND', detail: `${image} is not an image of this installation.`, images: [] };
  if (only.decision !== 'in-use') return null;
  const detail =
    only.works.length > 0
      ? `held by Work ${only.works.join(', ')}`
      : only.running > 0
        ? `${only.running} Sandbox(es) still run from it`
        : 'it is still being built';
  return { status: 'refused', code: 'IMAGE_IN_USE', images: selected, detail };
}

/** Deletes every removable image of the plan, marking each item's outcome; `true` when a deletion failed. */
async function removeImages(service: DaytonaService, selected: ImageCleanupItem[]): Promise<boolean> {
  let failed = false;
  for (const item of selected) {
    if (item.decision !== 'removable') {
      item.outcome = 'kept';
      continue;
    }
    const removed = await service.deleteImage(item.imageArn);
    if (removed.ok || removed.failure.kind === 'not-found') item.outcome = 'removed';
    else {
      item.outcome = 'failed';
      item.detail = `deleting the image: ${describe(removed.failure)}`;
      failed = true;
    }
  }
  return failed;
}
