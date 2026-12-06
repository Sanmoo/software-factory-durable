import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { imageReferenceParts, validateEnvironmentDeclaration, type EnvironmentBaseIdentity, type EnvironmentFileDeclaration } from '../../contracts/index.js';
import { terminateAndConfirm, type LambdaBootClock } from './cessation.js';
import type { EnvironmentRequest } from '../environment-base.js';
import type { EnvironmentRef, PrepareResult } from '../prepare.js';
import {
  directoryPinSha256,
  guestPinSha256,
  lambdaGuestPin,
  lambdaImageKey,
  lambdaImageName,
  managedBaseImageArn,
  readFactoryDirectory,
  renderFactoryDirectoryImage,
  renderGuestImage,
  type FactoryDirectoryContext,
  type GuestAgentSource,
} from './guest-image.js';
import { installationResources, installationTagKey, workTagKey } from './installation.js';
import type { LambdaProfile } from './profile.js';
import type { LambdaImage, LambdaService, LambdaServiceFailure } from './service.js';
import { guestSshPort, type GuestTransport } from './transport.js';
import { storedZip } from './zip.js';
import { releaseGuestAgent } from './agent.js';
import { recordLambdaImageBuild } from './image-ledger.js';

/**
 * How Prepare waits for a build: one read of the image every `intervalSeconds`, for at most `maxSeconds` (observed builds: 2 min 10 s to
 * succeed, 53 s to fail). `sleep` is injected so tests move a fake clock. A build that outlives the wait is not cancelled: Prepare returns
 * incomplete and the next Prepare finds the same image by its derived name.
 */
export type LambdaImageWait = { intervalSeconds: number; maxSeconds: number; sleep: (milliseconds: number) => Promise<void> };
export const defaultLambdaImageWait: LambdaImageWait = Object.freeze({
  intervalSeconds: 10,
  maxSeconds: 900,
  sleep: (milliseconds: number) =>
    new Promise<void>(resolve => {
      setTimeout(resolve, milliseconds);
    }),
});

/**
 * The image a Work started with, recorded on the host when its first Prepare succeeded (`<root>/lambda/works/<environment>/image.json`).
 * It is what later Prepares of that Work and its boots (ticket 04) use, whatever the declaration or the release pin became meanwhile, and
 * what tells which images still have a Work (ticket 15). Adapter-owned resource metadata, not a second authority for Work state.
 */
const workImageSchema = z.strictObject({
  version: z.literal(1),
  workId: z.string().min(1),
  environment: z.string().regex(/^env-[a-f0-9]{64}$/),
  key: z.string().regex(/^[a-f0-9]{64}$/),
  imageName: z.string().min(1),
  imageArn: z.string().min(1),
  imageVersion: z.string().min(1),
  repositoryId: z.number().int(),
  declarationSha256: z.string().regex(/^[a-f0-9]{64}$/),
  pinSha256: z.string().regex(/^[a-f0-9]{64}$/),
  artifactSha256: z.string().regex(/^[a-f0-9]{64}$/),
  packages: z.record(z.string(), z.string()),
  images: z.array(z.strictObject({ reference: z.string(), digest: z.string() })),
  /** Only for an image built from `.factory/Dockerfile` (see `EnvironmentBaseIdentity`). */
  imageDigest: z.string().nullable().optional(),
});
export type WorkImage = z.infer<typeof workImageSchema>;

const workImagePath = (root: string, environment: string) => join(root, 'lambda', 'works', environment, 'image.json');

/** The image recorded for a Work's environment; `null` when it never completed a Prepare. An unreadable record throws (never guessed). */
export async function readWorkImage(root: string, environment: EnvironmentRef): Promise<WorkImage | null> {
  let text: string;
  try {
    text = await readFile(workImagePath(await realpath(root), environment), 'utf8');
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return null;
    throw error;
  }
  return workImageSchema.parse(JSON.parse(text));
}

