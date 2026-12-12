// The maintainer's release publication: `npm run release:publish -- <version>`, a development script of this checkout, never a command of
// the Factory and never part of a release. The decision is the pure rule of ./rules/publication.ts over the facts collected here (git, gh,
// the host and the record of the last integral validation, each overridable for a test through FACTORY_RELEASE_BUILD and
// FACTORY_RELEASE_HOST); with the permission, the script builds the release, creates the annotated tag
// of HEAD, sends only that tag and creates the draft pre-release, in that order. A failed build creates no tag. When the remote already holds
// the tag at HEAD, the script rebuilds the artifacts, deterministic as the build is, and creates only the draft, without creating or sending
// the tag again. The script never runs the integral validation itself. Its answer is one JSON object: on stdout a publication (exit 0), on
// stderr a refusal of the rule (exit 1) or a command that failed (exit 2).
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile } from 'node:fs/promises';
import { arch, platform } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { integralRecordPath } from '../test-runner/steps.ts';
import { decideReleasePublication, releaseTag, type IntegralValidationRecord, type ReleasePublicationFacts } from './rules/publication.ts';

const usage = 'usage: npm run release:publish -- <version>   (from a clean checkout of origin/main whose integral validation passed)';
const project = process.cwd();
const execute = promisify(execFile);
/** The maintainer's environment (gh credentials, git identity, the PATH) with a fixed locale, so the output is read as written. */
const childEnvironment: NodeJS.ProcessEnv = { ...process.env, LANG: 'C', LC_ALL: 'C' };
const commitPattern = /^[0-9a-f]{40}$/;
/** The development build tool of this checkout, replaced by a stand-in through FACTORY_RELEASE_BUILD (the release family proves the real one). */
const releaseBuild = () => process.env.FACTORY_RELEASE_BUILD || join(project, 'dist', 'src', 'entrypoints', 'release-build.js');

interface CommandResult {
  code: number;
  stdout: string;
  stderr: string;
}

const publicationFailure = (code: string, reason: string) => Object.assign(new Error(`${code}: ${reason}`), { code, reason });

async function command(file: string, args: readonly string[]): Promise<CommandResult> {
  try {
    const { stdout } = await execute(file, [...args], { cwd: project, env: childEnvironment, maxBuffer: 4 * 1024 * 1024 });
    return { code: 0, stdout: stdout.trim(), stderr: '' };
  } catch (error) {
    const thrown = error as { code?: number; stdout?: string; stderr?: string; message: string };
    const code = typeof thrown.code === 'number' ? thrown.code : 1;
    return { code, stdout: (thrown.stdout ?? '').trim(), stderr: (thrown.stderr ?? thrown.message).trim() };
  }
}

/** What a command that failed printed, so the maintainer reads what to fix instead of a bare exit code. */
const failed = (code: string, what: string, result: CommandResult) =>
  publicationFailure(code, `${what} failed (exit ${result.code}): ${result.stderr || result.stdout || 'no output'}`);

/** A command the publication depends on: its failure stops it, named by its own code and output. */
async function required(code: string, what: string, file: string, args: readonly string[]): Promise<CommandResult> {
  const result = await command(file, args);
  if (result.code !== 0) throw failed(code, what, result);
  return result;
}

/** The record the integral validation wrote for its last run, or nothing when there is none to read. */
async function integralValidation(): Promise<IntegralValidationRecord | undefined> {
  try {
    return JSON.parse(await readFile(integralRecordPath(process.env), 'utf8')) as IntegralValidationRecord;
  } catch {
    return undefined;
  }
}

/**
 * The host the facts name, as `<platform>-<arch>`: FACTORY_RELEASE_HOST overrides the one running the script, so a test proves both the
 * host a release is published from and the host it is refused on, wherever the test runs. A value that is not `<platform>-<arch>` is never
 * silently ignored: the facts are then unknown and nothing happens.
 */
function hostFacts(): ReleasePublicationFacts['host'] {
  const declared = process.env.FACTORY_RELEASE_HOST;
  if (!declared) return { platform: platform(), arch: arch() };
  const [name, architecture, ...rest] = declared.split('-');
  if (!name || !architecture || rest.length > 0)
    throw publicationFailure('RELEASE_PUBLISH_FACTS_UNAVAILABLE', `FACTORY_RELEASE_HOST must be <platform>-<arch>; it is "${declared}"`);
  return { platform: name, arch: architecture };
}

/**
 * The commit the remote's tag points to, or nothing when the remote has no such tag. `ls-remote` answers the tag's own object and, for the
 * `^{}` pattern, the commit an annotated tag peels to; the rule compares commits, never a tag object.
 */
function remoteTagCommit(listing: string, tag: string): string | undefined {
  const entries = listing
    .split('\n')
    .filter(Boolean)
    .map(line => line.split('\t'));
  const points = (ref: string) => entries.find(([, name]) => name === ref)?.[0];
  return points(`refs/tags/${tag}^{}`) ?? points(`refs/tags/${tag}`);
}

/** Whether the GitHub Release of the tag exists; a gh answer that is not "not found" is a fact the script could not collect. */
async function githubReleaseExists(tag: string): Promise<boolean> {
  const result = await command('gh', ['release', 'view', tag, '--json', 'tagName']);
  if (result.code === 0) return true;
  if (result.code === 1 && /not found/i.test(result.stderr)) return false;
  throw publicationFailure('RELEASE_PUBLISH_FACTS_UNAVAILABLE', `gh release view ${tag} answered ${result.code}: ${result.stderr || 'no output'}`);
}

