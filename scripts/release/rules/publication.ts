// Pure rules of the release publication: the facts the maintainer's local script collects (git, gh, the host and the record of the last
// integral validation) and the permission to build, tag and publish, or the refusal with its stable code and message. No I/O, clock or
// randomness: scripts/release/publish.ts collects the facts and performs the effects in the order the permission allows.

/** The annotation `v` the published tag carries, and the version the Release is built and named after. */
export const releaseTag = (version: string) => `v${version}`;

/** What `npm run test:full` records per check: the whole validation is proved only when every check passed. */
export type IntegralCheckOutcome = 'passed' | 'failed' | 'not run';

/** The record of the last integral validation, as `scripts/test-runner` wrote it beside its state directory. */
export interface IntegralValidationRecord {
  commit: string;
  finishedAt: string;
  checks: Record<string, IntegralCheckOutcome>;
}

export interface ReleasePublicationFacts {
  /** The version the maintainer asked to publish. */
  version: string;
  /** The version of the checkout's package.json, which the release manifest copies. */
  packageVersion: string;
  treeClean: boolean;
  head: string;
  /** The commit of origin/main, read after fetching it. */
  originMain: string;
  /** The tag v<version> as each repository already has it. */
  tag: { local: boolean; remote: boolean };
  githubRelease: boolean;
  host: { platform: string; arch: string };
  /** The last integral validation, or nothing when no record was read. */
  integralValidation: IntegralValidationRecord | undefined;
}

export type ReleasePublicationRefusalCode =
  | 'RELEASE_PUBLISH_INVALID_VERSION'
  | 'RELEASE_PUBLISH_VERSION_MISMATCH'
  | 'RELEASE_PUBLISH_TREE_DIRTY'
  | 'RELEASE_PUBLISH_NOT_INTEGRATED'
  | 'RELEASE_PUBLISH_TAG_EXISTS'
  | 'RELEASE_PUBLISH_RELEASE_EXISTS'
  | 'RELEASE_PUBLISH_HOST_UNSUPPORTED'
  | 'RELEASE_PUBLISH_VALIDATION_MISSING'
  | 'RELEASE_PUBLISH_VALIDATION_OTHER_COMMIT'
  | 'RELEASE_PUBLISH_VALIDATION_FAILED';

export type ReleasePublicationDecision = { allowed: true } | { allowed: false; code: ReleasePublicationRefusalCode; message: string };

/** The single platform whose native Claude Code binary a published release carries. */
export const publishingHost = { platform: 'linux', arch: 'x64' };

const versionPattern = /^\d+\.\d+\.\d+$/;
const integralValidationCommand = '`npm run test:full`';

type Refusal = Extract<ReleasePublicationDecision, { allowed: false }>;
type FactsRefusal = (facts: ReleasePublicationFacts) => Refusal | undefined;

const refuse = (code: ReleasePublicationRefusalCode, message: string): Refusal => ({ allowed: false, code, message });

const versionRefusal: FactsRefusal = facts => {
  if (!versionPattern.test(facts.version))
    return refuse('RELEASE_PUBLISH_INVALID_VERSION', `The version "${facts.version}" is not a version of the form <major>.<minor>.<patch>.`);
  if (facts.version !== facts.packageVersion)
    return refuse(
      'RELEASE_PUBLISH_VERSION_MISMATCH',
      `The version ${facts.version} is not the package version ${facts.packageVersion}: the manifest, the tag and the release name must state the same version.`,
    );
  return undefined;
};

const repositoryRefusal: FactsRefusal = facts => {
  if (!facts.treeClean)
    return refuse(
      'RELEASE_PUBLISH_TREE_DIRTY',
      'The tree is not clean: a published release is exactly one commit. Commit or discard the changes and run the command again.',
    );
  if (facts.head !== facts.originMain)
    return refuse(
      'RELEASE_PUBLISH_NOT_INTEGRATED',
      `HEAD ${facts.head} is not origin/main ${facts.originMain}: only what was integrated by pull request is published.`,
    );
  const exists = [facts.tag.local ? 'in the repository' : undefined, facts.tag.remote ? 'in the remote' : undefined].filter(Boolean).join(' and ');
  if (exists)
    return refuse('RELEASE_PUBLISH_TAG_EXISTS', `Tag ${releaseTag(facts.version)} already exists ${exists}: a published version is never overwritten.`);
  if (facts.githubRelease)
    return refuse('RELEASE_PUBLISH_RELEASE_EXISTS', `GitHub Release ${releaseTag(facts.version)} already exists: a published version is never overwritten.`);
  return undefined;
};

const hostRefusal: FactsRefusal = facts => {
  const { platform, arch } = facts.host;
  if (platform === publishingHost.platform && arch === publishingHost.arch) return undefined;
  return refuse(
    'RELEASE_PUBLISH_HOST_UNSUPPORTED',
    `The host is ${platform}-${arch}; only ${publishingHost.platform}-${publishingHost.arch} publishes a release, whose native Claude Code binary is the one built and published.`,
  );
};

const validationRefusal: FactsRefusal = facts => {
  const record = facts.integralValidation;
  if (!record)
    return refuse(
      'RELEASE_PUBLISH_VALIDATION_MISSING',
      `No integral validation covers ${facts.head}; run ${integralValidationCommand} on that commit and publish again.`,
    );
  if (record.commit !== facts.head)
    return refuse(
      'RELEASE_PUBLISH_VALIDATION_OTHER_COMMIT',
      `The last integral validation covers ${record.commit}, not HEAD ${facts.head}; run ${integralValidationCommand} on the commit to publish.`,
    );
  if (Object.keys(record.checks).length === 0)
    return refuse(
      'RELEASE_PUBLISH_VALIDATION_MISSING',
      `The integral validation of ${record.commit} covers no check; run ${integralValidationCommand} on that commit and publish again.`,
    );
  const notPassed = Object.entries(record.checks)
    .filter(([, outcome]) => outcome !== 'passed')
    .map(([check]) => check)
    .sort();
  if (notPassed.length > 0)
    return refuse(
      'RELEASE_PUBLISH_VALIDATION_FAILED',
      `The integral validation of ${record.commit} has checks that did not pass: ${notPassed.join(', ')}; run ${integralValidationCommand} until every check passes.`,
    );
  return undefined;
};

/** The refusals in the order the maintainer reads them: the version, the repository, the host, then the proof of the commit. */
const refusals: readonly FactsRefusal[] = [versionRefusal, repositoryRefusal, hostRefusal, validationRefusal];

/** Whether the facts permit building, tagging and publishing this version, or the first refusal that forbids it. */
export function decideReleasePublication(facts: ReleasePublicationFacts): ReleasePublicationDecision {
  for (const refusal of refusals) {
    const denied = refusal(facts);
    if (denied) return denied;
  }
  return { allowed: true };
}
