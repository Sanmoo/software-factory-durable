import { createHash } from 'node:crypto';
import { factoryDirectoryLimits, factoryDirectoryReservedName, type EnvironmentDeclarationError } from '../../contracts/index.js';
import type { LambdaProfile } from './profile.js';

/**
 * The release pin of the Lambda guest: everything a MicroVM image is built from besides the repository's `.factory/` directory and the
 * Factory agent: the managed base image, the lifecycle hooks, the guest users and the Factory's directory. Together with the agent's hash
 * it hashes to `directoryPinSha256`, one third of the image key: changing any of it gives new images.
 */
export const lambdaGuestPin = Object.freeze({
  version: 1,
  /** Managed base MicroVM image (kernel and VM runtime); the ARN is built per region. */
  baseImage: Object.freeze({ name: 'al2023-1', version: '3' }),
  /** `ready` is mandatory whenever a lifecycle hook is enabled (first Lambda proof, finding 3). */
  hooks: Object.freeze({ port: 9000, runTimeoutSeconds: 60, terminateTimeoutSeconds: 60, readyTimeoutSeconds: 120 }),
  /** The guest users the agent writes at boot: the Builder's, in `docker`, and the reviewers' read-only one, in no group. */
  user: 'builder',
  reviewer: 'reviewer',
  directory: '/opt/factory',
});
export type LambdaGuestPin = typeof lambdaGuestPin;

/**
 * The Factory agent copied into every MicroVM image: the static binary the release built for the image's architecture
 * (`factory-agent hooks`). It is the guest's init and hook agent: at the `run` hook it writes the guest users, the session key and the
 * sshd configuration and starts `sshd`, `dockerd` and the WebSocket that carries SSH, so nothing of it depends on the image.
 */
export type GuestAgent = { bytes: Uint8Array; sha256: string };
export type GuestAgentSource = (architecture: LambdaProfile['architecture']) => Promise<GuestAgent | null>;

/**
 * The release pin of an image built from the repository's `.factory/Dockerfile`: the managed base, the hooks, the guest users and directory,
 * and the agent's hash. The base of the container is not part of it: the repository's Dockerfile chooses it.
 */
export function directoryPinSha256(agentSha256: string, pin: LambdaGuestPin = lambdaGuestPin): string {
  const { baseImage, hooks, user, reviewer, directory } = pin;
  return createHash('sha256').update(JSON.stringify({ baseImage, hooks, user, reviewer, directory, agentSha256 })).digest('hex');
}

/** ARN of the managed base image of the pin in `region`. */
export const managedBaseImageArn = (region: string, pin: LambdaGuestPin = lambdaGuestPin) => `arn:aws:lambda:${region}:aws:microvm-image:${pin.baseImage.name}`;

export type GuestImageFile = { name: string; content: string | Uint8Array; mode?: number };
const sha256Of = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest('hex');
/** A path relative to `.factory/`: plain segments only, so it names the same file in the zip and in the build context. */
const contextPathPattern = /^(?!.*(?:^|\/)\.{1,2}(?:\/|$))[A-Za-z0-9._+@-]+(?:\/[A-Za-z0-9._+@-]+)*$/;

type DirectoryFile = { path: string; sha256: string; bytes: Buffer };
export type FactoryDirectoryContext = { ok: true; dockerfile: Buffer; files: DirectoryFile[] } | { ok: false; errors: EnvironmentDeclarationError[] };

/**
 * The pinned `.factory/` directory, re-checked before anything is built from it: plain relative paths outside the reserved name, each
 * file's bytes matching its hash, the manifest hash matching the pin, the bounds, and a `Dockerfile`. The Dockerfile is not interpreted.
 */
export function readFactoryDirectory(pinned: { sha256: string; declaration: unknown }): FactoryDirectoryContext {
  const files = (pinned.declaration as { files?: unknown } | null)?.files;
  const error = (path: string, message: string) => ({ ok: false as const, errors: [{ path, message }] });
  // A Work pinned before `.factory/Dockerfile` keeps its `.factory/environment.yaml` pin in Control's records; it is never built.
  if (files === undefined && (pinned.declaration as { schemaVersion?: unknown } | null)?.schemaVersion !== undefined)
    return error('.factory/environment.yaml', 'no longer read: the environment is .factory/Dockerfile; start a new cycle of this Work');
  if (!Array.isArray(files) || files.length > factoryDirectoryLimits.files) return error('.factory', `at most ${factoryDirectoryLimits.files} files`);
  const decoded: DirectoryFile[] = [];
  for (const file of files) {
    const checked = directoryFile(file);
    if ('message' in checked) return error(checked.path, checked.message);
    decoded.push(checked);
  }
  const sorted = decoded.sort((left, right) => (left.path < right.path ? -1 : 1));
  const problem = directoryProblem(sorted, pinned.sha256);
  if (problem) return error(...problem);
  return { ok: true, dockerfile: sorted.find(file => file.path === 'Dockerfile')!.bytes, files: sorted.filter(file => file.path !== 'Dockerfile') };
}

