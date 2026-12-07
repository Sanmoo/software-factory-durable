import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { FactoryDirectoryEntry, FactoryDirectoryListing } from '../../src/contracts/index.js';
import { environmentOutcome, evaluateFactoryDirectory } from '../../src/control/rules/environment.js';
import { noticesDue, type NoticeFacts } from '../../src/control/rules/notices.js';
import type { WorkEnvironment } from '../../src/control/types.js';

const at = '2026-12-06T10:00:00.000Z';
const observedAt = '2026-12-06T09:59:00.000Z';
const commit = 'b'.repeat(40);
const context = { workId: 'w', repository: 'acme/project', base: 'main', at };
const notEvaluated: WorkEnvironment = { state: 'not-evaluated', since: '2026-12-05T00:00:00.000Z', code: null };
// A stand-in hash that shows exactly which text was hashed.
const hash = (text: string) => `H(${text})`;
const file = (path: string, sha256: string, content = 'Zm9v', size = 3): FactoryDirectoryEntry => ({ path, type: 'file', size, content, sha256 });
const listed = (...entries: FactoryDirectoryEntry[]): FactoryDirectoryListing => ({ kind: 'listed', observedAt, commit, entries });
const errorsOf = (observation: ReturnType<typeof evaluateFactoryDirectory>) => (observation.kind === 'invalid' ? observation.errors : []);

test('a directory with its Dockerfile is declared, pinned with the content of every file, sorted by path', () => {
  const observation = evaluateFactoryDirectory(
    listed(file('setup/install.sh', '2'.repeat(64), 'aW5zdGFsbA=='), file('Dockerfile', '1'.repeat(64), 'RlJPTQ==')),
    hash,
  );
  assert.deepEqual(observation, {
    kind: 'declared',
    observedAt,
    commit,
    sha256: `H(${'1'.repeat(64)}  Dockerfile\n${'2'.repeat(64)}  setup/install.sh\n)`,
    declaration: {
      files: [
        { path: 'Dockerfile', sha256: '1'.repeat(64), content: 'RlJPTQ==' },
        { path: 'setup/install.sh', sha256: '2'.repeat(64), content: 'aW5zdGFsbA==' },
      ],
    },
  });
});

test('the hash of the directory is the hash of its canonical manifest: listing order does not matter, any changed file changes it', () => {
  const sha = (...entries: FactoryDirectoryEntry[]) => {
    const observation = evaluateFactoryDirectory(listed(...entries), hash);
    return observation.kind === 'declared' ? observation.sha256 : null;
  };
  const dockerfile = file('Dockerfile', '1'.repeat(64));
  assert.equal(sha(dockerfile, file('a.sh', '2'.repeat(64))), sha(file('a.sh', '2'.repeat(64)), dockerfile));
  assert.notEqual(sha(dockerfile, file('a.sh', '2'.repeat(64))), sha(dockerfile, file('a.sh', '3'.repeat(64))));
  assert.notEqual(sha(dockerfile, file('a.sh', '2'.repeat(64))), sha(dockerfile, file('b.sh', '2'.repeat(64))));
});

test('a directory without a regular Dockerfile is invalid and says what to create', () => {
  const observation = evaluateFactoryDirectory(listed(file('environment.yaml', '1'.repeat(64))), hash);
  assert.deepEqual(observation, {
    kind: 'invalid',
    observedAt,
    commit,
    layout: 'directory',
    sha256: `H(${'1'.repeat(64)}  environment.yaml\n)`,
    errors: [{ path: '.factory/Dockerfile', message: 'required: a regular file describing the development environment the Work runs in' }],
  });
  const linked = evaluateFactoryDirectory(listed({ path: 'Dockerfile', type: 'symlink', size: 12 }), hash);
  assert.deepEqual(errorsOf(linked), [
    { path: '.factory/Dockerfile', message: 'a symlink; only regular files are allowed' },
    { path: '.factory/Dockerfile', message: 'required: a regular file describing the development environment the Work runs in' },
  ]);
  assert.equal(linked.kind === 'invalid' && linked.sha256, null, 'nothing to hash without the content of every file');
});

