import { createHash } from 'node:crypto';
import { readFile, realpath, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import type { EnvironmentRef, EnvironmentRequest, PrepareResult } from '../prepare.js';
import { releaseGuestAgent } from '../lambda/agent.js';
import { lambdaGuestPin, renderFactoryDirectoryImage, type GuestAgentSource } from '../lambda/guest-image.js';
import {
  builtDigests,
  buildFailureCause,
  causeLimit,
  checkDeclaration,
  identityOf,
  parseReport,
  readVerification,
  unmetItems,
  verificationPath,
  writeRecord,
  type CheckedDeclaration,
  type Verification,
} from '../lambda/image.js';
import { recordLambdaImageBuild } from '../lambda/image-ledger.js';
import { installationTagKey, workTagKey } from '../lambda/installation.js';
import { generateSessionKey } from '../lambda/transport.js';
import type { DaytonaProfile } from './profile.js';
import type { DaytonaImage, DaytonaService, DaytonaServiceFactory, DaytonaServiceFailure } from './service.js';
import { ustarArchive } from './tar.js';
import { readApiKey } from '../api-key-file.js';
import { amd64Region } from './validate.js';

/**
 * How Prepare waits on Daytona: one read every `intervalSeconds`. A build that is still `pending` or `building` `buildTimeoutSeconds` after
 * it was requested refuses the Work (Daytona keeps a build it cannot allocate pending forever). `now` and `sleep` are injected so tests
 * move the organization's clock.
 */
export type DaytonaImageWait = { intervalSeconds: number; buildTimeoutSeconds: number; now: () => number; sleep: (milliseconds: number) => Promise<void> };
export const defaultDaytonaImageWait: DaytonaImageWait = Object.freeze({
  intervalSeconds: 10,
  buildTimeoutSeconds: 1800,
  now: Date.now,
  sleep: (milliseconds: number) =>
    new Promise<void>(resolve => {
      setTimeout(resolve, milliseconds);
    }),
});

/**
 * The verification Sandbox: deleted by Daytona at `deleteAfterSeconds` whatever happens to this host; its start is awaited `reportSeconds`,
 * then the doctor runs. `deleteAfterSeconds` holds that wait and the doctor's worst case (501 s with every command at its limit,
 * `WorstCase` in agent/doctor), so a stuck tool is a refusal with its reason, never a verification without a report.
 */
const verificationWaits = Object.freeze({ deleteAfterSeconds: 900, reportSeconds: 300 });
const directory = lambdaGuestPin.directory;

/**
 * The release pin of a Daytona image: the guest users and directory, the agent's role as the image's command and the agent's hash. The base
 * of the container is the repository's Dockerfile's choice.
 */
const daytonaPinSha256 = (agentSha256: string) =>
  createHash('sha256')
    .update(JSON.stringify({ adapter: 'daytona', user: lambdaGuestPin.user, reviewer: lambdaGuestPin.reviewer, directory, role: 'boot', agentSha256 }))
    .digest('hex');

/**
 * The environment key of a Daytona image = (repository, hash of the declaration, release pin). Of the profile, only the architecture is a
 * property of the image (always amd64); size and boot fields belong to each Sandbox.
 */
const daytonaImageKey = (repositoryId: number, declarationSha256: string, pinSha256: string) =>
  createHash('sha256')
    .update(JSON.stringify({ version: 1, repositoryId, declarationSha256, pinSha256, image: { architecture: 'amd64' } }))
    .digest('hex');

/** The image record of a Work (`<root>/daytona/works/<environment>/image.json`): what its later Prepares and its boots use. */
const workImageSchema = z.strictObject({
  version: z.literal(1),
  workId: z.string().min(1),
  environment: z.string().regex(/^env-[a-f0-9]{64}$/),
  key: z.string().regex(/^[a-f0-9]{64}$/),
  imageName: z.string().min(1),
  imageId: z.string().min(1),
  region: z.string().min(1),
  repositoryId: z.number().int(),
  declarationSha256: z.string().regex(/^[a-f0-9]{64}$/),
  pinSha256: z.string().regex(/^[a-f0-9]{64}$/),
  artifactSha256: z.string().regex(/^[a-f0-9]{64}$/),
  packages: z.record(z.string(), z.string()),
  images: z.array(z.strictObject({ reference: z.string(), digest: z.string() })),
  imageDigest: z.string().nullable(),
});
export type DaytonaWorkImage = z.infer<typeof workImageSchema>;
const workImagePath = async (root: string, environment: string) => join(await realpath(root), 'daytona', 'works', environment, 'image.json');

/** The image recorded for a Work's environment; `null` when it never completed a Prepare. An unreadable record throws (never guessed). */
export async function readDaytonaWorkImage(root: string, environment: EnvironmentRef): Promise<DaytonaWorkImage | null> {
  let text: string;
  try {
    text = await readFile(await workImagePath(root, environment), 'utf8');
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return null;
    throw error;
  }
  return workImageSchema.parse(JSON.parse(text));
}

/** When the build of a key was requested, as this host first saw it (`<root>/daytona/images/<key>/build.json`): the start of its timeout. */
const buildRecordSchema = z.strictObject({ version: z.literal(1), requestedAt: z.number() });
const buildRecordPath = async (root: string, key: string) => join(await realpath(root), 'daytona', 'images', key, 'build.json');

const describe = (failure: DaytonaServiceFailure) => [failure.kind, failure.detail].filter(Boolean).join(' ');
const refusal = (code: string, detail: string): PrepareResult => ({ status: 'failure', code, detail: detail.slice(0, causeLimit) });
const failed = (detail: string, code = 'ENVIRONMENT_BASE_PREPARATION_FAILED') => refusal(code, detail);
const incomplete = (detail: string) => refusal('ENVIRONMENT_BASE_PREPARATION_INCOMPLETE', detail);
const unreachable = (step: string, failure: DaytonaServiceFailure) => incomplete(`${step}: ${describe(failure)}`);
const verificationIncomplete = (detail: string) => incomplete(`Verifying the Environment contract: ${detail}`);
const unmet = (detail: string) => refusal('ENVIRONMENT_CONTRACT_UNMET', detail);
const isRefusal = (value: object): value is PrepareResult => 'status' in value;
const settling = (image: DaytonaImage) => image.status === 'pending' || image.status === 'building';

type ImageInput = {
  root: string;
  workId: string;
  profile: DaytonaProfile;
  service: DaytonaService;
  wait: DaytonaImageWait;
  environment: EnvironmentRequest;
  checked: CheckedDeclaration;
  environmentRef: EnvironmentRef;
  key: string;
  name: string;
  pinSha256: string;
  context: Uint8Array;
};

/**
 * "Preparar" under the Daytona adapter: guarantees the Daytona image of the Work's environment key, with the rules of the Lambda adapter.
 *
 * - The image name is derived from the key under the installation prefix: a ready image is reused, one in build is waited for, and only a
 *   missing one is built (amd64, in the region of the CPU catalog, from the pinned `.factory/` directory and the Factory's tail).
 * - A Work that already completed a Prepare keeps the image recorded for it; if that image is gone the Work is refused.
 * - A failed build, or one still pending or building at the build timeout, refuses with `ENVIRONMENT_BUILD_FAILED` and the cause; only
 *   `retry` (the Operator's explicit retry) deletes the image and builds the same key again.
 * - An image is verified once per key: a throwaway Sandbox of it runs the agent's doctor through a command run of its own, and is deleted.
 *   An unmet contract refuses every Work of the key with `ENVIRONMENT_CONTRACT_UNMET` until the retry builds it again.
 */
export async function prepareDaytonaImage({
  root,
  workId,
  profile,
  service: factory,
  environment,
  retry = false,
  wait = defaultDaytonaImageWait,
  agent: agentSource = releaseGuestAgent,
}: {
  root: string;
  workId: string;
  profile: DaytonaProfile;
  service: DaytonaServiceFactory;
  environment?: EnvironmentRequest | undefined;
  retry?: boolean | undefined;
  wait?: DaytonaImageWait | undefined;
  /** The Factory agent copied into a new image (the release's by default). */
  agent?: GuestAgentSource | undefined;
}): Promise<PrepareResult> {
  const request = checkRequest(workId, environment);
  if ('status' in request) return request;
  const apiKey = await readApiKey(root, profile.apiKeyFile);
  if (apiKey === null) return incomplete(`The Daytona API key file ${profile.apiKeyFile} is missing, unreadable or not private; run doctor for the next step.`);
  const service = factory({ apiKey });
  const environmentRef = `env-${createHash('sha256').update(workId).digest('hex')}` as EnvironmentRef;
  const earlier = await startedImage(root, workId, environmentRef, service);
  if (earlier) return earlier;
  const input = await imageOfKey({ root, workId, profile, service, wait, environmentRef, ...request }, agentSource);
  return 'status' in input ? input : settleImage(input, retry);
}

/** The Work's request re-checked before anything is contacted: its identity and its pinned `.factory/` directory. */
function checkRequest(workId: string, environment: EnvironmentRequest | undefined) {
  if (typeof workId !== 'string' || !workId || workId.length > 256) return { status: 'failure' as const, code: 'WORK_ID_INVALID' };
  if (!environment) return refusal('ENVIRONMENT_NOT_PINNED', 'The Daytona adapter builds the image from the pinned .factory/ directory; this Work has none.');
  const declared = checkDeclaration(environment);
  return declared.valid ? { environment, checked: declared.checked } : declared.refusal;
}

/** The key, name and build context of the Work's image, with the release's agent; refused when the release has no amd64 agent. */
async function imageOfKey(
  input: Omit<ImageInput, 'key' | 'name' | 'pinSha256' | 'context'>,
  agentSource: GuestAgentSource,
): Promise<ImageInput | PrepareResult> {
  const agent = await agentSource('x86_64');
  if (!agent)
    return failed(
      'The Factory agent for amd64 is not part of this release; no image is built without it (a development checkout has none: run a built release).',
    );
  const pinSha256 = daytonaPinSha256(agent.sha256);
  const key = daytonaImageKey(input.environment.repositoryId, input.environment.sha256, pinSha256);
  try {
    const context = ustarArchive(renderFactoryDirectoryImage(input.checked, agent, lambdaGuestPin, 'boot'));
    return { ...input, key, name: `factory-${input.profile.installation}-${key.slice(0, 32)}`, pinSha256, context };
  } catch (error) {
    return refusal('ENVIRONMENT_DECLARATION_INVALID', (error as Error).message);
  }
}

/** The image this Work already started with, whatever its declaration or the release pin are now; `null` when it has none yet. */
async function startedImage(root: string, workId: string, environment: EnvironmentRef, service: DaytonaService): Promise<PrepareResult | null> {
  let recorded: DaytonaWorkImage | null;
  try {
    recorded = await readDaytonaWorkImage(root, environment);
  } catch {
    return { status: 'failure', code: 'ENVIRONMENT_CONFIGURATION_MISMATCH', detail: 'the image record of this Work is unreadable' };
  }
  if (!recorded) return null;
  if (recorded.workId !== workId)
    return { status: 'failure', code: 'ENVIRONMENT_CONFIGURATION_MISMATCH', detail: 'the image record does not belong to this Work' };
  const current = await service.image(recorded.imageId);
  if (current.ok && current.value.status === 'ready') return { status: 'success', environment, base: identityOf(recorded, true) };
  if (!current.ok && current.failure.kind !== 'not-found') return unreachable('reading the image of this Work', current.failure);
  return failed(
    `The Daytona image this Work started with (${recorded.imageName}) ${current.ok ? `is ${current.value.status}` : 'no longer exists'}; a Work is never moved to another image.`,
  );
}

/** Reads the image of the key until it is settled for this Work: reused, waited for, built, refused or, by the retry, built again. */
async function settleImage(input: ImageInput, retry: boolean): Promise<PrepareResult> {
  let builtHere = false;
  // Only the Operator's explicit retry replaces a refused image, once, under the same key.
  let replace = retry;
  for (;;) {
    const found = await input.service.image(input.name);
    if (!found.ok) {
      const absent = await absentImage(input, found.failure, builtHere);
      if (absent) return absent;
      builtHere = true;
      continue;
    }
    const outcome = await settledImage(input, found.value, builtHere);
    if (!replace || builtHere || !replaceable(outcome)) return outcome;
    replace = false;
    const removed = await removeImage(input, found.value);
    if (removed) return removed;
  }
}
const replaceable = (outcome: PrepareResult) =>
  outcome.status === 'failure' && (outcome.code === 'ENVIRONMENT_BUILD_FAILED' || outcome.code === 'ENVIRONMENT_CONTRACT_UNMET');

/** No image of the key could be read: it is built, unless this Prepare already asked for it. */
async function absentImage(input: ImageInput, failure: DaytonaServiceFailure, builtHere: boolean): Promise<PrepareResult | null> {
  if (failure.kind !== 'not-found') return unreachable('reading the image', failure);
  if (builtHere) return incomplete(`The image ${input.name} was requested but Daytona does not show it yet; Prepare again recognises it.`);
  return requestBuild(input);
}

/** One image of the key: awaited while it builds, then verified when ready or refused with the cause of its failure. */
async function settledImage(input: ImageInput, found: DaytonaImage, builtHere: boolean): Promise<PrepareResult> {
  const image = settling(found) ? await awaitBuild(input, found) : found;
  // An image has a `status` too: it is told from a refusal by its id.
  if (!('id' in image)) return image;
  if (image.status === 'ready') {
    await ledger(input, 'created');
    return readyImage(input, image, builtHere);
  }
  if (image.status === 'failed') {
    await ledger(input, 'failed');
    return failed(await failureCause(input.service, image), 'ENVIRONMENT_BUILD_FAILED');
  }
  return incomplete(`The image ${input.name} is ${image.status}; Prepare again once Daytona settles it.`);
}

/** Asks for ONE build of the key. `conflict`: another Prepare requested it meanwhile, and it is then simply read. */
async function requestBuild(input: ImageInput): Promise<PrepareResult | null> {
  const { root, key, name, service, wait, context } = input;
  const catalog = await service.cpuCatalog();
  if (!catalog.ok) return unreachable('reading the CPU catalog', catalog.failure);
  const region = amd64Region(catalog.value);
  if (region === null) return failed('The Daytona CPU catalog of this organization has no region that runs amd64; no image is built.');
  // What was verified of an earlier image of this key says nothing about the one built now; its timeout starts now.
  await rm(await verificationPath(root, key, 'daytona'), { force: true });
  await writeRecord(await buildRecordPath(root, key), { version: 1, requestedAt: wait.now() });
  const built = await service.buildImage({ name, region, dockerfile: 'Dockerfile', context });
  if (!built.ok && built.failure.kind !== 'conflict') return unreachable('requesting the image build', built.failure);
  if (built.ok) await ledger(input, 'requested');
  return null;
}

/** The build ledger is consumption evidence, not a step of Prepare: a line that cannot be written never fails or repeats a build. */
const ledger = ({ root, key, name, workId, wait }: ImageInput, event: 'requested' | 'created' | 'failed') =>
  recordLambdaImageBuild(root, { at: new Date(wait.now()).toISOString(), event, key, name, workId }, 'daytona').catch(() => {
    // The ledger is consumption evidence: a line that cannot be written never fails or repeats a build.
  });

/** When the build of the key was requested; the first sighting is recorded when this host did not request it. */
async function buildRequestedAt(root: string, key: string, now: number): Promise<number> {
  const path = await buildRecordPath(root, key);
  try {
    return buildRecordSchema.parse(JSON.parse(await readFile(path, 'utf8'))).requestedAt;
  } catch {
    await writeRecord(path, { version: 1, requestedAt: now });
    return now;
  }
}

/** Reads a building image until it settles; past the build timeout the Work is refused (the build is left to the Operator's retry). */
async function awaitBuild({ root, key, name, service, wait }: ImageInput, first: DaytonaImage): Promise<DaytonaImage | PrepareResult> {
  const deadline = (await buildRequestedAt(root, key, wait.now())) + wait.buildTimeoutSeconds * 1000;
  let image = first;
  while (settling(image)) {
    if (wait.now() >= deadline)
      return failed(
        image.status === 'pending'
          ? `Daytona did not allocate the build of ${name} within ${wait.buildTimeoutSeconds} s (still pending): the organization has no build capacity for it. Retry once Daytona can build.`
          : `The build of ${name} did not finish within ${wait.buildTimeoutSeconds} s. Retry to build it again.`,
        'ENVIRONMENT_BUILD_FAILED',
      );
    await wait.sleep(wait.intervalSeconds * 1000);
    const read = await service.image(image.id);
    if (!read.ok) return unreachable('reading the image build', read.failure);
    image = read.value;
  }
  return image;
}

/** The cause of a failed build, from its log; without a readable log, Daytona's own reason and why the cause is unknown. */
async function failureCause(service: DaytonaService, image: DaytonaImage): Promise<string> {
  const reason = image.error ?? 'The image build failed.';
  const logs = await service.buildLogs(image.id);
  if (!logs.ok) return `Daytona image build failed: ${reason} The build log could not be read (${describe(logs.failure)}), so the cause is not known here.`;
  const cause = buildFailureCause([logs.value]);
  return `Daytona image build failed: ${cause ?? `${reason} The build log names no failing step.`}`;
}

/** The Operator's retry: the refused image is deleted with what was recorded of its key. */
async function removeImage({ root, key, name, service }: ImageInput, image: DaytonaImage): Promise<PrepareResult | null> {
  const removed = await service.deleteImage(image.id);
  if (!removed.ok && removed.failure.kind !== 'not-found') return unreachable(`removing the refused image ${name}`, removed.failure);
  await rm(await verificationPath(root, key, 'daytona'), { force: true });
  await rm(await buildRecordPath(root, key), { force: true });
  return null;
}

/** A ready image: verified (once per key), then recorded for this Work. */
async function readyImage(input: ImageInput, image: DaytonaImage, builtHere: boolean): Promise<PrepareResult> {
  const verification = await verified(input, image);
  if (isRefusal(verification)) return verification;
  if (verification.contract === 'unmet') return unmet(`The image does not meet the Environment contract: ${unmetItems(verification.items)}`);
  const { root, workId, environment, environmentRef, key, name, pinSha256, context } = input;
  const record: DaytonaWorkImage = {
    version: 1,
    workId,
    environment: environmentRef,
    key,
    imageName: name,
    imageId: image.id,
    region: image.region,
    repositoryId: environment.repositoryId,
    declarationSha256: environment.sha256,
    pinSha256,
    artifactSha256: createHash('sha256').update(context).digest('hex'),
    packages: Object.fromEntries(verification.items.flatMap(item => (item.found ? [[item.id, item.found]] : []))),
    images: verification.bases,
    imageDigest: verification.imageDigest,
  };
  try {
    await writeRecord(await workImagePath(root, environmentRef), record);
  } catch {
    return {
      status: 'indeterminate',
      code: 'ENVIRONMENT_PREPARATION_INCOMPLETE',
      detail: 'the image is ready but its record for this Work could not be written',
    };
  }
  return { status: 'success', environment: environmentRef, base: identityOf(record, !builtHere) };
}

/** The verification of a ready image: the one recorded for its key, or a new one in a throwaway Sandbox. */
async function verified(input: ImageInput, image: DaytonaImage): Promise<Verification | PrepareResult> {
  const { root, key, service } = input;
  const known = await readVerification(root, key, 'daytona');
  if (known) return known;
  const report = await verifyContract(input, image);
  if (isRefusal(report)) return report;
  const logs = await service.buildLogs(image.id);
  const verification: Verification = { version: 1, key, ...report, ...builtDigests(logs.ok ? [logs.value] : []) };
  try {
    await writeRecord(await verificationPath(root, key, 'daytona'), verification);
  } catch {
    return incomplete('the image was verified but its record could not be written');
  }
  return verification;
}

/**
 * The Environment contract checked INSIDE a ready image: a Sandbox of it boots the agent with a payload of public material only (a session
 * key nobody holds), the agent's doctor runs as one command of its own and its report is read. The Sandbox is deleted whatever happened,
 * and Daytona deletes it on its own at `deleteAfterSeconds`. A Sandbox that ends before it starts means the image does not run the agent.
 */
async function verifyContract({ service, profile, wait, workId, key }: ImageInput, image: DaytonaImage) {
  const created = await service.createSandbox({
    image: image.id,
    region: image.region,
    cpu: profile.cpu,
    memoryGiB: profile.memoryGiB,
    diskGiB: profile.diskGiB,
    labels: { [installationTagKey]: profile.installation, [workTagKey]: workId },
    env: { FACTORY_BOOT_PAYLOAD: JSON.stringify({ builder: generateSessionKey().publicKey, boot: `verify-${key.slice(0, 12)}` }) },
    deleteAfterSeconds: verificationWaits.deleteAfterSeconds,
  });
  if (!created.ok) return verificationIncomplete(`the verification Sandbox was not created (${describe(created.failure)})`);
  try {
    return await doctorReport(service, created.value.id, wait);
  } finally {
    await service.deleteSandbox(created.value.id).catch(() => {
      // The verification Sandbox is deleted by Daytona on its own at its deadline.
    });
  }
}

const endedStates = new Set(['stopped', 'error', 'build_failed', 'destroying', 'destroyed']);
/** What Daytona says of a Sandbox now: a Sandbox it does not find is gone; `null` when it could not be read. */
async function sandboxState(service: DaytonaService, id: string): Promise<string | null> {
  const sandbox = await service.sandbox(id);
  if (sandbox.ok) return sandbox.value.state;
  return sandbox.failure.kind === 'not-found' ? 'destroyed' : null;
}

/** Waits for the verification Sandbox to start, then runs the doctor in it. */
async function doctorReport(service: DaytonaService, id: string, wait: DaytonaImageWait): Promise<Pick<Verification, 'contract' | 'items'> | PrepareResult> {
  const deadline = wait.now() + verificationWaits.reportSeconds * 1000;
  for (;;) {
    const state = await sandboxState(service, id);
    if (state === 'started') break;
    if (state !== null && endedStates.has(state)) return unmet(`The image did not run the Factory agent: the verification Sandbox is ${state}.`);
    if (wait.now() >= deadline) return verificationIncomplete(`the Sandbox did not start within ${verificationWaits.reportSeconds} s (${state ?? 'unread'})`);
    await wait.sleep(wait.intervalSeconds * 1000);
  }
  const ran = await service.run(id, [`${directory}/factory-agent`, 'doctor']);
  if (!ran.ok) return verificationIncomplete(`the doctor did not run (${describe(ran.failure)})`);
  return parseReport(ran.value.output) ?? verificationIncomplete('the report of the doctor is unreadable');
}
