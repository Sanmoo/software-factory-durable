import assert from 'node:assert/strict';
import { test } from 'node:test';
import { decideReleasePublication, type ReleasePublicationFacts } from '../../scripts/release/rules/publication.ts';

const commit = 'a'.repeat(40);
const otherCommit = 'b'.repeat(40);
const validatedAt = '2026-12-11T03:30:00.000Z';

/** The record `npm run test:full` writes for a commit, with the outcome of each check. */
const validation = (covered: string, checks: Record<string, 'passed' | 'failed' | 'not run'>) => ({
  policyVersion: 'v16',
  commit: covered,
  finishedAt: validatedAt,
  checks,
});

const facts = (overrides: Partial<ReleasePublicationFacts> = {}): ReleasePublicationFacts => ({
  version: '0.1.0',
  packageVersion: '0.1.0',
  treeClean: true,
  head: commit,
  originMain: commit,
  tag: { local: false, remote: false },
  githubRelease: false,
  host: { platform: 'linux', arch: 'x64' },
  integralValidation: validation(commit, { types: 'passed', 'integral-pass': 'passed', 'e2e-release': 'passed' }),
  ...overrides,
});

/** One row per refusal, plus the permitted path: the facts the maintainer's command collects, and what the rule answers. */
const refusals: { name: string; facts: Partial<ReleasePublicationFacts>; code: string; message: RegExp }[] = [
  {
    name: 'a version that is not <major>.<minor>.<patch>',
    facts: { version: 'v0.1.0' },
    code: 'RELEASE_PUBLISH_INVALID_VERSION',
    message: /"v0\.1\.0" is not a version of the form <major>\.<minor>\.<patch>/,
  },
  {
    name: 'a version that is not the package version',
    facts: { version: '0.2.0' },
    code: 'RELEASE_PUBLISH_VERSION_MISMATCH',
    message: /0\.2\.0 is not the package version 0\.1\.0/,
  },
  {
    name: 'a tree that is not clean',
    facts: { treeClean: false },
    code: 'RELEASE_PUBLISH_TREE_DIRTY',
    message: /The tree is not clean/,
  },
  {
    name: 'a HEAD that is not origin/main',
    facts: { originMain: otherCommit },
    code: 'RELEASE_PUBLISH_NOT_INTEGRATED',
    message: new RegExp(`HEAD ${commit} is not origin/main ${otherCommit}`),
  },
  {
    name: 'a tag that already exists in the repository',
    facts: { tag: { local: true, remote: false } },
    code: 'RELEASE_PUBLISH_TAG_EXISTS',
    message: /Tag v0\.1\.0 already exists in the repository/,
  },
  {
    name: 'a tag that already exists in the remote',
    facts: { tag: { local: false, remote: true } },
    code: 'RELEASE_PUBLISH_TAG_EXISTS',
    message: /Tag v0\.1\.0 already exists in the remote/,
  },
  {
    name: 'a tag that already exists in both',
    facts: { tag: { local: true, remote: true } },
    code: 'RELEASE_PUBLISH_TAG_EXISTS',
    message: /Tag v0\.1\.0 already exists in the repository and in the remote/,
  },
  {
    name: 'a GitHub Release that already exists',
    facts: { githubRelease: true },
    code: 'RELEASE_PUBLISH_RELEASE_EXISTS',
    message: /GitHub Release v0\.1\.0 already exists/,
  },
  {
    name: 'a version with a fourth component',
    facts: { version: '0.1.0.4' },
    code: 'RELEASE_PUBLISH_INVALID_VERSION',
    message: /"0\.1\.0\.4" is not a version of the form <major>\.<minor>\.<patch>/,
  },
  {
    name: 'a version with a suffix',
    facts: { version: '0.1.0x' },
    code: 'RELEASE_PUBLISH_INVALID_VERSION',
    message: /"0\.1\.0x" is not a version of the form <major>\.<minor>\.<patch>/,
  },
  {
    name: 'a host that is not linux-x64',
    facts: { host: { platform: 'darwin', arch: 'arm64' } },
    code: 'RELEASE_PUBLISH_HOST_UNSUPPORTED',
    message: /The host is darwin-arm64; only linux-x64 publishes a release/,
  },
  {
    name: 'a linux host of another architecture',
    facts: { host: { platform: 'linux', arch: 'arm64' } },
    code: 'RELEASE_PUBLISH_HOST_UNSUPPORTED',
    message: /The host is linux-arm64; only linux-x64 publishes a release/,
  },
  {
    name: 'a host of another system with the architecture of the published binary',
    facts: { host: { platform: 'darwin', arch: 'x64' } },
    code: 'RELEASE_PUBLISH_HOST_UNSUPPORTED',
    message: /The host is darwin-x64; only linux-x64 publishes a release/,
  },
  {
    name: 'no integral validation record',
    facts: { integralValidation: undefined },
    code: 'RELEASE_PUBLISH_VALIDATION_MISSING',
    message: new RegExp(`No integral validation covers ${commit}; run \`npm run test:full\``),
  },
  {
    name: 'an integral validation record that covers no check',
    facts: { integralValidation: validation(commit, {}) },
    code: 'RELEASE_PUBLISH_VALIDATION_MISSING',
    message: /covers no check/,
  },
  {
    name: 'an integral validation of another commit',
    facts: { integralValidation: validation(otherCommit, { types: 'passed' }) },
    code: 'RELEASE_PUBLISH_VALIDATION_OTHER_COMMIT',
    message: new RegExp(`covers ${otherCommit}, not HEAD ${commit}`),
  },
  {
    name: 'an integral validation with a failed check',
    facts: { integralValidation: validation(commit, { types: 'passed', 'e2e-release': 'failed', 'random-order': 'failed' }) },
    code: 'RELEASE_PUBLISH_VALIDATION_FAILED',
    message: new RegExp(`The integral validation of ${commit} has checks that did not pass: e2e-release, random-order`),
  },
  {
    name: "an integral validation whose failing checks are named in the record's order",
    facts: { integralValidation: validation(commit, { 'random-order': 'failed', types: 'passed', 'e2e-release': 'failed' }) },
    code: 'RELEASE_PUBLISH_VALIDATION_FAILED',
    message: /did not pass: e2e-release, random-order/,
  },
  {
    name: 'an integral validation with a check that did not run',
    facts: { integralValidation: validation(commit, { types: 'passed', 'go-tests': 'not run' }) },
    code: 'RELEASE_PUBLISH_VALIDATION_FAILED',
    message: /did not pass: go-tests/,
  },
];

for (const refusal of refusals)
  test(`publishing is refused without effects for ${refusal.name}`, () => {
    const decision = decideReleasePublication(facts(refusal.facts));
    assert.equal(decision.allowed, false);
    assert.equal(decision.allowed === false && decision.code, refusal.code);
    assert.match(decision.allowed === false ? decision.message : '', refusal.message);
  });

test('publishing is permitted when the commit is origin/main, untagged and proved by the integral validation', () => {
  assert.deepEqual(decideReleasePublication(facts()), { allowed: true });
});

// Every component of the version reads as many digits as it has: a narrower reading would refuse a version the package may carry.
for (const version of ['10.0.0', '0.10.0', '0.1.10'])
  test(`publishing is permitted for the version ${version}`, () => {
    assert.deepEqual(decideReleasePublication(facts({ version, packageVersion: version })), { allowed: true });
  });