test('symlinks, submodules and the name reserved for the Factory are refused, each with its path', () => {
  const observation = evaluateFactoryDirectory(
    listed(
      file('Dockerfile', '1'.repeat(64)),
      { path: 'tools/link', type: 'symlink', size: 5 },
      { path: 'vendor', type: 'other', size: 0 },
      file('.factory-agent/agent', '2'.repeat(64)),
    ),
    hash,
  );
  assert.deepEqual(errorsOf(observation), [
    { path: '.factory/.factory-agent/agent', message: '.factory-agent is reserved for the Factory' },
    { path: '.factory/tools/link', message: 'a symlink; only regular files are allowed' },
    { path: '.factory/vendor', message: 'not a regular file (a submodule or another kind of entry); only regular files are allowed' },
  ]);
});

test('the directory is bounded in number of files and in total bytes', () => {
  const many = Array.from({ length: 64 }, (_, index) => file(`f${String(index).padStart(2, '0')}`, '2'.repeat(64)));
  assert.equal(evaluateFactoryDirectory(listed(file('Dockerfile', '1'.repeat(64)), ...many.slice(1)), hash).kind, 'declared', '64 files fit');
  assert.deepEqual(errorsOf(evaluateFactoryDirectory(listed(file('Dockerfile', '1'.repeat(64)), ...many), hash)), [
    { path: '.factory', message: 'at most 64 files' },
  ]);
  const half = 131072;
  assert.equal(evaluateFactoryDirectory(listed(file('Dockerfile', '1'.repeat(64), 'x', half), file('b', '2'.repeat(64), 'x', half)), hash).kind, 'declared');
  assert.deepEqual(errorsOf(evaluateFactoryDirectory(listed(file('Dockerfile', '1'.repeat(64), 'x', half), file('b', '2'.repeat(64), 'x', half + 1)), hash)), [
    { path: '.factory', message: 'at most 262144 bytes in total' },
  ]);
});

test('a file listed without its content (beyond the bounds) is never declared', () => {
  const observation = evaluateFactoryDirectory(listed({ path: 'Dockerfile', type: 'file', size: 3 }), hash);
  assert.deepEqual([observation.kind, observation.kind === 'invalid' && observation.sha256], ['invalid', null]);
  assert.deepEqual(errorsOf(observation), [{ path: '.factory/Dockerfile', message: 'its content was not read' }]);
});

test('only a regular file with both its hash and its content is hashed into the manifest', () => {
  const sha = (entry: FactoryDirectoryEntry) => {
    const observation = evaluateFactoryDirectory(listed(file('Dockerfile', '1'.repeat(64)), entry), hash);
    return observation.kind === 'invalid' ? observation.sha256 : 'declared';
  };
  assert.equal(sha({ path: 'a.sh', type: 'file', size: 3, sha256: '2'.repeat(64) }), null, 'a hash without content');
  assert.equal(sha({ path: 'a.sh', type: 'symlink', size: 3, sha256: '2'.repeat(64), content: 'Zm9v' }), null, 'a symlink');
});

test('a regular file read without its hash is never declared', () => {
  const observation = evaluateFactoryDirectory(listed({ path: 'Dockerfile', type: 'file', size: 3, content: 'Zm9v' }), hash);
  assert.deepEqual([observation.kind, observation.kind === 'invalid' && observation.sha256], ['invalid', null]);
});

test('an invalid directory reports at most 32 errors', () => {
  const links = Array.from({ length: 40 }, (_, index) => ({ path: `l${index}`, type: 'symlink' as const, size: 0 }));
  assert.equal(errorsOf(evaluateFactoryDirectory(listed(...links), hash)).length, 32);
});

