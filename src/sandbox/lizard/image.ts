import { createHash } from 'node:crypto';
import { mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { ustarArchive } from '../daytona/tar.js';
import { readApiKey } from '../api-key-file.js';
import type { EnvironmentRef, EnvironmentRequest, PrepareResult } from '../prepare.js';
import { releaseGuestAgent } from '../lambda/agent.js';
import { lambdaGuestPin, renderFactoryDirectoryImage, type GuestAgentSource } from '../lambda/guest-image.js';
import {
  buildFailureCause,
  builtDigests,
  causeLimit,
  checkDeclaration,
  identityOf,
  parseReport,
  readVerification,
  unmetItems,
  verificationPath,
  writeRecord,
  type Verification,
} from '../lambda/image.js';
import { recordLambdaImageBuild } from '../lambda/image-ledger.js';
import { installationTagKey, workTagKey } from '../lambda/installation.js';
import { generateSessionKey } from '../lambda/transport.js';
import { bootRootfs, doctorInRootfs, lizardRootfs } from './chroot.js';
import { describeFailure, oneLine } from './failure.js';
import type { LizardProfile } from './profile.js';
import type { LizardSandbox, LizardService, LizardServiceFactory, LizardServiceFailure, LizardSize, LizardSnapshot } from './service.js';

/**
 * How Prepare waits on Lizard: one read of the snapshot every `intervalSeconds`; a build that has left no state `buildTimeoutSeconds` after
 * it was requested refuses the Work, and a snapshot still being taken after `snapshotTimeoutSeconds` leaves the next Prepare to find it (it
 * is never built a second time). `now` and `sleep` are injected so tests move the account's clock.
 */
export type LizardImageWait = {
  intervalSeconds: number;
  buildTimeoutSeconds: number;
  snapshotTimeoutSeconds: number;
  now: () => number;
  sleep: (milliseconds: number) => Promise<void>;
};
export const defaultLizardImageWait: LizardImageWait = Object.freeze({
  intervalSeconds: 10,
  buildTimeoutSeconds: 1800,
  snapshotTimeoutSeconds: 1800,
  now: Date.now,
  sleep: (milliseconds: number) =>
    new Promise<void>(resolve => {
      setTimeout(resolve, milliseconds);
    }),
});

/**
 * The build Sandbox: Lizard's `base` template (it carries `docker` and a running `dockerd`) at a size of its own, whatever the size of the
 * Work's boots, with the Factory's metadata and a deadline after which Lizard deletes it even if this host died. A snapshot restores at any
 * size, so the size of a boot is never part of what is built.
 */
const buildSandbox = Object.freeze({ template: 'base', size: 'small' as LizardSize, deleteAfterSeconds: 3600 });
/** How long the build Sandbox may take to start. */
const buildStartSeconds = 300;
/**
 * The verification Sandbox: restored from the snapshot and deleted by Lizard at `deleteAfterSeconds` whatever happens to this host. Its start
 * is awaited `startSeconds`; the doctor's worst case (501 s with every command at its limit, `WorstCase` in agent/doctor) runs over the
 * native exec afterwards, so a stuck tool is a refusal with its reason, never a verification without a report.
 */
const verificationWaits = Object.freeze({ deleteAfterSeconds: 900, startSeconds: 300 });

/** Where the build Sandbox keeps the context it receives and what its own docker leaves for the Prepare to read. */
const buildDirectory = '/build';
const contextPath = `${buildDirectory}/context.tar`;
const buildScriptPath = `${buildDirectory}/build.sh`;
const statePath = `${buildDirectory}/state`;
const logPath = `${buildDirectory}/log`;
const imageIdPath = `${buildDirectory}/image-id`;

/**
 * The script the build Sandbox runs, detached from the native exec: the pinned `.factory/` directory with the Factory's tail is built by its
 * own `dockerd`, the image is exported into the rootfs a snapshot saves (the native exec ends a command at 600 s), and the image and the
 * build cache are deleted before the snapshot, so the snapshot carries neither. It ends by naming the state the Prepare polls; a failing
 * step writes `failed` instead, with the cause left in the log.
 */
const buildScript = `build() {
  set -e
  mkdir -p ${buildDirectory} ${lizardRootfs}
  rm -rf ${buildDirectory}/context
  mkdir -p ${buildDirectory}/context
  tar -xf ${contextPath} -C ${buildDirectory}/context
  docker build --tag factory-environment ${buildDirectory}/context
  docker image inspect --format '{{.Id}}' factory-environment > ${imageIdPath}
  docker create --name factory-rootfs factory-environment > /dev/null
  docker export factory-rootfs | tar -xf - -C ${lizardRootfs}
  docker rm --force factory-rootfs > /dev/null
  docker rmi --force factory-environment > /dev/null
  docker builder prune --all --force > /dev/null
  rm -rf ${buildDirectory}/context
}
if build > ${logPath} 2>&1; then echo rootfs > ${statePath}; else echo failed > ${statePath}; fi
`;

/**
 * The release pin of a Lizard environment: the guest users and directory and the agent's hash, with the agent's role as the image's command
 * (`boot`: Lizard has no lifecycle hooks). The base of the environment is the repository's Dockerfile's choice.
 */
const lizardPinSha256 = (agentSha256: string) =>
  createHash('sha256')
    .update(
      JSON.stringify({
        adapter: 'lizard',
        user: lambdaGuestPin.user,
        reviewer: lambdaGuestPin.reviewer,
        directory: lambdaGuestPin.directory,
        role: 'boot',
        agentSha256,
      }),
    )
    .digest('hex');

/**
 * The environment key of a Lizard snapshot = (repository, hash of the declaration, release pin). The profile's `size` is NOT part of it: a
 * snapshot restores at any size. Neither is the region: a snapshot only restores in its own project and region, so the same name elsewhere is
 * another snapshot.
 */
const lizardImageKey = (repositoryId: number, declarationSha256: string, pinSha256: string) =>
  createHash('sha256')
    .update(JSON.stringify({ version: 1, repositoryId, declarationSha256, pinSha256 }))
    .digest('hex');

/**
 * The snapshot record of a Work (`<root>/lizard/works/<environment>/image.json`): what its later Prepares and its boots use. The identity
 * carries the id of the image `docker build` produced (`imageDigest`), because a `docker export` carries no registry digest.
 */
const workImageSchema = z.strictObject({
  version: z.literal(1),
  workId: z.string().min(1),
  environment: z.string().regex(/^env-[a-f0-9]{64}$/),
  key: z.string().regex(/^[a-f0-9]{64}$/),
  snapshotName: z.string().min(1),
  snapshotId: z.string().min(1),
  region: z.string().min(1),
  repositoryId: z.number().int(),
  declarationSha256: z.string().regex(/^[a-f0-9]{64}$/),
  pinSha256: z.string().regex(/^[a-f0-9]{64}$/),
  artifactSha256: z.string().regex(/^[a-f0-9]{64}$/),
  packages: z.record(z.string(), z.string()),
  images: z.array(z.strictObject({ reference: z.string(), digest: z.string() })),
  /** The id of the image the `docker build` of this key produced; `null` when no record of its build survives. */
  imageDigest: z.string().nullable(),
});
export type LizardWorkImage = z.infer<typeof workImageSchema>;
const workImagePath = async (root: string, environment: string) => join(await realpath(root), 'lizard', 'works', environment, 'image.json');

/**
 * When this host asked for the build of a key (`<root>/lizard/images/<key>/build.json`): one Prepare claims it before creating the build
 * Sandbox, and another Prepare of the same key that finds it fresh waits for that build instead of building the same key a second time.
 */
const buildRecordSchema = z.strictObject({ version: z.literal(1), requestedAt: z.number() });
const buildRecordPath = async (root: string, key: string) => join(await realpath(root), 'lizard', 'images', key, 'build.json');

/** The instant of the build of a key this host recorded; `null` when there is none (or it is unreadable). */
async function readBuildRecord(path: string): Promise<number | null> {
  try {
    return buildRecordSchema.parse(JSON.parse(await readFile(path, 'utf8'))).requestedAt;
  } catch {
    return null;
  }
}

/** The snapshot recorded for a Work's environment; `null` when it never completed a Prepare. An unreadable record throws (never guessed). */
export async function readLizardWorkImage(root: string, environment: EnvironmentRef): Promise<LizardWorkImage | null> {
  let text: string;
  try {
    text = await readFile(await workImagePath(root, environment), 'utf8');
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return null;
    throw error;
  }
  return workImageSchema.parse(JSON.parse(text));
}

const refusal = (code: string, detail: string): PrepareResult => ({ status: 'failure', code, detail: detail.slice(0, causeLimit) });
const failed = (detail: string, code = 'ENVIRONMENT_BASE_PREPARATION_FAILED') => refusal(code, detail);
const incomplete = (detail: string) => refusal('ENVIRONMENT_BASE_PREPARATION_INCOMPLETE', detail);
const unreachable = (step: string, failure: LizardServiceFailure) => incomplete(`${step}: ${describeFailure(failure)}`);
const verificationIncomplete = (detail: string) => incomplete(`Verifying the Environment contract: ${detail}`);
const unmet = (detail: string) => refusal('ENVIRONMENT_CONTRACT_UNMET', detail);
const isRefusal = (value: object | null): value is PrepareResult => value !== null && 'code' in value;
const sentence = (text: string) => `${text.charAt(0).toUpperCase()}${text.slice(1)}`;

/** What a build left for its Prepare: the id of the image it built and the bases its log resolved. */
type BuiltImage = { imageId: string; bases: { reference: string; digest: string }[] };

/** The build ledger is consumption evidence, not a step of Prepare: a line that cannot be written never fails or repeats a build. */
const ledger = ({ root, key, name, workId, wait }: ImageInput, event: 'requested' | 'created' | 'failed') =>
  recordLambdaImageBuild(root, { at: new Date(wait.now()).toISOString(), event, key, name, workId }, 'lizard').catch(() => {
    // The ledger is consumption evidence: a line that cannot be written never fails or repeats a build.
  });

/**
 * The account's settle of a snapshot this host asked for, recorded in the build ledger: `created` once it is ready, `failed` when the
 * snapshot itself ended unusable (never for a wait that gave up before the account settled it).
 */
async function settledWithLedger(input: ImageInput, first: LizardSnapshot): Promise<LizardSnapshot | PrepareResult> {
  const settled = await awaitSettledSnapshot({ wait: input.wait, name: input.name, service: input.service }, first);
  if (isRefusal(settled)) {
    if (settled.status === 'failure' && settled.code === 'ENVIRONMENT_BUILD_FAILED') await ledger(input, 'failed');
  } else await ledger(input, 'created');
  return settled;
}

type ImageInput = {
  root: string;
  workId: string;
  profile: LizardProfile;
  service: LizardService;
  wait: LizardImageWait;
  environment: EnvironmentRequest;
  environmentRef: EnvironmentRef;
  key: string;
  name: string;
  pinSha256: string;
  context: Uint8Array;
};

/**
 * "Preparar" under the Lizard adapter: guarantees the snapshot of the Work's environment key, with the rules of the other adapters.
 *
 * - The snapshot is named from the key under the installation prefix (`factory-<installation>-<key>`), the only mark of the Installation a
 *   snapshot carries (snapshots have no metadata). A ready one is reused, one being taken is waited for, and only a missing one is built.
 * - Without one, a `base` Sandbox of a fixed size, with the Installation's metadata and a deadline that deletes it, receives the pinned
 *   `.factory/` directory with the Factory's tail, builds and exports the image, deletes the image and the Docker cache, is saved as the
 *   snapshot and is killed. The identity records the id of the image the `docker build` produced.
 * - A Work that already completed a Prepare keeps the snapshot recorded for it; if that snapshot is gone the Work is refused, never moved to
 *   another one.
 * - A failed build refuses with `ENVIRONMENT_BUILD_FAILED` and the cause read from the build log. A refusal of the Lizard account (its plan,
 *   the size, the region, the creation rate) refuses with the cause the API named.
 * - A snapshot is verified once per key: a throwaway Sandbox restored from it boots the environment exactly as a Work would (`chroot.ts`) and
 *   runs the agent's doctor. An unmet contract deletes the snapshot and refuses every Work of the key with `ENVIRONMENT_CONTRACT_UNMET` and
 *   every item, until the Operator's retry builds it again.
 *
 * Refusal codes are the environment-preparation ones Control already treats (the adapter is not named to Control):
 * `ENVIRONMENT_BASE_PREPARATION_FAILED` (definitive for this key), `ENVIRONMENT_BASE_PREPARATION_INCOMPLETE` (not concluded: the account could
 * not be read or changed, or the build is still running), `ENVIRONMENT_BUILD_FAILED` (the failing step and its bounded output) and
 * `ENVIRONMENT_CONTRACT_UNMET` (every item not met).
 */
export async function prepareLizardImage({
  root,
  workId,
  profile,
  service: factory,
  environment,
  retry = false,
  wait = defaultLizardImageWait,
  agent: agentSource = releaseGuestAgent,
}: {
  root: string;
  workId: string;
  profile: LizardProfile;
  service: LizardServiceFactory;
  environment?: EnvironmentRequest | undefined;
  retry?: boolean | undefined;
  wait?: LizardImageWait | undefined;
  /** The Factory agent copied into a new snapshot (the release's by default). */
  agent?: GuestAgentSource | undefined;
}): Promise<PrepareResult> {
  const request = checkRequest(workId, environment);
  if ('status' in request) return request;
  const apiKey = await readApiKey(root, profile.apiKeyFile);
  if (apiKey === null) return incomplete(`The Lizard API key file ${profile.apiKeyFile} is missing, unreadable or not private; run doctor for the next step.`);
  const service = factory({ apiKey, projectId: profile.projectId });
  const environmentRef = `env-${createHash('sha256').update(workId).digest('hex')}` as EnvironmentRef;
  const earlier = await startedSnapshot({ root, workId, environment: environmentRef, service, wait });
  if (earlier) return earlier;
  // Lizard's Sandboxes are x86_64: the agent copied into the environment is that architecture's.
  const agent = await agentSource('x86_64');
  if (!agent)
    return failed(
      'The Factory agent for amd64 is not part of this release; no snapshot is built without it (a development checkout has none: run a built release).',
    );
  const pinSha256 = lizardPinSha256(agent.sha256);
  const key = lizardImageKey(request.environment.repositoryId, request.environment.sha256, pinSha256);
  const name = `factory-${profile.installation}-${key.slice(0, 32)}`;
  try {
    const context = ustarArchive(renderFactoryDirectoryImage(request.checked, agent, lambdaGuestPin, 'boot'));
    const input: ImageInput = {
      root,
      workId,
      profile,
      service,
      wait,
      environment: request.environment,
      environmentRef,
      key,
      name,
      pinSha256,
      context,
    };
    return await settledSnapshot(input, retry);
  } catch (error) {
    return refusal('ENVIRONMENT_DECLARATION_INVALID', (error as Error).message);
  }
}

/** The Work's request re-checked before anything is contacted: its identity and its pinned `.factory/` directory. */
function checkRequest(workId: string, environment: EnvironmentRequest | undefined) {
  if (typeof workId !== 'string' || !workId || workId.length > 256) return { status: 'failure' as const, code: 'WORK_ID_INVALID' };
  if (!environment) return refusal('ENVIRONMENT_NOT_PINNED', 'The Lizard adapter builds the snapshot from the pinned .factory/ directory; this Work has none.');
  const declared = checkDeclaration(environment);
  return declared.valid ? { environment, checked: declared.checked } : declared.refusal;
}

/** The snapshot this Work already started with, whatever its declaration or the release pin are now; `null` when it has none yet. */
async function startedSnapshot({
  root,
  workId,
  environment,
  service,
  wait,
}: {
  root: string;
  workId: string;
  environment: EnvironmentRef;
  service: LizardService;
  wait: LizardImageWait;
}): Promise<PrepareResult | null> {
  let recorded: LizardWorkImage | null;
  try {
    recorded = await readLizardWorkImage(root, environment);
  } catch {
    return { status: 'failure', code: 'ENVIRONMENT_CONFIGURATION_MISMATCH', detail: 'the snapshot record of this Work is unreadable' };
  }
  if (!recorded) return null;
  if (recorded.workId !== workId)
    return { status: 'failure', code: 'ENVIRONMENT_CONFIGURATION_MISMATCH', detail: 'the snapshot record does not belong to this Work' };
  const current = await service.snapshot(recorded.snapshotId);
  if (!current.ok && current.failure.kind !== 'not-found') return unreachable('reading the snapshot of this Work', current.failure);
  if (!current.ok) return failed(`The snapshot this Work started with (${recorded.snapshotName}) no longer exists; a Work is never moved to another snapshot.`);
  // A snapshot still being taken is waited for, never built again: this Work already started with it.
  const settled = await awaitSettledSnapshot({ wait, name: recorded.snapshotName, service }, current.value);
  return isRefusal(settled) ? settled : { status: 'success', environment, base: identityOf(recorded, true) };
}

/**
 * The snapshot of the Work's key as Lizard has it, or `null` when it has none yet; a refusal instead when the key cannot be read, when a
 * snapshot of it does not meet the contract, or when the Operator's retry could not replace a refused one.
 */
async function snapshotOfKey(input: ImageInput, retry: boolean): Promise<LizardSnapshot | null | PrepareResult> {
  const refused = await refusedByRecord(input, retry);
  if (refused) return refused;
  const found = await input.service.snapshot(input.name);
  if (!found.ok && found.failure.kind !== 'not-found') return unreachable('reading the snapshot', found.failure);
  if (!found.ok) return null;
  // The retry replaces a snapshot the key was refused for, never one that is ready (a Work already started with it) or being taken.
  return retry && failedSnapshot(found.value) ? forgetRefused(input) : found.value;
}

/** The snapshot is one no Work can boot from: anything but ready or still being taken. */
const failedSnapshot = (snapshot: LizardSnapshot) => snapshot.status !== 'ready' && snapshot.status !== 'building';

/**
 * What was verified of a snapshot of this key refuses every Work of it until the Operator's retry builds it again; `null` when nothing was
 * refused, or when the retry replaced it (the key is then built again).
 */
async function refusedByRecord(input: ImageInput, retry: boolean): Promise<PrepareResult | null> {
  const recorded = await readVerification(input.root, input.key, 'lizard');
  if (recorded?.contract !== 'unmet') return null;
  if (!retry) return unmet(`The image does not meet the Environment contract: ${unmetItems(recorded.items)}`);
  return forgetRefused(input);
}

/** Reads the snapshot of the key until it is settled for this Work: reused, waited for, built, refused or, by the retry, built again. */
async function settledSnapshot(input: ImageInput, retry: boolean): Promise<PrepareResult> {
  const known = await snapshotOfKey(input, retry);
  if (isRefusal(known)) return known;
  if (known === null) {
    const missing = await builtOrWaited(input);
    return isRefusal(missing) ? missing : readySnapshot(input, missing.snapshot, missing.built, missing.builtHere);
  }
  const settled = await settledWithLedger(input, known);
  return isRefusal(settled) ? settled : readySnapshot(input, settled, null, false);
}

/**
 * No snapshot of the key yet: this host builds it, or waits for the build another Prepare of the same key already started here, so one key
 * is never built twice for two Works.
 */
async function builtOrWaited(input: ImageInput): Promise<{ snapshot: LizardSnapshot; built: BuiltImage | null; builtHere: boolean } | PrepareResult> {
  const claimed = await claimBuild(input);
  if (isRefusal(claimed)) return claimed;
  if ('other' in claimed) {
    const snapshot = await awaitOtherBuild(input, claimed.other);
    return isRefusal(snapshot) ? snapshot : { snapshot, built: null, builtHere: false };
  }
  await ledger(input, 'requested');
  const built = await buildSnapshot(input).finally(() => releaseBuild(input, claimed.own));
  if (!isRefusal(built)) return { ...built, builtHere: built.built !== null };
  // A build the account or docker answered with a failure is how this installation's build ended: the ledger says so, never `requested`.
  if (built.status === 'failure' && built.code === 'ENVIRONMENT_BUILD_FAILED') await ledger(input, 'failed');
  return built;
}

/** `own`: this Prepare builds the key; `other`: the instant of a build of it another Prepare here started and is still inside. */
async function claimBuild(input: ImageInput): Promise<{ own: number } | { other: number } | PrepareResult> {
  const path = await buildRecordPath(input.root, input.key);
  const known = await readBuildRecord(path);
  if (known !== null && input.wait.now() - known < input.wait.buildTimeoutSeconds * 1000) return { other: known };
  // A build whose Prepare ended without removing its record (a dead host) is not waited for: the key is built again.
  if (known !== null)
    await rm(path, { force: true }).catch(() => {
      // A stale record that cannot be removed is found again just below: the Prepare then ends incomplete, saying the build did not
      // finish in time, and asks to Prepare again.
    });
  return createBuildRecord(input, path);
}

/**
 * The record created EXCLUSIVELY: two Prepares of the same key that read it absent in the same instant both come here, and only one creates
 * it (`wx`). The other finds `EEXIST` and waits for that build, so one key is never built twice by a race.
 */
async function createBuildRecord(input: ImageInput, path: string): Promise<{ own: number } | { other: number } | PrepareResult> {
  const own = input.wait.now();
  try {
    await mkdir(join(path, '..'), { recursive: true, mode: 0o700 });
    await writeFile(path, JSON.stringify({ version: 1, requestedAt: own }), { mode: 0o600, flag: 'wx' });
    return { own };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') return incomplete(`The build of ${input.name} could not be recorded on this host; Prepare again.`);
    const known = await readBuildRecord(path);
    // Without the record to wait for (another Prepare removed its stale one meanwhile) this Prepare never builds beside it: it asks for a
    // next Prepare, which claims the key alone.
    return known === null ? incomplete(`The build of ${input.name} is claimed by another Prepare of this host; Prepare again.`) : { other: known };
  }
}

/** The build record is this Prepare's to remove, unless another Prepare of the key wrote its own meanwhile. */
async function releaseBuild(input: ImageInput, own: number): Promise<void> {
  const path = await buildRecordPath(input.root, input.key).catch(() => null);
  if (path !== null && (await readBuildRecord(path)) === own)
    await rm(path, { force: true }).catch(() => {
      // A record left behind expires with its build timeout: until then the next Prepare of the key waits for the snapshot of this
      // build, and after it the record is removed as stale.
    });
}

/** The snapshot of a key another Prepare on this host is building: the Work waits for it instead of building the key a second time. */
async function awaitOtherBuild(input: ImageInput, requestedAt: number): Promise<LizardSnapshot | PrepareResult> {
  const deadline = requestedAt + (input.wait.buildTimeoutSeconds + input.wait.snapshotTimeoutSeconds) * 1000;
  for (;;) {
    const found = await input.service.snapshot(input.name);
    if (found.ok) return settledWithLedger(input, found.value);
    if (found.failure.kind !== 'not-found') return unreachable('reading the snapshot of the build in progress', found.failure);
    if (input.wait.now() >= deadline)
      return incomplete(`The build of ${input.name} another Prepare started did not finish within its time; Prepare again builds the key.`);
    await input.wait.sleep(input.wait.intervalSeconds * 1000);
  }
}

/** The Operator's explicit retry: the refused snapshot of the key is deleted with what was recorded of it, and the key is built again. */
async function forgetRefused(input: ImageInput): Promise<PrepareResult | null> {
  const found = await input.service.snapshot(input.name);
  if (!found.ok && found.failure.kind !== 'not-found') return unreachable('reading the refused snapshot', found.failure);
  if (found.ok) {
    const removed = await input.service.deleteSnapshot(found.value.id);
    if (!removed.ok && removed.failure.kind !== 'not-found') return unreachable(`removing the refused snapshot ${input.name}`, removed.failure);
  }
  await rm(await verificationPath(input.root, input.key, 'lizard'), { force: true });
  return null;
}

/**
 * The snapshot of the key settled: one already ready is answered at once, one still being taken is polled to its end (the Work waits for
 * it instead of building the same key a second time), and one taken and refused is answered as the failure it is.
 */
async function awaitSettledSnapshot(
  { wait, name, service }: { wait: LizardImageWait; name: string; service: LizardService },
  first: LizardSnapshot,
): Promise<LizardSnapshot | PrepareResult> {
  const deadline = wait.now() + wait.snapshotTimeoutSeconds * 1000;
  let snapshot = first;
  while (snapshot.status === 'building') {
    if (wait.now() >= deadline)
      return incomplete(`The snapshot ${name} is still being taken after ${wait.snapshotTimeoutSeconds} s; Prepare again recognises it (no second build).`);
    await wait.sleep(wait.intervalSeconds * 1000);
    const read = await service.snapshot(snapshot.id);
    if (!read.ok) return unreachable('reading the snapshot being taken', read.failure);
    snapshot = read.value;
  }
  if (snapshot.status === 'ready') return snapshot;
  return failed(`The snapshot ${name} is ${snapshot.status}${snapshot.error ? `: ${oneLine(snapshot.error)}` : ''}`, 'ENVIRONMENT_BUILD_FAILED');
}

/**
 * The build of a missing key, in its own `base` Sandbox: the context written into the Sandbox (the native exec has no stdin), the detached
 * script polled through the state it leaves, the snapshot taken and awaited, and the Sandbox killed whatever happened. Lizard deletes it on
 * its own at its deadline as well.
 */
async function buildSnapshot(input: ImageInput): Promise<{ snapshot: LizardSnapshot; built: BuiltImage | null } | PrepareResult> {
  // What was verified of an earlier snapshot of this key says nothing about the one built now.
  await rm(await verificationPath(input.root, input.key, 'lizard'), { force: true });
  const created = await input.service.createSandbox({
    template: buildSandbox.template,
    size: buildSandbox.size,
    region: input.profile.region,
    metadata: { [installationTagKey]: input.profile.installation, [workTagKey]: input.workId },
    deleteAfterSeconds: buildSandbox.deleteAfterSeconds,
  });
  if (!created.ok) return failed(`The build Sandbox of ${input.name} was not created: ${describeFailure(created.failure)}`);
  const id = created.value.id;
  try {
    const running = await awaitState(input, id, 'running', buildStartSeconds, 'the build Sandbox');
    if (isRefusal(running)) return running;
    const context = await input.service.writeFile(id, contextPath, input.context);
    if (!context.ok) return unreachable('writing the build context', context.failure);
    const script = await input.service.writeFile(id, buildScriptPath, Buffer.from(buildScript, 'utf8'));
    if (!script.ok) return unreachable('writing the build script', script.failure);
    const started = await input.service.run(id, ['/bin/sh', '-c', `setsid /bin/sh ${buildScriptPath} > /dev/null 2>&1 </dev/null &`]);
    if (!started.ok) return unreachable('starting the build', started.failure);
    const built = await awaitBuild(input, id);
    if (isRefusal(built)) return built;
    const snapshot = await snapshotTaken(input, id);
    // A snapshot another Prepare of the key saved first is not this build's export: the identity says so instead of naming this image.
    return isRefusal(snapshot) ? snapshot : { snapshot: snapshot.snapshot, built: snapshot.own ? built.image : null };
  } finally {
    await input.service.deleteSandbox(id).catch(() => {
      // The build Sandbox is deleted by Lizard on its own at its deadline.
    });
  }
}

/**
 * The snapshot of the build, taken and awaited; a name another Prepare of the key saved first (a conflict) is waited for, never taken
 * twice, so a tight race between two Prepares still leaves one build.
 */
async function snapshotTaken(input: ImageInput, id: string): Promise<{ snapshot: LizardSnapshot; own: boolean } | PrepareResult> {
  const taken = await input.service.takeSnapshot({ sandboxId: id, name: input.name });
  if (taken.ok) {
    const snapshot = await settledWithLedger(input, taken.value);
    return isRefusal(snapshot) ? snapshot : { snapshot, own: true };
  }
  if (taken.failure.kind !== 'conflict') return failed(`The snapshot of ${input.name} was not taken: ${describeFailure(taken.failure)}`);
  const existing = await input.service.snapshot(input.name);
  if (!existing.ok) return unreachable('reading the snapshot another Prepare saved first', existing.failure);
  const snapshot = await settledWithLedger(input, existing.value);
  return isRefusal(snapshot) ? snapshot : { snapshot, own: false };
}

/** A snapshot of the key that is ready: verified (once per key), then recorded for this Work. */
async function readySnapshot(input: ImageInput, snapshot: LizardSnapshot, built: BuiltImage | null, builtHere: boolean): Promise<PrepareResult> {
  const verification = await verified(input, snapshot, built);
  if (isRefusal(verification)) return verification;
  if (verification.contract === 'unmet') {
    // A snapshot that does not serve as the environment is worth nothing: it is deleted, and every later Work of the key is refused until
    // the Operator's retry builds it again.
    await input.service.deleteSnapshot(snapshot.id).catch(() => {
      // The refusal is recorded either way; the Operator's retry deletes the refused snapshot before it builds the key again.
    });
    return unmet(`The image does not meet the Environment contract: ${unmetItems(verification.items)}`);
  }
  const record: LizardWorkImage = {
    version: 1,
    workId: input.workId,
    environment: input.environmentRef,
    key: input.key,
    snapshotName: input.name,
    snapshotId: snapshot.id,
    region: snapshot.region,
    repositoryId: input.environment.repositoryId,
    declarationSha256: input.environment.sha256,
    pinSha256: input.pinSha256,
    artifactSha256: createHash('sha256').update(input.context).digest('hex'),
    packages: Object.fromEntries(verification.items.flatMap(item => (item.found ? [[item.id, item.found]] : []))),
    images: verification.bases,
    imageDigest: verification.imageDigest,
  };
  try {
    await writeRecord(await workImagePath(input.root, input.environmentRef), record);
  } catch {
    return {
      status: 'indeterminate',
      code: 'ENVIRONMENT_PREPARATION_INCOMPLETE',
      detail: 'the snapshot is ready but its record for this Work could not be written',
    };
  }
  return { status: 'success', environment: input.environmentRef, base: identityOf(record, !builtHere) };
}

/**
 * The verification of a ready snapshot: the one recorded for its key, or a new one in a throwaway Sandbox restored from it. `built` is what
 * this Prepare's own build left; a snapshot another Prepare built has no build facts here, and the identity then says so (`null`).
 */
async function verified(input: ImageInput, snapshot: LizardSnapshot, built: BuiltImage | null): Promise<Verification | PrepareResult> {
  const known = await readVerification(input.root, input.key, 'lizard');
  if (known) return recordedOrMerged(input, known, built);
  const report = await verifyContract(input, snapshot);
  if (isRefusal(report)) return report;
  const verification: Verification = { version: 1, key: input.key, ...report, imageDigest: built?.imageId ?? null, bases: built?.bases ?? [] };
  try {
    await writeRecord(await verificationPath(input.root, input.key, 'lizard'), verification);
  } catch {
    return incomplete('the snapshot was verified but its record could not be written');
  }
  return verification;
}

/**
 * The verification another Prepare recorded for the key. Prepares of one key can verify it at the same time: the record keeps the id of the
 * build that produced the snapshot, whichever of them wrote it first.
 */
async function recordedOrMerged(input: ImageInput, known: Verification, built: BuiltImage | null): Promise<Verification> {
  if (built === null || known.imageDigest !== null) return known;
  const merged: Verification = { ...known, imageDigest: built.imageId, bases: built.bases.length ? built.bases : known.bases };
  await writeRecord(await verificationPath(input.root, input.key, 'lizard'), merged).catch(() => {
    // This Work gets the merged identity; a later one reads the recorded verification, whose identity then says it is unknown.
  });
  return merged;
}

/**
 * The Environment contract checked INSIDE the snapshot: a throwaway Sandbox restored from it boots the environment exactly as a Work does (the
 * rootfs of `chroot.ts`, with a payload of public material only) and the agent's doctor reports over the native exec. The Sandbox is deleted
 * whatever happened, and Lizard deletes it on its own at its deadline. A boot that fails means the snapshot does not serve as the environment.
 */
async function verifyContract(input: ImageInput, snapshot: LizardSnapshot) {
  const created = await input.service.createSandbox({
    template: buildSandbox.template,
    snapshotId: snapshot.id,
    // A snapshot restores at any size; the profile's size is the one the Work's own boots will ask for.
    size: input.profile.size,
    region: snapshot.region,
    metadata: { [installationTagKey]: input.profile.installation, [workTagKey]: input.workId },
    deleteAfterSeconds: verificationWaits.deleteAfterSeconds,
  });
  if (!created.ok) return verificationIncomplete(`the verification Sandbox was not created (${describeFailure(created.failure)})`);
  const id = created.value.id;
  try {
    const running = await awaitState(input, id, 'running', verificationWaits.startSeconds, 'the verification Sandbox');
    if (isRefusal(running)) return running;
    const booted = await bootRootfs(argv => input.service.run(id, argv), {
      payload: { builder: generateSessionKey().publicKey, boot: `verify-${input.key.slice(0, 12)}` },
    });
    // A snapshot that cannot boot the agent does not serve as the environment: it is worth nothing, and it is deleted.
    if (!booted.ok) {
      await input.service.deleteSnapshot(snapshot.id).catch(() => {
        // Nothing recorded the snapshot as verified: the next Prepare of the key verifies it again, is refused the same way and deletes it.
      });
      return failed(`The image did not boot the Factory agent: ${booted.detail}.`, 'ENVIRONMENT_CONTRACT_UNMET');
    }
    const ran = await input.service.run(id, doctorInRootfs());
    if (!ran.ok) return verificationIncomplete(`the doctor did not run (${describeFailure(ran.failure)})`);
    return parseReport(ran.value.stdout) ?? verificationIncomplete('the report of the doctor is unreadable');
  } finally {
    await input.service.deleteSandbox(id).catch(() => {
      // The verification Sandbox is deleted by Lizard on its own at its deadline.
    });
  }
}

/** The states in which a Sandbox of the Factory's will not run: deleted by its deadline, or stopped by the platform. */
export const lizardEndedStates = new Set(['deleted', 'stopped', 'error', 'failed']);

/** Reads a Sandbox until it is in `state`; a Sandbox Lizard no longer has, or one that ended, ends the wait with its refusal. */
async function awaitState(input: ImageInput, id: string, state: string, seconds: number, what: string): Promise<LizardSandbox | PrepareResult> {
  const deadline = input.wait.now() + seconds * 1000;
  for (;;) {
    const read = await input.service.sandbox(id);
    if (!read.ok) {
      if (read.failure.kind === 'not-found') return failed(`${sentence(what)} no longer exists before it reached ${state}.`);
      return unreachable(`reading ${what}`, read.failure);
    }
    if (read.value.state === state) return read.value;
    if (lizardEndedStates.has(read.value.state)) return failed(`${sentence(what)} is ${read.value.state} before it reached ${state}.`);
    if (input.wait.now() >= deadline) return incomplete(`${sentence(what)} did not reach ${state} within ${seconds} s (${read.value.state}).`);
    await input.wait.sleep(input.wait.intervalSeconds * 1000);
  }
}

/** The detached build followed through the state it leaves: `rootfs` with the id of the image it built, or `failed` with the cause. */
async function awaitBuild(input: ImageInput, id: string): Promise<{ image: BuiltImage } | PrepareResult> {
  const deadline = input.wait.now() + input.wait.buildTimeoutSeconds * 1000;
  for (;;) {
    const state = await input.service.readFile(id, statePath);
    if (state.ok) {
      const word = state.value.content.trim().split(/\s+/)[0];
      if (word === 'rootfs') {
        const image = await builtImage(input, id);
        return image ?? failed(`The docker build of ${input.name} named no image id in ${imageIdPath}; the snapshot of an unidentifiable build is not kept.`);
      }
      if (word === 'failed') {
        return failed(`The docker build of ${input.name} failed: ${await failureCause(input, id)}`, 'ENVIRONMENT_BUILD_FAILED');
      }
      return incomplete(`The build of ${input.name} left an unreadable state (${oneLine(state.value.content)}).`);
    }
    if (state.failure.kind !== 'not-found') return unreachable('reading the build state', state.failure);
    const alive = await input.service.sandbox(id);
    if (!alive.ok && alive.failure.kind === 'not-found')
      return incomplete(
        `The build Sandbox of ${input.name} is gone before the build finished: what it built is unknown; its next Prepare builds the snapshot.`,
      );
    if (input.wait.now() >= deadline)
      return failed(
        `The build of ${input.name} did not finish within ${input.wait.buildTimeoutSeconds} s; its next Prepare builds the snapshot.`,
        'ENVIRONMENT_BUILD_FAILED',
      );
    await input.wait.sleep(input.wait.intervalSeconds * 1000);
  }
}

/** What the build left: its image id, exactly as `docker image inspect` printed it, and the bases its log resolved; `null` without both. */
async function builtImage(input: ImageInput, id: string): Promise<{ image: BuiltImage } | null> {
  const idRead = await input.service.readFile(id, imageIdPath);
  if (!idRead.ok || !/^sha256:[a-f0-9]{64}$/.test(idRead.value.content.trim())) return null;
  const log = await input.service.readFile(id, logPath);
  return { image: { imageId: idRead.value.content.trim(), bases: log.ok ? builtDigests([log.value.content]).bases : [] } };
}

/** The cause of a failed build, from the log it left in the Sandbox; without a readable log, why the cause is not known here. */
async function failureCause(input: ImageInput, id: string): Promise<string> {
  const log = await input.service.readFile(id, logPath);
  if (!log.ok) return `the build log could not be read (${describeFailure(log.failure)}), so the cause is not known here.`;
  return buildFailureCause([log.value.content]) ?? 'the build log names no failing step.';
}
