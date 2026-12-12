import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { remainingMs } from './budget.ts';

// The maintainer's publication command as the maintainer runs it: one process, a temporary repository with a bare local origin, a stand-in
// `gh` first on the PATH that records every call, the record of an integral validation fabricated here and a stand-in build. The real build
// stays out of this test: packaging and installing a release are what the release family of the integral validation proves. The host is
// injected (FACTORY_RELEASE_HOST), so the same cases prove the permitted path and the refusal of another host on linux-x64 and on arm64.
const command = resolve('dist/scripts/release/publish.js');
const version = '0.1.0';
const tag = `v${version}`;
const commit = 'c'.repeat(40);
const otherCommit = 'b'.repeat(40);
const identity = {
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_SYSTEM: '/dev/null',
  GIT_AUTHOR_NAME: 'maintainer',
  GIT_AUTHOR_EMAIL: 'maintainer@example.invalid',
  GIT_COMMITTER_NAME: 'maintainer',
  GIT_COMMITTER_EMAIL: 'maintainer@example.invalid',
};

const git = (cwd: string, ...args: string[]) => {
  const run = spawnSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, ...identity }, timeout: remainingMs() });
  assert.equal(run.status, 0, `git ${args.join(' ')}: ${run.stderr}`);
  return run.stdout.trim();
};

/**
 * The stand-in build: it writes the three artifacts the command publishes into the output directory its arguments name, records the tags both
 * repositories hold when it runs, and fails when the failure marker exists.
 */
const buildDouble = (paths: {
  calls: string;
  origin: string;
  checkout: string;
  buildFailure: string;
}) => `import { appendFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
const tags = directory => spawnSync('git', ['--git-dir', directory, 'tag', '--list'], { encoding: 'utf8' }).stdout.trim().replace(/\\n/g, ' ');
appendFileSync(${JSON.stringify(paths.calls)}, 'build\\t-\\t' + tags(${JSON.stringify(paths.checkout)}) + ' | ' + tags(${JSON.stringify(paths.origin)}) + '\\n');
if (existsSync(${JSON.stringify(paths.buildFailure)})) process.exit(1);
const argument = name => process.argv[process.argv.indexOf(name) + 1];
const release = argument('--release');
const output = argument('--output');
mkdirSync(output, { recursive: false, mode: 0o700 });
const archive = 'software-factory-' + release + '.tar';
writeFileSync(join(output, archive), 'the published bytes\\n');
const sha256 = createHash('sha256').update('the published bytes\\n').digest('hex');
writeFileSync(join(output, archive + '.sha256'), sha256 + '  ' + archive + '\\n');
const report = { code: 'RELEASE_BUILT', release, archive, archiveSha256: sha256, manifestSha256: ${JSON.stringify('f'.repeat(64))}, entries: 1, source: { commit: ${JSON.stringify(commit)} } };
writeFileSync(join(output, 'build-report.json'), JSON.stringify(report, null, 2) + '\\n');
console.log(JSON.stringify(report));
`;