test('a declared directory pins the Work at .factory by commit and manifest hash, with the content', () => {
  const declaration = { files: [{ path: 'Dockerfile', sha256: '1'.repeat(64), content: 'RlJPTQ==' }] };
  assert.deepEqual(environmentOutcome(notEvaluated, { kind: 'declared', observedAt, commit, sha256: 'e'.repeat(64), declaration }, context), {
    environment: { state: 'pinned', pinnedAt: at, observedAt, pin: { path: '.factory', commit, sha256: 'e'.repeat(64), declaration } },
    impediment: null,
    event: `environment-pinned:${commit}:${'e'.repeat(64)}`,
  });
});

test('without .factory/ the Work does not start: the impediment and the Notice name .factory/Dockerfile and what to put in it', () => {
  const outcome = environmentOutcome(notEvaluated, { kind: 'missing', observedAt, commit, layout: 'directory' }, context)!;
  assert.deepEqual(outcome.environment, { state: 'not-declared', commit, observedAt, layout: 'directory' });
  assert.deepEqual([outcome.impediment?.code, outcome.impediment?.owner], ['ENVIRONMENT_NOT_DECLARED', 'developer']);
  assert.equal(
    outcome.impediment?.nextStep,
    'acme/project (main at bbbbbbbbbbbb) has no .factory/Dockerfile; every repository declares the environment its Work runs in. ' +
      'Merge that file into main (a Dockerfile of the development environment the Work runs in; the files it COPYs go in .factory/ too); ' +
      'polling re-reads it and this Work starts with the declared environment. There is no fallback to the generic guest.',
  );
  const [notice] = noticesDue(noticeFacts(outcome));
  assert.ok(notice!.body.split('\n').includes('This Work cannot start: `acme/project` has no `.factory/Dockerfile` on `main`.'));
  assert.ok(
    notice!.body
      .split('\n')
      .includes(
        'Commit `.factory/Dockerfile`, a Dockerfile of the development environment the Work runs in (the files it COPYs go in `.factory/` too), to `main`. The Software Factory reads it again on each pass and starts the Work.',
      ),
  );
});

test('an invalid directory keeps the Work from starting: the impediment and the Notice name .factory/ and its errors', () => {
  const errors = [{ path: '.factory/link', message: 'a symlink; only regular files are allowed' }];
  const outcome = environmentOutcome(notEvaluated, { kind: 'invalid', observedAt, commit, sha256: null, errors, layout: 'directory' }, context)!;
  assert.deepEqual(outcome.environment, { state: 'invalid', commit, sha256: null, errors, observedAt, layout: 'directory' });
  assert.equal(outcome.impediment?.code, 'ENVIRONMENT_DECLARATION_INVALID');
  assert.equal(
    outcome.impediment?.nextStep,
    '.factory/ of acme/project (main at bbbbbbbbbbbb) is invalid: .factory/link: a symlink; only regular files are allowed. ' +
      'Fix it on main (a Dockerfile of the development environment the Work runs in; the files it COPYs go in .factory/ too); ' +
      'polling re-reads it. There is no fallback to the generic guest.',
  );
  const [notice] = noticesDue(noticeFacts(outcome));
  assert.ok(notice!.body.split('\n').includes('This Work cannot start: `.factory/` on `main` is invalid:'));
  assert.match(notice!.body, /Commit a fix of `\.factory\/` to `main`\./);
});

function noticeFacts(outcome: NonNullable<ReturnType<typeof environmentOutcome>>): NoticeFacts {
  return {
    result: 'open',
    repository: { repository: 'acme/project', repositoryId: 1, base: 'main' },
    impediments: [outcome.impediment!],
    environment: outcome.environment,
    authorization: {
      source: 'github-rest',
      basis: { repositoryConfigured: true, issueState: 'open', label: { id: 5, name: 'ready-for-agent' } },
      publication: { observedAt: at, completeness: 'complete', associatedPullRequests: 0, limitations: [] },
      state: 'authorized',
      observedAt: at,
      tracking: 'labels',
    },
    execution: null,
    told: [],
  };
}
