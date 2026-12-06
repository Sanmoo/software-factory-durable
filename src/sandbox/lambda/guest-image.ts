import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { validateEnvironmentDeclaration, type EnvironmentDeclarationError, type EnvironmentFileDeclaration } from '../../contracts/index.js';
import type { LambdaProfile } from './profile.js';

/**
 * The release pin of the Lambda guest. Everything a MicroVM image is built from besides the repository's validated declaration and the
 * Factory agent: the managed base image, the Alpine image the container starts from (by digest), the Alpine repositories, the template
 * packages at EXACT versions, the lifecycle hooks and the guest users. Together with the agent's hash it hashes to `guestPinSha256`, one
 * third of the image key: changing any of it gives new images.
 *
 * Known limit: only the template's own packages are pinned; their dependencies are resolved by the Alpine repository at build time. The
 * Alpine mirror keeps only the current build of each package, so a pinned version stops building when Alpine bumps its revision: the build
 * then fails with that cause, and the remedy is a release with a new pin (never a fallback version).
 */
export const lambdaGuestPin = Object.freeze({
  version: 1,
  /** Managed base MicroVM image (kernel and VM runtime); the ARN is built per region. */
  baseImage: Object.freeze({ name: 'al2023-1', version: '3' }),
  alpine: Object.freeze({
    image: 'public.ecr.aws/docker/library/alpine@sha256:469c9ea410b9215eaee7976ba6c0639039b444be8e5d638f7abbada189971eb2',
    mirror: 'https://dl-cdn.alpinelinux.org/alpine',
    branch: 'v3.23',
  }),
  packages: Object.freeze([
    { name: 'docker', version: '29.5.2-r0' },
    { name: 'docker-cli-compose', version: '2.40.3-r6' },
    { name: 'docker-cli-buildx', version: '0.30.1-r6' },
    { name: 'openssh', version: '10.2_p1-r1' },
    { name: 'git', version: '2.52.1-r0' },
    { name: 'python3', version: '3.12.16-r0' },
    { name: 'bash', version: '5.3.3-r1' },
    { name: 'iptables', version: '1.8.11-r1' },
    { name: 'curl', version: '8.23.0-r0' },
    // v2 ticket 06 (Operator decision, 2026-11-21): the Builder opens the pull request itself in the boot that verified the content, so
    // `gh` is part of the template. Its token still arrives only as process environment of one command. NOT observed in a proof: the
    // version is the one the `community` aarch64 index of the pinned branch listed on 2026-11-21 (`2.83.0-r0` was no longer there; a wrong
    // pin fails the build with that cause; there is never a fallback version).
    { name: 'github-cli', version: '2.83.0-r6' },
  ] as readonly { name: string; version: string }[]),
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

/** The agent of the running release, `<release>/agent/linux-<arch>/factory-agent`; `null` where it is absent (a development checkout). */
export const releaseGuestAgent: GuestAgentSource = async architecture => {
  const target = architecture === 'x86_64' ? 'linux-amd64' : 'linux-arm64';
  try {
    const bytes = await readFile(fileURLToPath(new URL(`../../../../agent/${target}/factory-agent`, import.meta.url)));
    return { bytes, sha256: createHash('sha256').update(bytes).digest('hex') };
  } catch {
    return null;
  }
};

/** The release pin as one hash: the pin values and the agent's bytes. */
export function guestPinSha256(agentSha256: string, pin: LambdaGuestPin = lambdaGuestPin): string {
  return createHash('sha256').update(JSON.stringify({ pin, agentSha256 })).digest('hex');
}

/** ARN of the managed base image of the pin in `region`. */
export const managedBaseImageArn = (region: string, pin: LambdaGuestPin = lambdaGuestPin) => `arn:aws:lambda:${region}:aws:microvm-image:${pin.baseImage.name}`;

export type GuestImageFile = { name: string; content: string | Uint8Array; mode?: number };
export type GuestImageFiles =
  { ok: true; declaration: EnvironmentFileDeclaration; files: GuestImageFile[] } | { ok: false; errors: EnvironmentDeclarationError[] };

/**
 * The build context of a MicroVM image, mounted by the host ONLY from validated values and the agent. The declaration is re-validated
 * here with the production validator (closed schema: package names, exact versions and image references match strict patterns, so none
 * can carry a quote, a space or a newline); what does not validate renders nothing. Only `name=version` pairs enter the Dockerfile; the
 * declared Docker images go into a data file the agent pulls by digest at each boot (never embedded in the MicroVM image). The
 * Dockerfile runs nothing of the Factory's: the agent is copied and is the command, and only `CMD` is known to start an image on Lambda.
 */
export function renderGuestImage(declaration: unknown, agent: GuestAgent, pin: LambdaGuestPin = lambdaGuestPin): GuestImageFiles {
  const checked = validateEnvironmentDeclaration(declaration);
  if (!checked.valid) return { ok: false, errors: checked.errors };
  const repository = `${pin.alpine.mirror}/${pin.alpine.branch}`;
  const add = `RUN apk add --no-cache --repositories-file /dev/null --repository ${repository}/main --repository ${repository}/community`;
  const pairs = (packages: readonly { name: string; version: string }[]) => packages.map(entry => `'${entry.name}=${entry.version}'`).join(' ');
  const dockerfile = [
    `FROM ${pin.alpine.image}`,
    `${add} ${pairs(pin.packages)}`,
    ...(checked.declaration.apk.length > 0 ? [`${add} ${pairs(checked.declaration.apk)}`] : []),
    `COPY factory-agent declared-images ${pin.directory}/`,
    `CMD ["${pin.directory}/factory-agent", "hooks"]`,
    '',
  ].join('\n');
  return {
    ok: true,
    declaration: checked.declaration,
    files: [
      { name: 'Dockerfile', content: dockerfile },
      { name: 'declared-images', content: checked.declaration.images.map(image => `${image.reference}\n`).join('') },
      { name: 'factory-agent', content: agent.bytes, mode: 0o755 },
    ],
  };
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