/** One pinned file, decoded; or why it does not hold. */
function directoryFile(file: unknown): DirectoryFile | { path: string; message: string } {
  const { path, sha256, content } = (file ?? {}) as { path?: unknown; sha256?: unknown; content?: unknown };
  if (typeof path !== 'string' || !contextPathPattern.test(path) || path.split('/')[0] === factoryDirectoryReservedName)
    return { path: `.factory/${String(path)}`, message: 'not a plain relative path outside the reserved name' };
  const bytes = Buffer.from(typeof content === 'string' ? content : '', 'base64');
  if (typeof content !== 'string' || sha256Of(bytes) !== sha256) return { path: `.factory/${path}`, message: 'its content does not match its hash' };
  return { path, sha256, bytes };
}

/** What does not hold of the directory as a whole (sorted by path): its size, a repeated path, its manifest hash, its Dockerfile. */
function directoryProblem(files: DirectoryFile[], pinnedSha256: string): [string, string] | null {
  if (files.reduce((total, file) => total + file.bytes.byteLength, 0) > factoryDirectoryLimits.bytes)
    return ['.factory', `at most ${factoryDirectoryLimits.bytes} bytes in total`];
  if (files.some((file, index) => index > 0 && file.path === files[index - 1]!.path)) return ['.factory', 'a path is listed twice'];
  if (sha256Of(files.map(file => `${file.sha256}  ${file.path}\n`).join('')) !== pinnedSha256) return ['.factory', 'the files do not match the pinned hash'];
  if (!files.some(file => file.path === 'Dockerfile')) return ['.factory/Dockerfile', 'required'];
  return null;
}

/**
 * The build context of an image from the checked `.factory/` directory: its files byte for byte at their paths, and the release's agent
 * under the reserved directory; nothing else of the repository. The Dockerfile sent is the repository's followed by the Factory's fixed
 * tail, which runs nothing: it copies the agent (executable whatever the archive's modes become) and makes it the command, as root, whatever
 * `USER`, `ENTRYPOINT`, `CMD`, `WORKDIR` or `SHELL` the repository set.
 */
export function renderFactoryDirectoryImage(
  context: Extract<FactoryDirectoryContext, { ok: true }>,
  agent: GuestAgent,
  pin: LambdaGuestPin = lambdaGuestPin,
  /** The agent's role as the image's command: `hooks` on Lambda, `boot` where the platform has no lifecycle hooks (Daytona). */
  role: 'hooks' | 'boot' = 'hooks',
): GuestImageFile[] {
  const agentPath = `${factoryDirectoryReservedName}/factory-agent`;
  const tail = [
    `COPY --chmod=0755 ${agentPath} ${pin.directory}/factory-agent`,
    'USER root',
    'ENTRYPOINT []',
    `CMD ["${pin.directory}/factory-agent", "${role}"]`,
    '',
  ].join('\n');
  return [
    { name: 'Dockerfile', content: Buffer.concat([context.dockerfile, Buffer.from(`\n${tail}`)]) },
    ...context.files.map(file => ({ name: file.path, content: file.bytes })),
    { name: agentPath, content: agent.bytes, mode: 0o755 },
  ];
}

/** What of the adapter profile is a property of the IMAGE (not of a boot): a change of any of it needs another image. */
export type LambdaImageProfile = Pick<LambdaProfile, 'architecture' | 'baselineMemoryMiB' | 'additionalOsCapabilities'>;

/**
 * V2-27: the environment key of a MicroVM image = (repository, hash of the declaration file, release pin). The image's own profile
 * (architecture, baseline memory, OS capabilities: fixed at image creation by the service) is part of what the image was built for, so it
 * is hashed with them. Works with the same key share one image; a new declaration or a new release pin is a new key and a new image.
 */
export function lambdaImageKey({
  repositoryId,
  declarationSha256,
  profile,
  pinSha256,
}: {
  repositoryId: number;
  declarationSha256: string;
  profile: LambdaImageProfile;
  pinSha256: string;
}): string {
  return createHash('sha256')
    .update(
      JSON.stringify({
        version: 1,
        repositoryId,
        declarationSha256,
        pinSha256,
        image: {
          architecture: profile.architecture,
          baselineMemoryMiB: profile.baselineMemoryMiB,
          additionalOsCapabilities: [...profile.additionalOsCapabilities],
        },
      }),
    )
    .digest('hex');
}

/** Image name of a key under the installation prefix (`installationResources().imagePrefix`): at most 61 characters. */
export const lambdaImageName = (installation: string, key: string) => `factory-${installation}-${key.slice(0, 32)}`;