/** Every fact the rule needs, read from this checkout, its origin after the fetch, gh, the host and the integral validation's record. */
async function facts(version: string): Promise<ReleasePublicationFacts> {
  // The host is read first: a seam the script cannot read fails before it asks anything of git or gh.
  const host = hostFacts();
  await required('RELEASE_PUBLISH_FACTS_UNAVAILABLE', 'fetching origin/main', 'git', ['fetch', '--quiet', 'origin', 'main']);
  const head = (await required('RELEASE_PUBLISH_FACTS_UNAVAILABLE', 'reading HEAD', 'git', ['rev-parse', 'HEAD'])).stdout;
  const originMain = (await required('RELEASE_PUBLISH_FACTS_UNAVAILABLE', 'reading origin/main', 'git', ['rev-parse', 'origin/main'])).stdout;
  if (!commitPattern.test(head) || !commitPattern.test(originMain))
    throw publicationFailure('RELEASE_PUBLISH_FACTS_UNAVAILABLE', `HEAD ${head} and origin/main ${originMain} are not the commits the rule compares`);
  const tag = releaseTag(version);
  const tree = await required('RELEASE_PUBLISH_FACTS_UNAVAILABLE', 'reading the tree', 'git', ['status', '--porcelain', '--untracked-files=normal']);
  const local = await command('git', ['rev-parse', '--quiet', '--verify', `refs/tags/${tag}^{commit}`]);
  const remote = await required('RELEASE_PUBLISH_FACTS_UNAVAILABLE', 'reading the tags of the remote', 'git', [
    'ls-remote',
    '--tags',
    'origin',
    `refs/tags/${tag}`,
    `refs/tags/${tag}^{}`,
  ]);
  return {
    version,
    packageVersion: (JSON.parse(await readFile(join(project, 'package.json'), 'utf8')) as { version: string }).version,
    treeClean: tree.stdout.length === 0,
    head,
    originMain,
    tag: { local: local.code === 0 ? local.stdout : undefined, remote: remoteTagCommit(remote.stdout, tag) },
    githubRelease: await githubReleaseExists(tag),
    host,
    integralValidation: await integralValidation(),
  };
}

interface Built {
  output: string;
  archive: string;
  /** The path of the archive's `.sha256` file, attached to the release as it is. */
  sha256File: string;
  report: string;
  /** The digest the build report states for the archive. */
  archiveSha256: string;
}

/** The release, built into a directory that did not exist, with the three files the publication attaches. */
async function buildRelease(version: string): Promise<Built> {
  const root = join(project, '.release-publish');
  await mkdir(root, { recursive: true, mode: 0o700 });
  const output = join(await mkdtemp(join(root, 'run-')), releaseTag(version));
  const built = await command(process.execPath, [releaseBuild(), '--release', version, '--output', output]);
  if (built.code !== 0) throw failed('RELEASE_PUBLISH_BUILD_FAILED', `building the release ${version}`, built);
  const report = join(output, 'build-report.json');
  const parsed = JSON.parse(await readFile(report, 'utf8')) as { archive?: string; archiveSha256?: string };
  if (!parsed.archive || !parsed.archiveSha256)
    throw publicationFailure('RELEASE_PUBLISH_BUILD_FAILED', `the build of ${version} wrote no report naming its archive and its SHA-256`);
  const archive = join(output, parsed.archive);
  if (!existsSync(archive) || !existsSync(`${archive}.sha256`))
    throw publicationFailure('RELEASE_PUBLISH_BUILD_FAILED', `the build of ${version} wrote no ${parsed.archive} with its .sha256`);
  return { output, archive, sha256File: `${archive}.sha256`, report, archiveSha256: parsed.archiveSha256 };
}

/**
 * The publication itself, in the order a release is published: the build, the annotated tag with that tag alone unless the remote already
 * holds it, then the draft pre-release.
 */
async function publish(version: string, createTag: boolean) {
  const built = await buildRelease(version);
  const tag = releaseTag(version);
  if (createTag) {
    const annotate = ['tag', '--annotate', tag, '--message', `Software Factory release ${version}`, 'HEAD'];
    await required('RELEASE_PUBLISH_TAG_FAILED', `creating the annotated tag ${tag}`, 'git', annotate);
    const sendTag = ['push', 'origin', `refs/tags/${tag}`];
    await required('RELEASE_PUBLISH_TAG_SEND_FAILED', `sending the tag ${tag}`, 'git', sendTag);
  }
  const release = ['release', 'create', tag, '--draft', '--prerelease', '--title', tag, '--generate-notes', built.archive, built.sha256File, built.report];
  await required('RELEASE_PUBLISH_RELEASE_FAILED', `creating the draft GitHub Release ${tag}`, 'gh', release);
  return {
    code: 'RELEASE_PUBLISHED',
    release: version,
    tag,
    archive: built.archive,
    archiveSha256: built.archiveSha256,
    buildReport: built.report,
    output: built.output,
  };
}

async function main(args: readonly string[]): Promise<number> {
  const [requested, ...rest] = args;
  const answer = (code: string, message: string, status: number) => {
    process.stderr.write(`${JSON.stringify({ code, message })}\n`);
    return status;
  };
  if (!requested || rest.length > 0) return answer('RELEASE_PUBLISH_ARGUMENTS', usage, 2);
  try {
    const decision = decideReleasePublication(await facts(requested));
    if (!decision.allowed) return answer(decision.code, decision.message, 1);
    console.log(JSON.stringify(await publish(requested, decision.createTag)));
    return 0;
  } catch (error) {
    const failure = error as { code?: string; reason?: string; message: string };
    return answer(failure.code ?? 'RELEASE_PUBLISH_FAILED', failure.reason ?? failure.message, 2);
  }
}

process.exitCode = await main(process.argv.slice(2));