/** A checkout at origin/main, its bare origin, the stand-in `gh`, the stand-in build and the integral validation record of its commit. */
function publicationWorld(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'factory-release-publish-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const origin = join(root, 'origin.git');
  const checkout = join(root, 'checkout');
  const bin = join(root, 'bin');
  const calls = join(root, 'calls.log');
  const gitCalls = join(root, 'git-calls.log');
  const releaseMarker = join(root, 'github-release');
  const createFailure = join(root, 'gh-create-failure');
  const buildFailure = join(root, 'build-failure');
  const record = join(root, 'integral-result.json');
  const build = join(root, 'build-double.mjs');
  mkdirSync(bin);
  git(root, 'init', '--quiet', '--bare', '--initial-branch=main', origin);
  git(root, 'clone', '--quiet', origin, checkout);
  writeFileSync(join(checkout, 'package.json'), `${JSON.stringify({ name: 'software-factory-durable', version, private: true }, null, 2)}\n`);
  writeFileSync(join(checkout, '.gitignore'), '.release-publish/\n');
  writeFileSync(join(checkout, 'README.md'), 'the checkout the publication reads\n');
  git(checkout, 'add', '.');
  git(checkout, 'commit', '--quiet', '--message', 'the commit to publish');
  // The commit reaches the origin as a merged pull request does, and only the record and the checkout make it origin/main.
  const integrate = 'refs/heads/main:refs/heads/main';
  git(root, `--git-dir=${origin}`, 'fetch', '--quiet', checkout, integrate);
  git(checkout, 'fetch', '--quiet', 'origin', 'main');
  writeFileSync(calls, '');
  writeFileSync(gitCalls, '');
  // Every git the publication runs is recorded and then handed to the real one: the tags a run creates and sends are read from here.
  const realGit = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8', timeout: remainingMs() }).stdout.trim();
  writeFileSync(
    join(bin, 'git'),
    `#!/bin/sh
printf '%s\\n' "$*" >> ${JSON.stringify(gitCalls)}
exec ${JSON.stringify(realGit)} "$@"
`,
    { mode: 0o700 },
  );
  writeFileSync(build, buildDouble({ calls, origin, checkout: join(checkout, '.git'), buildFailure }));
  writeFileSync(
    join(bin, 'gh'),
    `#!/bin/sh
checkout=${JSON.stringify(join(checkout, '.git'))}
origin=${JSON.stringify(origin)}
tags() { git --git-dir "$1" tag --list | tr '\\n' ' '; }
printf 'gh\\t%s\\t%s | %s\\n' "$*" "$(tags "$checkout")" "$(tags "$origin")" >> ${JSON.stringify(calls)}
if [ "$1 $2" = "release view" ]; then
  if [ -f ${JSON.stringify(releaseMarker)} ]; then printf '{"tagName":"%s"}\\n' "$3"; exit 0; fi
  echo "release not found" >&2
  exit 1
fi
if [ "$1 $2" = "release create" ]; then
  if [ -f ${JSON.stringify(createFailure)} ]; then echo "gh: HTTP 502 from api.github.com" >&2; exit 1; fi
  : > ${JSON.stringify(releaseMarker)}
  exit 0
fi
echo "unexpected gh invocation" >&2
exit 64
`,
    { mode: 0o700 },
  );
  const head = git(checkout, 'rev-parse', 'HEAD');
  const validate = (covered: string, checks: Record<string, string> = { types: 'passed', 'integral-pass': 'passed', 'e2e-release': 'passed' }) =>
    writeFileSync(record, `${JSON.stringify({ policyVersion: 'v16', commit: covered, finishedAt: '2026-12-11T03:30:00.000Z', checks })}\n`);
  validate(head);
  const publish = (env: NodeJS.ProcessEnv = {}) =>
    spawnSync(process.execPath, [command, version], {
      cwd: checkout,
      encoding: 'utf8',
      timeout: remainingMs(),
      env: {
        ...process.env,
        ...identity,
        PATH: `${bin}:${process.env.PATH ?? ''}`,
        FACTORY_INTEGRAL_RECORD: record,
        FACTORY_RELEASE_BUILD: build,
        FACTORY_RELEASE_HOST: 'linux-x64',
        ...env,
      },
    });
  const gitRecorded = () => readFileSync(gitCalls, 'utf8').split('\n').filter(Boolean);
  const recorded = () =>
    readFileSync(calls, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map(line => line.split('\t'));
  const tagsOf = (directory: string) => git(root, `--git-dir=${directory}`, 'tag', '--list').replace(/\n/g, ' ');
  return {
    root,
    origin,
    checkout,
    publish,
    recorded,
    validate,
    head,
    buildFailure,
    createFailure,
    gitRecorded,
    localTags: () => tagsOf(join(checkout, '.git')),
    remoteTags: () => tagsOf(origin),
    remoteRefs: () => git(root, `--git-dir=${origin}`, 'for-each-ref', '--format=%(refname)').split('\n'),
    releaseExists: () => existsSync(releaseMarker),
  };
}

test('the command builds the release, tags the commit, sends only that tag and creates the draft pre-release with the three artifacts', async t => {
  const world = publicationWorld(t);
  const result = world.publish();
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout) as { code: string; tag: string; release: string; archiveSha256: string; output: string };
  assert.equal(report.code, 'RELEASE_PUBLISHED');
  assert.equal(report.release, version);
  assert.equal(report.tag, tag);
  assert.match(report.archiveSha256, /^[0-9a-f]{64}$/);
  // The annotated tag of the commit, in the repository and in the origin, and no other ref sent.
  assert.equal(git(world.checkout, 'cat-file', '-t', `refs/tags/${tag}`), 'tag');
  assert.equal(git(world.checkout, 'rev-parse', `${tag}^{commit}`), world.head);
  assert.equal(git(world.root, `--git-dir=${world.origin}`, 'cat-file', '-t', `refs/tags/${tag}`), 'tag');
  assert.equal(git(world.root, `--git-dir=${world.origin}`, 'rev-parse', `${tag}^{commit}`), world.head);
  assert.deepEqual(world.remoteRefs(), ['refs/heads/main', `refs/tags/${tag}`]);
  // The one gh release: a draft pre-release, with generated notes and the tar, its sha256 and the build report.
  const calls = world.recorded();
  assert.deepEqual(
    calls.map(call => call[0]),
    ['gh', 'build', 'gh'],
  );
  assert.deepEqual(calls[0]![1]!.split(' ').slice(0, 2), ['release', 'view']);
  const argv = calls[2]![1]!.split(' ');
  assert.deepEqual(argv.slice(0, 3), ['release', 'create', tag]);
  assert.ok(argv.includes('--draft'), 'the release is a draft');
  assert.ok(argv.includes('--prerelease'), 'the release is a pre-release');
  assert.ok(argv.includes('--generate-notes'), 'the notes are generated');
  const artifacts = argv.filter(argument => argument.startsWith('/')).map(argument => argument.split('/').pop());
  assert.deepEqual(artifacts, [`software-factory-${version}.tar`, `software-factory-${version}.tar.sha256`, 'build-report.json']);
  for (const artifact of argv.filter(argument => argument.startsWith('/'))) assert.ok(existsSync(artifact), `${artifact} exists`);
  assert.equal(calls[2]![2], `${tag}  | ${tag} `, 'the draft is created once the tag is in both repositories');
  // The order: the build first, while the version carries no tag anywhere.
  assert.equal(calls[1]![2], ' | ', 'the release is built while no tag exists');
});