async function recordWorkImage(root: string, record: WorkImage) {
  const path = workImagePath(await realpath(root), record.environment);
  await mkdir(join(path, '..'), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${randomUUID()}.tmp`;
  await writeFile(temporary, JSON.stringify(record), { mode: 0o600, flag: 'wx' });
  await rename(temporary, path);
}

async function writeRecord(path: string, value: unknown) {
  await mkdir(join(path, '..'), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${randomUUID()}.tmp`;
  await writeFile(temporary, JSON.stringify(value), { mode: 0o600, flag: 'wx' });
  await rename(temporary, path);
}

/**
 * What the build and the doctor said about the image of one key built from `.factory/Dockerfile`
 * (`<root>/lambda/images/<key>/verification.json`): the contract report of its verification boot and the digests its build log named. Works
 * that reuse the image get the same identity, or the same refusal, without another verification. Discarded whenever the key is built again.
 */
const verificationSchema = z.strictObject({
  version: z.literal(1),
  key: z.string().regex(/^[a-f0-9]{64}$/),
  contract: z.enum(['met', 'unmet']),
  items: z.array(z.strictObject({ id: z.string(), status: z.string(), found: z.string().optional(), minimum: z.string().optional() })),
  imageDigest: z.string().nullable(),
  bases: z.array(z.strictObject({ reference: z.string(), digest: z.string() })),
});
type Verification = z.infer<typeof verificationSchema>;
const verificationPath = async (root: string, key: string) => join(await realpath(root), 'lambda', 'images', key, 'verification.json');
async function readVerification(root: string, key: string): Promise<Verification | null> {
  try {
    return verificationSchema.parse(JSON.parse(await readFile(await verificationPath(root, key), 'utf8')));
  } catch {
    // Absent or unreadable: the image is verified again (a verification only reads the image, it changes nothing).
    return null;
  }
}

/** The doctor's report as the agent served it: untrusted text, kept only in this shape. */
const doctorReportSchema = z.object({
  contract: z.enum(['met', 'unmet']),
  items: z
    .array(
      z.object({
        id: z.string().max(64),
        status: z.string().max(16),
        found: z.string().max(128).optional(),
        minimum: z.string().max(64).optional(),
      }),
    )
    .max(64),
});

/**
 * The digests a successful build log names (BuildKit lines): each base the build resolved (`FROM <reference>@sha256:…`, `resolve
 * <reference>@sha256:…`) and the resulting image (`exporting manifest sha256:…` or `writing image sha256:…`). Nothing is guessed: a log
 * that names no image digest gives `null`.
 */
export function builtDigests(lines: readonly string[]): { imageDigest: string | null; bases: { reference: string; digest: string }[] } {
  const bases = new Map<string, string>();
  let imageDigest: string | null = null;
  for (const line of lines.flatMap(text => text.split('\n'))) {
    for (const match of line.matchAll(/\b(?:FROM|resolve)\s+([^\s@]+)@(sha256:[a-f0-9]{64})/g)) bases.set(match[1]!, match[2]!);
    const image = /\b(?:exporting manifest|writing image)\s+(sha256:[a-f0-9]{64})/.exec(line);
    if (image) imageDigest = image[1]!;
  }
  return { imageDigest, bases: [...bases].map(([reference, digest]) => ({ reference, digest })) };
}

/** Every item of a report that is not `ok`, in one line: `missing: git, sshd; outdated: gh 1.9.0 < 2.0.0; failed: dockerd-starts`. */
function unmetItems(items: Verification['items']): string {
  const groups = new Map<string, string[]>();
  for (const item of items.filter(entry => entry.status !== 'ok'))
    groups.set(item.status, [
      ...(groups.get(item.status) ?? []),
      item.status === 'outdated' && item.found ? `${item.id} ${item.found} < ${item.minimum ?? '?'}` : item.id,
    ]);
  return [...groups].map(([status, ids]) => `${status}: ${ids.join(', ')}`).join('; ');
}

/** A verification boot: start, report and end, all bounded; the MicroVM ends at `maximumDurationSeconds` whatever happens to this host. */
const verificationWaits = Object.freeze({ maximumDurationSeconds: 600, reportSeconds: 300, intervalSeconds: 5 });

const causeLimit = 400;
const buildFailedCode = { file: 'ENVIRONMENT_BASE_PREPARATION_FAILED', directory: 'ENVIRONMENT_BUILD_FAILED' } as const;
const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim();

/**
 * The cause of a failed build, from its log (BuildKit output). The API only says "The container image build failed."; the log ends with
 * a block ` > [n/m] RUN ...:` followed by the output of the failing step, which is what the Operator needs (the package and version apk
 * refused). Without such a block, the last `error:`/`ERROR:` line. `null` when the log names no failure. One bounded line.
 */
export function buildFailureCause(lines: readonly string[]): string | null {
  const text = lines.flatMap(line => line.split('\n')).map(line => line.trimEnd());
  const marker = text.findLastIndex(line => /^\s*> \[/.test(line));
  let cause: string | undefined;
  if (marker >= 0) {
    const end = text.findIndex((line, index) => index > marker && /^-{4,}$/.test(line.trim()));
    const output = text
      .slice(marker + 1, end < 0 ? undefined : end)
      .map(line => line.replace(/^\d+\.\d+ /, ''))
      .filter(line => line.trim());
    cause = oneLine([text[marker]!.replace(/^\s*> /, ''), ...output].join(' '));
  } else {
    const error = text.findLast(line => /(^|\s)error:/i.test(line));
    if (error) cause = oneLine(error.replace(/^#\d+ (\d+\.\d+ )?/, ''));
  }
  return cause ? cause.slice(0, causeLimit) : null;
}

const describe = (failure: LambdaServiceFailure) => [failure.kind, failure.action, failure.detail].filter(Boolean).join(' ');

/** The pinned declaration re-validated with the production validator, and its identity; anything else is refused with the cause. */
type CheckedDeclaration =
  { kind: 'file'; declaration: EnvironmentFileDeclaration } | { kind: 'directory'; context: Extract<FactoryDirectoryContext, { ok: true }> };
function checkDeclaration(environment: EnvironmentRequest): { valid: true; checked: CheckedDeclaration } | { valid: false; refusal: PrepareResult } {
  const declaration: unknown = environment.declaration;
  const refuse = (detail: string) => ({ valid: false as const, refusal: { status: 'failure' as const, code: 'ENVIRONMENT_DECLARATION_INVALID', detail } });
  const errors = (list: { path: string; message: string }[]) =>
    refuse(
      list
        .map(error => `${error.path}: ${error.message}`)
        .join('; ')
        .slice(0, causeLimit),
    );
  let checked: CheckedDeclaration;
  // A `.factory/` directory pin exists only where Control read the directory (the cutover switch on); the file pin otherwise.
  if (declaration && typeof declaration === 'object' && 'files' in declaration) {
    const context = readFactoryDirectory(environment);
    if (!context.ok) return errors(context.errors);
    checked = { kind: 'directory', context };
  } else {
    const validated = validateEnvironmentDeclaration(declaration);
    if (!validated.valid) return errors(validated.errors);
    checked = { kind: 'file', declaration: validated.declaration };
  }
  if (!/^[a-f0-9]{64}$/.test(environment.sha256) || !Number.isSafeInteger(environment.repositoryId)) return refuse('declaration identity invalid');
  return { valid: true, checked };
}

/** The build context with the release's agent for `architecture` (the running release's by default); `null` when there is none. */
async function buildContext(source: GuestAgentSource = releaseGuestAgent, architecture: LambdaProfile['architecture'], checked: CheckedDeclaration) {
  const agent = await source(architecture);
  if (!agent) return null;
  if (checked.kind === 'directory') return { agent, files: renderFactoryDirectoryImage(checked.context, agent), pinSha256: directoryPinSha256(agent.sha256) };
  const rendered = renderGuestImage(checked.declaration, agent);
  return rendered.ok ? { agent, files: rendered.files, pinSha256: guestPinSha256(agent.sha256) } : null;
}

/**
 * V2-02 "Preparar" under the Lambda adapter (V2-27, V2-33): guarantees the MicroVM image of the Work's environment key.
 *
 * - The image name is derived from the key, so every Prepare finds what any earlier one did: an image that exists is reused (`reused`),
 *   one still being built is waited for, and only a missing one is built. Repeating Prepare never starts a second build.
 * - A Work that already completed a Prepare keeps the image recorded for it, whatever declaration or release pin it is given now; if that
 *   image is gone the Work is refused, never moved to another image.
 * - A failed build is a refusal with the cause read from the build log. No other version or image is tried and nothing is retried here:
 *   only `retry` (the Operator's explicit retry) deletes the failed image and builds the same key again.
 * - The build artifact and the image carry the installation tag and the tag of the Work whose Prepare created them. Later Works with the
 *   same key share the image; which Works use an image is on the host, in their records.
 * - An image built from `.factory/Dockerfile` is verified once per key before any Work uses it: one MicroVM of it runs the Factory
 *   agent's doctor over the Environment contract (`verifyContract`). An unmet contract refuses every Work of the key until the Operator's
 *   retry builds it again; the build's digests and the versions the doctor found are the environment's identity.
 *
 * Refusal codes are the environment-preparation ones Control already treats (the adapter is not named to Control):
 * `ENVIRONMENT_BASE_PREPARATION_FAILED` (definitive for this key), `ENVIRONMENT_BASE_PREPARATION_INCOMPLETE` (not concluded: the
 * account could not be read or changed, or the build is still running), and for `.factory/Dockerfile` `ENVIRONMENT_BUILD_FAILED` (the
 * failing step and its bounded output) and `ENVIRONMENT_CONTRACT_UNMET` (every item not met). All return after every local step ended.
 */
export async function prepareLambdaImage({
  root,
  workId,
  profile,
  service,
  environment,
  retry = false,
  wait = defaultLambdaImageWait,
  now = Date.now,
  agent: agentSource,
  transport,
  clock,
}: {
  root: string;
  workId: string;
  profile: LambdaProfile;
  service: LambdaService;
  environment?: EnvironmentRequest | undefined;
  retry?: boolean | undefined;
  wait?: LambdaImageWait | undefined;
  /** v2 ticket 14: the instant written in the build ledger (tests give the fake clock). */ now?: (() => number) | undefined;
  /** The Factory agent copied into a new image (the release's by default). */ agent?: GuestAgentSource | undefined;
  /** How a verification boot reads the doctor's report, and its clock (only images built from `.factory/Dockerfile` need them). */
  transport?: GuestTransport | undefined;
  clock?: LambdaBootClock | undefined;
}): Promise<PrepareResult> {
  if (typeof workId !== 'string' || !workId || workId.length > 256) return { status: 'failure', code: 'WORK_ID_INVALID' };
  if (!environment)
    return {
      status: 'failure',
      code: 'ENVIRONMENT_NOT_PINNED',
      detail: 'The Lambda adapter builds the MicroVM image from the pinned .factory/environment.yaml; this Work has none.',
    };
  const declared = checkDeclaration(environment);
  if (!declared.valid) return declared.refusal;
  const { checked } = declared;
  const failed = (detail: string, code = 'ENVIRONMENT_BASE_PREPARATION_FAILED'): PrepareResult => ({
    status: 'failure',
    code,
    detail: detail.slice(0, causeLimit),
  });
  const incomplete = (detail: string): PrepareResult => ({
    status: 'failure',
    code: 'ENVIRONMENT_BASE_PREPARATION_INCOMPLETE',
    detail: detail.slice(0, causeLimit),
  });
  const unreachable = (step: string, failure: LambdaServiceFailure) =>
    incomplete(`${step}: ${failure.kind === 'no-identity' ? 'the AWS profile yields no identity ' : ''}${describe(failure)}`);
  const environmentRef = `env-${createHash('sha256').update(workId).digest('hex')}` as EnvironmentRef;
  const success = (record: WorkImage, reused: boolean): PrepareResult => ({ status: 'success', environment: environmentRef, base: identityOf(record, reused) });

  /** The image this Work already started with, whatever its declaration or the release pin are now; `null` when it has none yet. */
  const started = async (): Promise<PrepareResult | null> => {
    let recorded: WorkImage | null;
    try {
      recorded = await readWorkImage(root, environmentRef);
    } catch {
      return { status: 'failure', code: 'ENVIRONMENT_CONFIGURATION_MISMATCH', detail: 'the image record of this Work is unreadable' };
    }
    if (!recorded) return null;
    if (recorded.workId !== workId)
      return { status: 'failure', code: 'ENVIRONMENT_CONFIGURATION_MISMATCH', detail: 'the image record does not belong to this Work' };
    const current = await service.image(recorded.imageArn);
    if (current.ok && current.value.state === 'CREATED') return success(recorded, true);
    if (!current.ok && current.failure.kind !== 'not-found') return unreachable('reading the image of this Work', current.failure);
    return failed(
      `The MicroVM image this Work started with (${recorded.imageName}) ${current.ok ? `is ${current.value.state}` : 'no longer exists'}; a Work is never moved to another image.`,
    );
  };
  const earlier = await started();
  if (earlier) return earlier;

  const rendered = await buildContext(agentSource, profile.architecture, checked);
  if (!rendered)
    return failed(
      `The Factory agent for ${profile.architecture} is not part of this release; no image is built without it (a development checkout has none: run a built release).`,
    );
  const identity = await service.callerIdentity();
  if (!identity.ok) return unreachable('reading the account identity', identity.failure);
  const resources = installationResources(profile, identity.value.account);
  const { pinSha256 } = rendered;
  const key = lambdaImageKey({ repositoryId: environment.repositoryId, declarationSha256: environment.sha256, profile, pinSha256 });
  const name = lambdaImageName(profile.installation, key);
  const imageArn = `arn:aws:lambda:${profile.region}:${identity.value.account}:microvm-image:${name}`;
  const artifact = storedZip(rendered.files);
  const tags = { [installationTagKey]: profile.installation, [workTagKey]: workId };
  const record = (image: LambdaImage, verification: Verification | null): WorkImage => ({
    version: 1,
    workId,
    environment: environmentRef,
    key,
    imageName: name,
    imageArn,
    imageVersion: image.latestActiveImageVersion ?? '1.0',
    repositoryId: environment.repositoryId,
    declarationSha256: environment.sha256,
    pinSha256,
    artifactSha256: createHash('sha256').update(artifact).digest('hex'),
    ...contents(checked, verification),
  });

  // The ledger is consumption evidence, not a step of Prepare: a line that cannot be written never fails or repeats a build.
  const ledger = (event: 'requested' | 'created' | 'failed') =>
    recordLambdaImageBuild(root, { at: new Date(now()).toISOString(), event, key, name, workId }).catch(() => {});
  /** Uploads the artifact and asks for ONE build. `conflict`: another Prepare created the image meanwhile, which is then simply read. */
  const build = async (): Promise<PrepareResult | null> => {
    // What was verified of an earlier image of this key says nothing about the one built now.
    if (checked.kind === 'directory') await rm(await verificationPath(root, key), { force: true });
    const uploaded = await service.putBuildArtifact({ bucket: resources.artifactBucket, key: `${name}.zip`, body: artifact, tags });
    if (!uploaded.ok) return unreachable('uploading the build artifact', uploaded.failure);
    const created = await service.createImage({
      name,
      description: `Software Factory ${profile.installation}: environment ${key.slice(0, 12)} of repository ${environment.repositoryId}`,
      baseImageArn: managedBaseImageArn(profile.region),
      baseImageVersion: lambdaGuestPin.baseImage.version,
      buildRoleArn: resources.buildRoleArn,
      artifactUri: uploaded.value.uri,
      architecture: profile.architecture,
      minimumMemoryMiB: profile.baselineMemoryMiB,
      additionalOsCapabilities: [...profile.additionalOsCapabilities],
      hooks: { ...lambdaGuestPin.hooks },
      tags,
    });
    if (!created.ok && created.failure.kind !== 'conflict') return unreachable('requesting the image build', created.failure);
    // v2 ticket 14 (V2-32): the build THIS Prepare requested, under its environment key. A conflict is another Prepare's build.
    if (created.ok) await ledger('requested');
    return null;
  };
  /** Reads the image until it leaves `state` or the wait ends; `null`: still in that state. */
  const leaves = async (state: 'CREATING' | 'DELETING', first: Awaited<ReturnType<LambdaService['image']>>) => {
    let current = first;
    for (let waited = 0; current.ok && current.value.state === state; waited += wait.intervalSeconds) {
      if (waited >= wait.maxSeconds) return null;
      await wait.sleep(wait.intervalSeconds * 1000);
      current = await service.image(imageArn);
    }
    return current;
  };
  /** The verification of a CREATED image built from `.factory/Dockerfile`: the one recorded for its key, or a new verification boot. */
  const verified = async (image: LambdaImage): Promise<Verification | PrepareResult> => {
    const known = await readVerification(root, key);
    if (known) return known;
    if (!transport || !clock) return incomplete('No guest transport is composed to verify the Environment contract of the image.');
    const report = await verifyContract({ service, transport, clock, imageArn, tags });
    if ('status' in report) return report;
    const log = await service.buildLog(`/aws/lambda-microvms/${image.name}`);
    const verification: Verification = { version: 1, key, ...report, ...builtDigests(log.ok ? log.value : []) };
    try {
      await writeRecord(await verificationPath(root, key), verification);
    } catch {
      return incomplete('the image was verified but its record could not be written');
    }
    return verification;
  };

  /** A CREATED image: verified when built from `.factory/`, then recorded for this Work. */
  const created = async (image: LambdaImage, builtHere: boolean): Promise<PrepareResult> => {
    await ledger('created');
    const verification = checked.kind === 'directory' ? await verified(image) : null;
    if (verification && 'status' in verification) return verification;
    if (verification?.contract === 'unmet')
      return failed(`The image does not meet the Environment contract: ${unmetItems(verification.items)}`, 'ENVIRONMENT_CONTRACT_UNMET');
    const own = record(image, verification);
    try {
      await recordWorkImage(root, own);
    } catch {
      return {
        status: 'indeterminate',
        code: 'ENVIRONMENT_PREPARATION_INCOMPLETE',
        detail: 'the image is ready but its record for this Work could not be written',
      };
    }
    return success(own, !builtHere);
  };

  let builtHere = false;
  let retried = false;
  let current = await service.image(imageArn);
  for (;;) {
    if (!current.ok && current.failure.kind !== 'not-found') return unreachable('reading the image', current.failure);
    if (!current.ok) {
      if (builtHere) return incomplete(`The image ${name} was requested but the service does not show it yet; Prepare again recognises it.`);
      const refusal = await build();
      if (refusal) return refusal;
      builtHere = true;
      current = await service.image(imageArn);
      continue;
    }
    const image = current.value;
    if (image.tags[installationTagKey] !== profile.installation)
      return failed(`An image named ${name} exists without this installation's tag; it is not used.`);
    if (image.state === 'CREATING') {
      const settled = await leaves('CREATING', current);
      if (!settled)
        return incomplete(
          `The image ${name} is still being built after ${wait.maxSeconds} s; the build continues and Prepare again recognises it (no second build).`,
        );
      current = settled;
      continue;
    }
    const retrying = retry && !builtHere && !retried;
    if (image.state === 'CREATED') {
      const settled = await created(image, builtHere);
      // Only an image the doctor refused is built again, and only by the Operator's retry.
      if (!retrying || settled.status !== 'failure' || settled.code !== 'ENVIRONMENT_CONTRACT_UNMET') return settled;
    } else if (image.state === 'CREATE_FAILED') {
      await ledger('failed');
      if (!retrying) return failed(await failureCause(service, image), buildFailedCode[checked.kind]);
    } else return incomplete(`The image ${name} is ${image.state}; Prepare again once the service settles it.`);
    // The Operator's explicit retry: the refused image is replaced under the same key (the service keeps one image per name).
    retried = true;
    // Acceptance finding A18: the failed version is the image's last one, which the service only removes with the whole image.
    const removed = await service.deleteImage(imageArn);
    if (!removed.ok && removed.failure.kind !== 'not-found') return unreachable('removing the failed image', removed.failure);
    const gone = await leaves('DELETING', await service.image(imageArn));
    if (!gone || (gone.ok && gone.value.state === image.state))
      return incomplete(`The failed image ${name} is still being removed; retry again once it is gone.`);
    current = gone;
  }
}

/**
 * The Environment contract checked INSIDE a new image: one MicroVM of it runs with the verification payload, so the Factory agent (the
 * image's command) runs its doctor as root over the image's own root and serves the report on the ingress port; no sshd, user or Docker of
 * the image is needed for that. The MicroVM is ended whatever happened (a MicroVM not seen ended is the inventory's at the next controller
 * start, and ends by itself at its maximum duration). A guest that never reports is incomplete, never a pass.
 */
async function verifyContract({
  service,
  transport,
  clock,
  imageArn,
  tags,
}: {
  service: LambdaService;
  transport: GuestTransport;
  clock: LambdaBootClock;
  imageArn: string;
  tags: Readonly<Record<string, string>>;
}): Promise<Pick<Verification, 'contract' | 'items'> | PrepareResult> {
  const run = await service.runMicrovm({
    imageArn,
    maximumDurationSeconds: verificationWaits.maximumDurationSeconds,
    runHookPayload: JSON.stringify({ doctor: true }),
    tags,
  });
  if (!run.ok) return verificationIncomplete(`the verification MicroVM did not start (${describe(run.failure)})`);
  const { microvmId, endpoint } = run.value;
  try {
    const deadline = clock.now() + verificationWaits.reportSeconds * 1000;
    for (;;) {
      const attempt = await readReport(service, transport, microvmId, endpoint);
      if (!('waiting' in attempt)) return attempt;
      if (clock.now() >= deadline) return verificationIncomplete(`no report after ${verificationWaits.reportSeconds} s (${attempt.waiting})`);
      await clock.sleep(verificationWaits.intervalSeconds * 1000);
    }
  } finally {
    await terminateAndConfirm(service, microvmId, clock).catch(() => {});
  }
}

const verificationIncomplete = (detail: string): PrepareResult => ({
  status: 'failure',
  code: 'ENVIRONMENT_BASE_PREPARATION_INCOMPLETE',
  detail: `Verifying the Environment contract: ${detail}`.slice(0, causeLimit),
});

/** One look at the verification MicroVM: its report, a refusal, or why there is nothing yet (`waiting`). */
async function readReport(
  service: LambdaService,
  transport: GuestTransport,
  microvmId: string,
  endpoint: string,
): Promise<Pick<Verification, 'contract' | 'items'> | PrepareResult | { waiting: string }> {
  const microvm = await service.microvm(microvmId);
  if (!microvm.ok) return { waiting: describe(microvm.failure) };
  // An image whose command is not a working agent never runs: the run hook fails and the MicroVM ends at once.
  if (microvm.value.state === 'TERMINATING' || microvm.value.state === 'TERMINATED')
    return {
      status: 'failure',
      code: 'ENVIRONMENT_CONTRACT_UNMET',
      detail: `The image did not run the Factory agent: the verification MicroVM ended (${microvm.value.stateReason ?? microvm.value.state}).`.slice(
        0,
        causeLimit,
      ),
    };
  if (microvm.value.state !== 'RUNNING') return { waiting: `the MicroVM is ${microvm.value.state}` };
  return askDoctor(service, transport, microvmId, endpoint);
}

/** The agent's answer at the ingress port of a running verification MicroVM. */
async function askDoctor(
  service: LambdaService,
  transport: GuestTransport,
  microvmId: string,
  endpoint: string,
): Promise<Pick<Verification, 'contract' | 'items'> | PrepareResult | { waiting: string }> {
  const token = await service.createAuthToken({ microvmId, port: guestSshPort, expirationMinutes: 15 });
  if (!token.ok) return verificationIncomplete(`no ingress token (${describe(token.failure)})`);
  const read = await transport.readDoctor({ endpoint, port: guestSshPort, token: token.value.token });
  if (read.status === 'read') return parseReport(read.report) ?? verificationIncomplete('the report of the doctor is unreadable');
  if (read.status === 'refused' && read.code === 'TOKEN_REFUSED') return verificationIncomplete(`the ingress refused the token (${read.detail ?? ''})`);
  return { waiting: read.status === 'pending' ? 'the doctor is still running' : ('detail' in read && read.detail) || read.status };
}

function parseReport(text: string): Pick<Verification, 'contract' | 'items'> | null {
  let parsed: z.infer<typeof doctorReportSchema>;
  try {
    parsed = doctorReportSchema.parse(JSON.parse(text));
  } catch {
    return null;
  }
  return {
    contract: parsed.contract,
    items: parsed.items.map(({ id, status, found, minimum }) => ({ id, status, ...(found ? { found } : {}), ...(minimum ? { minimum } : {}) })),
  };
}

async function failureCause(service: LambdaService, image: LambdaImage): Promise<string> {
  const builds = await service.imageBuilds(image.imageArn);
  const reason = (builds.ok ? builds.value.find(build => build.stateReason)?.stateReason : undefined) ?? 'The image build failed.';
  const logGroup = `/aws/lambda-microvms/${image.name}`;
  const log = await service.buildLog(logGroup);
  if (!log.ok)
    return `MicroVM image build failed: ${reason} The build log ${logGroup} could not be read (${describe(log.failure)}), so the cause is not known here.`;
  const cause = buildFailureCause(log.value);
  return cause ? `MicroVM image build failed: ${cause}` : `MicroVM image build failed: ${reason} The build log ${logGroup} names no failing step.`;
}

/** What an image was made of: the declared packages and images of the file declaration; for `.factory/`, what its build and doctor said. */
function contents(checked: CheckedDeclaration, verification: Verification | null): Pick<WorkImage, 'packages' | 'images' | 'imageDigest'> {
  if (checked.kind === 'file')
    return {
      packages: Object.fromEntries(checked.declaration.apk.map(entry => [entry.name, entry.version])),
      images: checked.declaration.images.map(image => ({ reference: image.reference, digest: imageReferenceParts(image.reference)?.digest ?? '' })),
    };
  return {
    packages: Object.fromEntries((verification?.items ?? []).flatMap(item => (item.found ? [[item.id, item.found]] : []))),
    images: verification?.bases ?? [],
    imageDigest: verification?.imageDigest ?? null,
  };
}

const identityOf = (record: WorkImage, reused: boolean): EnvironmentBaseIdentity => ({
  base: record.key,
  declarationSha256: record.declarationSha256,
  manifestSha256: record.artifactSha256,
  reused,
  packages: record.packages,
  images: record.images,
  ...(record.imageDigest === undefined ? {} : { imageDigest: record.imageDigest }),
});
