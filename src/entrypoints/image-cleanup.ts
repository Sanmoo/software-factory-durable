import { realpath } from 'node:fs/promises';
import { resolve } from 'node:path';
import { readConfiguration } from './configuration.js';
import {
  cleanupImages as cleanupAdapterImages,
  type DaytonaServiceFactory,
  type ImageCleanupItem,
  type ImageCleanupResult,
  type LambdaServiceFactory,
  type LizardServiceFactory,
} from '../sandbox/index.js';

/**
 * v2 ticket 15 (V2-33): `factory cleanup-images [<image name>] [--yes]`, the explicit cleanup of the installation's images (Lambda MicroVM
 * images, Daytona images, Lizard snapshots). It is an installation command (images are shared by Works with the same environment key), run by
 * the CLI itself like `doctor`, with the installation's validated configuration. Without `--yes` it shows the plan and changes nothing; with it, every
 * removable image (or the named one) is deleted. An image in use is never deleted: naming one is refused with `IMAGE_IN_USE`. Each
 * configured adapter with images answers, and the report joins their answers; each image names its adapter.
 *
 * `lambdaService`, `daytonaService`, `lizardService`: composition input (the `aws` CLI and the adapters' SDKs by default, the in-memory
 * accounts in tests).
 */
export type ImageCleanupReport =
  | (Omit<ImageCleanupResult, 'images'> & { root: string; images: (ImageCleanupItem & { adapter: string })[] })
  | { status: 'refused'; code: 'CONFIGURATION_INVALID' | 'IMAGE_CLEANUP_NOT_APPLICABLE'; root: string; images: [] };

export async function cleanupImages(
  root: string,
  options: {
    image?: string | undefined;
    confirm: boolean;
    lambdaService?: LambdaServiceFactory;
    daytonaService?: DaytonaServiceFactory;
    lizardService?: LizardServiceFactory;
  },
): Promise<ImageCleanupReport> {
  const canonicalRoot = await realpath(root).catch(() => resolve(root));
  const services = {
    ...(options.lambdaService ? { lambdaService: options.lambdaService } : {}),
    ...(options.daytonaService ? { daytonaService: options.daytonaService } : {}),
    ...(options.lizardService ? { lizardService: options.lizardService } : {}),
  };
  const { configuration } = await readConfiguration(canonicalRoot, services);
  if (!configuration.valid) return { status: 'refused', code: 'CONFIGURATION_INVALID', root: canonicalRoot, images: [] };
  const answers: { adapter: string; result: ImageCleanupResult }[] = [];
  for (const entry of configuration.effective.sandboxes) {
    const result = await cleanupAdapterImages({
      adapter: entry.adapter,
      root: canonicalRoot,
      configuration: entry.configuration,
      image: options.image,
      confirm: options.confirm,
      ...services,
    });
    if (result) answers.push({ adapter: entry.adapter, result });
  }
  // An adapter without images has its environments removed with their Works.
  if (!answers.length) return { status: 'refused', code: 'IMAGE_CLEANUP_NOT_APPLICABLE', root: canonicalRoot, images: [] };
  return { ...joined(answers, options.image), root: canonicalRoot };
}

/**
 * One report from the adapters' answers. A named image is one adapter's at most: the others' `IMAGE_NOT_FOUND` is not an answer. An
 * adapter whose inventory was unreadable makes the whole report `unavailable` (what the others planned or deleted is still listed); else
 * the first code an adapter gave is the report's. A detail names its adapter when more than one answered.
 */
type AdapterAnswer = { adapter: string; result: ImageCleanupResult };
function joined(answers: AdapterAnswer[], image: string | undefined) {
  const found = image === undefined ? answers : answers.filter(answer => answer.result.code !== 'IMAGE_NOT_FOUND');
  const relevant = found.length ? found : answers.slice(0, 1);
  const coded = relevant.find(answer => answer.result.status === 'unavailable') ?? relevant.find(answer => answer.result.code);
  const detail = coded?.result.detail && (relevant.length > 1 ? `${coded.adapter}: ${coded.result.detail}` : coded.result.detail);
  return {
    status: joinedStatus(relevant, coded),
    ...(coded?.result.code ? { code: coded.result.code } : {}),
    ...(detail ? { detail } : {}),
    images: relevant.flatMap(({ adapter, result }) => result.images.map(item => ({ adapter, ...item }))),
  };
}
function joinedStatus(relevant: AdapterAnswer[], coded: AdapterAnswer | undefined): ImageCleanupResult['status'] {
  if (coded?.result.status === 'unavailable' || coded?.result.status === 'refused') return coded.result.status;
  return relevant.some(answer => answer.result.status === 'cleaned') ? 'cleaned' : 'planned';
}

/** 0: planned or cleaned completely; 1: refused, unreadable account or incomplete deletion; 2: no adapter of the installation keeps images. */
export const imageCleanupExitCode = (report: ImageCleanupReport): number =>
  report.code === 'CONFIGURATION_INVALID' || report.code === 'IMAGE_CLEANUP_NOT_APPLICABLE' ? 2 : report.code ? 1 : 0;

export function imageCleanupText(report: ImageCleanupReport): string {
  const lines = report.images.map(
    image =>
      `${image.imageName}: ${image.outcome ?? image.decision} (${image.adapter}, ${image.state}` +
      `${image.works.length ? `; Works ${image.works.join(', ')}` : ''}${image.running ? `; ${image.running} boot(s) running` : ''})${image.detail ? ` — ${image.detail}` : ''}`,
  );
  const head =
    report.status === 'planned'
      ? 'Plan (nothing was changed; repeat with --yes to delete what is removable):'
      : report.status === 'cleaned'
        ? `Cleanup ${report.code ? 'incomplete' : 'done'}:`
        : `${report.code}${'detail' in report && report.detail ? `: ${report.detail}` : ''}`;
  return [head, ...(lines.length || report.status === 'refused' || report.status === 'unavailable' ? lines : ['No image of this installation.'])].join('\n');
}