test('a gh failure after the tag is sent is resumed by the same command, which creates only the draft release', async t => {
  const world = publicationWorld(t);
  writeFileSync(world.createFailure, '');
  const interrupted = world.publish();
  assert.equal(interrupted.status, 2);
  assert.match(interrupted.stderr, /RELEASE_PUBLISH_RELEASE_FAILED/);
  // What the interruption left: the tag in the repository and in the origin, and no GitHub Release.
  assert.equal(world.localTags(), tag);
  assert.equal(world.remoteTags(), tag);
  assert.equal(world.releaseExists(), false);
  assert.deepEqual(
    world.recorded().map(call => call[0]),
    ['gh', 'build', 'gh'],
  );
  rmSync(world.createFailure);
  const before = world.gitRecorded().length;
  const resumed = world.publish();
  assert.equal(resumed.status, 0, resumed.stderr);
  const report = JSON.parse(resumed.stdout) as { code: string; release: string; tag: string; archiveSha256: string };
  assert.equal(report.code, 'RELEASE_PUBLISHED');
  assert.equal(report.release, version);
  assert.equal(report.tag, tag);
  assert.match(report.archiveSha256, /^[0-9a-f]{64}$/);
  // Neither created nor sent again: the same command rebuilt the artifacts and created the missing draft.
  const tags = world
    .gitRecorded()
    .slice(before)
    .filter(call => call.startsWith('tag --annotate') || call.startsWith('push '));
  assert.deepEqual(tags, [], 'the resumed publication creates and sends no tag');
  const calls = world.recorded().slice(3);
  assert.deepEqual(
    calls.map(call => call[0]),
    ['gh', 'build', 'gh'],
  );
  assert.deepEqual(calls[0]![1]!.split(' ').slice(0, 2), ['release', 'view']);
  assert.equal(calls[1]![2], `${tag} | ${tag}`, 'the artifacts are rebuilt while the tag is already in both repositories');
  const argv = calls[2]![1]!.split(' ');
  assert.deepEqual(argv.slice(0, 3), ['release', 'create', tag]);
  assert.ok(argv.includes('--draft'), 'the release is a draft');
  assert.ok(argv.includes('--prerelease'), 'the release is a pre-release');
  assert.ok(argv.includes('--generate-notes'), 'the notes are generated');
  assert.deepEqual(
    argv.filter(argument => argument.startsWith('/')).map(argument => argument.split('/').pop()),
    [`software-factory-${version}.tar`, `software-factory-${version}.tar.sha256`, 'build-report.json'],
  );
  for (const artifact of argv.filter(argument => argument.startsWith('/'))) assert.ok(existsSync(artifact), `${artifact} exists`);
  assert.equal(world.releaseExists(), true);
  assert.deepEqual(world.remoteRefs(), ['refs/heads/main', `refs/tags/${tag}`]);
});

test('a failed build leaves no tag, local or in the origin, and creates no release', async t => {
  const world = publicationWorld(t);
  writeFileSync(world.buildFailure, '');
  const result = world.publish();
  assert.equal(result.status, 2);
  assert.match(result.stderr, /RELEASE_PUBLISH_BUILD_FAILED/);
  assert.equal(world.localTags(), '');
  assert.equal(world.remoteTags(), '');
  assert.deepEqual(world.remoteRefs(), ['refs/heads/main']);
  assert.deepEqual(
    world.recorded().map(call => call[0]),
    ['gh', 'build'],
  );
  assert.equal(world.releaseExists(), false);
});

test('a host that is not linux-x64 is refused with its code, whatever the machine runs, with no effect at all', async t => {
  const world = publicationWorld(t);
  for (const host of ['linux-arm64', 'darwin-x64']) {
    const result = world.publish({ FACTORY_RELEASE_HOST: host });
    assert.equal(result.status, 1, result.stderr);
    const refusal = JSON.parse(result.stderr) as { code: string; message: string };
    assert.equal(refusal.code, 'RELEASE_PUBLISH_HOST_UNSUPPORTED');
    assert.match(refusal.message, new RegExp(`The host is ${host}; only linux-x64 publishes a release`));
  }
  assert.equal(world.localTags(), '');
  assert.equal(world.remoteTags(), '');
  assert.deepEqual(world.remoteRefs(), ['refs/heads/main']);
  assert.deepEqual(
    world.recorded().map(call => call[0]),
    ['gh', 'gh'],
    'the refused publication builds nothing',
  );
  assert.equal(world.releaseExists(), false);
});

test('a host the script cannot read is refused as a fact it could not collect, with no effect', async t => {
  const world = publicationWorld(t);
  const result = world.publish({ FACTORY_RELEASE_HOST: 'linux' });
  assert.equal(result.status, 2);
  const refusal = JSON.parse(result.stderr) as { code: string; message: string };
  assert.equal(refusal.code, 'RELEASE_PUBLISH_FACTS_UNAVAILABLE');
  assert.match(refusal.message, /FACTORY_RELEASE_HOST must be <platform>-<arch>; it is "linux"/);
  assert.equal(world.localTags(), '');
  assert.equal(world.remoteTags(), '');
  assert.deepEqual(
    world.recorded().map(call => call[0]),
    [],
    'nothing is read from gh either',
  );
  assert.equal(world.releaseExists(), false);
});

test('a commit the integral validation did not prove is refused with its code and the commit the record covers, with no effect at all', async t => {
  const world = publicationWorld(t);
  world.validate(otherCommit);
  const result = world.publish();
  assert.equal(result.status, 1);
  const refusal = JSON.parse(result.stderr) as { code: string; message: string };
  assert.equal(refusal.code, 'RELEASE_PUBLISH_VALIDATION_OTHER_COMMIT');
  assert.match(refusal.message, new RegExp(`${otherCommit}, not HEAD ${world.head}`));
  assert.equal(world.localTags(), '');
  assert.equal(world.remoteTags(), '');
  assert.deepEqual(world.remoteRefs(), ['refs/heads/main']);
  assert.deepEqual(
    world.recorded().map(call => call[0]),
    ['gh'],
    'the refused publication builds nothing',
  );
  assert.equal(world.releaseExists(), false);
});

test('a record of this commit with a check that did not pass is refused naming that check, with no effect', async t => {
  const world = publicationWorld(t);
  world.validate(world.head, { types: 'passed', 'integral-pass': 'passed', 'e2e-release': 'failed' });
  const result = world.publish();
  assert.equal(result.status, 1);
  const refusal = JSON.parse(result.stderr) as { code: string; message: string };
  assert.equal(refusal.code, 'RELEASE_PUBLISH_VALIDATION_FAILED');
  assert.match(refusal.message, /did not pass: e2e-release/);
  assert.equal(world.localTags(), '');
  assert.equal(world.remoteTags(), '');
  assert.equal(world.releaseExists(), false);
});
