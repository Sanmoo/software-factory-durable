import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { test } from 'node:test';
import { writeSkillPackVersion } from '../../scripts/skill-pack/version.ts';

// The command that writes a version of the pack, driven against a test-owned git repository and never the checkout: it registers the
// version main published and gives the source the next id (docs/adr/0005-skill-packs-built-from-git.md).
const source = 'assets/skill-pack-source';
const manifestPath = `${source}/manifest.json`;
const versionsPath = 'assets/skill-pack-versions.json';
const idsPath = 'src/contracts/skill-pack.ts';
// The environment every git of this test runs with, the command's own included: a commit identity of the test's own and no global or
// system configuration, so no ambient configuration decides what the repository holds. The GIT_ variables of an enclosing hook or shell
// (GIT_DIR, GIT_INDEX_FILE, ...) are dropped: the fixture never reaches another repository, the shared checkout above all.
const ambient = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')));
const identity = {
  GIT_AUTHOR_NAME: 'f',
  GIT_AUTHOR_EMAIL: 'f@x',
  GIT_COMMITTER_NAME: 'f',
  GIT_COMMITTER_EMAIL: 'f@x',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
};
const commandEnv = { ...ambient, ...identity };
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
const promptOf = (id: string) => `Read /artifacts/factory/skill-pack/${id}/skills/implement/SKILL.md and follow it.\n`;

// A pack of one prompt and one skill, the smallest the command reads: the manifest, its two hashes and the guest path of the prompt.
const pack = (version: number, skill: string) => {
  const id = `factory-skills-v${version}`;
  const prompt = promptOf(id);
  const manifest = {
    id,
    version: `${version}.0.0`,
    guestDirectory: `/artifacts/factory/skill-pack/${id}`,
    skills: [{ name: 'implement', path: 'skills/implement/SKILL.md', role: 'builder' }],
    prompts: [{ name: 'implement', path: 'prompts/implement.md', role: 'builder' }],
    files: [
      { path: 'prompts/implement.md', sha256: sha256(prompt) },
      { path: 'skills/implement/SKILL.md', sha256: sha256(skill) },
    ],
  };
  return {
    [manifestPath]: `${JSON.stringify(manifest, null, 2)}\n`,
    [`${source}/prompts/implement.md`]: prompt,
    [`${source}/skills/implement/SKILL.md`]: skill,
  };
};

const registry = (published: readonly { id: string; tree: string }[]) =>
  `{\n  "published": [\n${published.map(entry => `    { "id": "${entry.id}", "tree": "${entry.tree}" }`).join(',\n')}\n  ]\n}\n`;
const idList = (ids: readonly string[]) =>
  `// The versioned packs, oldest first, the source last.\nexport const factorySkillPackIds = [\n${ids.map(id => `  '${id}',`).join('\n')}\n] as const;\n`;
const idsOf = (text: string) =>
  [...(/export const factorySkillPackIds = \[([\s\S]*?)\] as const;/.exec(text)?.[1] ?? '').matchAll(/'([^']+)'/g)].map(match => match[1]);
const publishedOf = (repo: Repo) => (JSON.parse(repo.read(versionsPath)) as { published: { id: string; tree: string }[] }).published;

function repository() {
  const dir = mkdtempSync(join(tmpdir(), 'skill-pack-version-'));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', env: commandEnv, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  const write = (path: string, text: string) => {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  };
  const read = (path: string) => readFileSync(join(dir, path), 'utf8');
  const commit = (message: string) => {
    git('add', '-A');
    git('commit', '-q', '-m', message);
    return git('rev-parse', 'HEAD');
  };
  // Every file of the working tree, .git aside, to prove what a run wrote and what it left alone.
  const snapshot = () =>
    Object.fromEntries(
      readdirSync(dir, { recursive: true, withFileTypes: true })
        .filter(entry => entry.isFile())
        .map(entry => relative(dir, join(entry.parentPath, entry.name)))
        .filter(path => !path.split('/').includes('.git'))
        .sort()
        .map(path => [path, read(path)]),
    );
  const tree = (ref = 'HEAD') => git('rev-parse', `${ref}:${source}`);
  git('init', '-q', '-b', 'main');
  return { dir, git, write, read, commit, snapshot, tree, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

type Repo = ReturnType<typeof repository>;

const publish = (repo: Repo, published: readonly { id: string; tree: string }[], version: number, skill: string) => {
  for (const [path, text] of Object.entries(pack(version, skill))) repo.write(path, text);
  repo.write(versionsPath, registry(published));
  repo.write(idsPath, idList([...published.map(entry => entry.id), `factory-skills-v${version}`]));
  return repo.commit(`source factory-skills-v${version}`);
};

// main as the registry and the source leave it after `count` published versions: the source holds the version after the last one.
function main(count: number) {
  const repo = repository();
  const published: { id: string; tree: string }[] = [];
  const commits: string[] = [];
  for (let version = 1; version <= count + 1; version++) {
    commits.push(publish(repo, published, version, `Do it, version ${version}.\n`));
    if (version <= count) published.push({ id: `factory-skills-v${version}`, tree: repo.tree() });
  }
  return { ...repo, published, commits };
}

test('a source with the tree of main changes nothing', t => {
  const repo = main(1);
  t.after(repo.cleanup);
  const before = repo.snapshot();
  assert.deepEqual(writeSkillPackVersion(repo.dir, commandEnv), { id: 'factory-skills-v2', changed: [] });
  assert.deepEqual(repo.snapshot(), before);
});

test('a source changed under the id of main is published as the next version, every path and every hash rewritten', t => {
  const repo = main(1);
  t.after(repo.cleanup);
  repo.git('switch', '-q', '-c', 'work');
  repo.write(`${source}/skills/implement/SKILL.md`, 'Do it, carefully.\n');
  const baseTree = repo.tree('main');
  assert.deepEqual(writeSkillPackVersion(repo.dir, commandEnv), {
    id: 'factory-skills-v3',
    changed: [manifestPath, `${source}/prompts/implement.md`, versionsPath, idsPath].sort(),
  });
  const manifest = JSON.parse(repo.read(manifestPath)) as { id: string; version: string; guestDirectory: string; files: unknown };
  assert.deepEqual([manifest.id, manifest.version, manifest.guestDirectory], ['factory-skills-v3', '3.0.0', '/artifacts/factory/skill-pack/factory-skills-v3']);
  assert.equal(repo.read(`${source}/prompts/implement.md`), promptOf('factory-skills-v3'));
  assert.deepEqual(manifest.files, [
    { path: 'prompts/implement.md', sha256: '172c655a43fd35777e35c84730aa5a890ef70707d83d415f7f581d5d52796b85' },
    { path: 'skills/implement/SKILL.md', sha256: '05359e903b78753435d3f4b9c04d8df07e8782d6dd70d83055926e327d4e2266' },
  ]);
  assert.deepEqual(publishedOf(repo), [...repo.published, { id: 'factory-skills-v2', tree: baseTree }]);
  assert.deepEqual(idsOf(repo.read(idsPath)), ['factory-skills-v1', 'factory-skills-v2', 'factory-skills-v3']);
  assert.match(repo.read(idsPath), /^\/\/ The versioned packs/, 'the command rewrites the list alone');
});

test('a base that already reached the number the branch chose is registered, and the source takes the next one', t => {
  const repo = main(2);
  t.after(repo.cleanup);
  const baseTree = repo.tree('main');
  repo.git('switch', '-q', '-c', 'work', repo.commits[1]!);
  for (const [path, text] of Object.entries(pack(3, 'Do it, my way.\n'))) repo.write(path, text);
  repo.write(versionsPath, `${repo.git('show', `main:${versionsPath}`)}\n`);
  repo.write(idsPath, idList(['factory-skills-v1', 'factory-skills-v2', 'factory-skills-v3']));
  assert.equal(writeSkillPackVersion(repo.dir, commandEnv).id, 'factory-skills-v4');
  assert.deepEqual(publishedOf(repo), [...repo.published, { id: 'factory-skills-v3', tree: baseTree }]);
  assert.deepEqual(idsOf(repo.read(idsPath)), ['factory-skills-v1', 'factory-skills-v2', 'factory-skills-v3', 'factory-skills-v4']);
  const manifest = JSON.parse(repo.read(manifestPath)) as { id: string; files: { path: string; sha256: string }[] };
  assert.deepEqual([manifest.id, repo.read(`${source}/prompts/implement.md`)], ['factory-skills-v4', promptOf('factory-skills-v4')]);
  assert.deepEqual(manifest.files[1], { path: 'skills/implement/SKILL.md', sha256: sha256('Do it, my way.\n') });
});

test('the base is origin/main, and main answers only when the clone has no remote', t => {
  const repo = main(2);
  t.after(repo.cleanup);
  const baseTree = repo.tree('main');
  repo.git('update-ref', 'refs/remotes/origin/main', repo.git('rev-parse', 'main'));
  repo.git('switch', '-q', '-c', 'work', repo.commits[1]!);
  repo.git('update-ref', 'refs/heads/main', repo.commits[1]!);
  repo.write(versionsPath, registry(repo.published));
  repo.write(`${source}/skills/implement/SKILL.md`, 'Do it, mine.\n');
  assert.equal(writeSkillPackVersion(repo.dir, commandEnv).id, 'factory-skills-v4', 'the local main a shared clone left behind is not the base');
  assert.deepEqual(publishedOf(repo), [...repo.published, { id: 'factory-skills-v3', tree: baseTree }]);
});

test('a source changed under an earlier id also registers the version main published and takes the next id', t => {
  const repo = main(2);
  t.after(repo.cleanup);
  const baseTree = repo.tree('main');
  repo.git('switch', '-q', '-c', 'work', repo.commits[1]!);
  repo.write(versionsPath, `${repo.git('show', `main:${versionsPath}`)}\n`);
  repo.write(`${source}/skills/implement/SKILL.md`, 'Do it, mine.\n');
  assert.equal(writeSkillPackVersion(repo.dir, commandEnv).id, 'factory-skills-v4');
  assert.deepEqual(publishedOf(repo), [...repo.published, { id: 'factory-skills-v3', tree: baseTree }]);
  assert.deepEqual(idsOf(repo.read(idsPath)), ['factory-skills-v1', 'factory-skills-v2', 'factory-skills-v3', 'factory-skills-v4']);
});

test('a source with an id main does not know only gets its hashes recalculated', t => {
  const repo = main(1);
  t.after(repo.cleanup);
  repo.git('switch', '-q', '-c', 'work');
  for (const [path, text] of Object.entries(pack(3, 'Do it, my way.\n'))) repo.write(path, text);
  repo.write(versionsPath, registry([...repo.published, { id: 'factory-skills-v2', tree: repo.tree('main') }]));
  repo.write(idsPath, idList(['factory-skills-v1', 'factory-skills-v2', 'factory-skills-v3']));
  repo.write(`${source}/skills/implement/SKILL.md`, 'Do it, my way, with a late edit.\n');
  const [versions, ids] = [repo.read(versionsPath), repo.read(idsPath)];
  assert.deepEqual(writeSkillPackVersion(repo.dir, commandEnv), { id: 'factory-skills-v3', changed: [manifestPath] });
  assert.deepEqual([repo.read(versionsPath), repo.read(idsPath)], [versions, ids], 'the registry and the list keep their content');
  const manifest = JSON.parse(repo.read(manifestPath)) as { files: { path: string; sha256: string }[] };
  assert.deepEqual(manifest.files[1], { path: 'skills/implement/SKILL.md', sha256: sha256('Do it, my way, with a late edit.\n') });
});

test('running the command again leaves the second run with nothing to write', t => {
  const repo = main(1);
  t.after(repo.cleanup);
  repo.git('switch', '-q', '-c', 'work');
  repo.write(`${source}/skills/implement/SKILL.md`, 'Do it, carefully.\n');
  const first = writeSkillPackVersion(repo.dir, commandEnv);
  const after = repo.snapshot();
  assert.deepEqual(writeSkillPackVersion(repo.dir, commandEnv), { id: first.id, changed: [] });
  assert.deepEqual(repo.snapshot(), after);
});

test('a conflict marker in the pack, the registry or the list of ids fails the command, names the files and writes nothing', t => {
  const repo = main(1);
  t.after(repo.cleanup);
  repo.git('switch', '-q', '-c', 'work');
  repo.write(`${source}/skills/implement/SKILL.md`, '<<<<<<< HEAD\nDo it.\n=======\nDo it, theirs.\n>>>>>>> main\n');
  repo.write(versionsPath, repo.read(versionsPath).replace('  "published": [', '<<<<<<< HEAD\n  "published": ['));
  repo.write(idsPath, repo.read(idsPath).replace('] as const;', '=======\n] as const;\n>>>>>>> main'));
  const before = repo.snapshot();
  const failed = (() => {
    try {
      writeSkillPackVersion(repo.dir, commandEnv);
    } catch (error) {
      return error as Error;
    }
    return undefined;
  })();
  assert.match(failed?.message ?? '', /^SKILL_PACK_CONFLICT: /);
  for (const path of [`${source}/skills/implement/SKILL.md`, versionsPath, idsPath]) assert.ok(failed?.message.includes(path), path);
  assert.deepEqual(repo.snapshot(), before);
});

test('the command is an npm script of its own and runs in neither the build, the Entry Points nor the pre-commit hook', () => {
  const scripts = (JSON.parse(readFileSync('package.json', 'utf8')) as { scripts: Record<string, string> }).scripts;
  assert.equal(scripts['skill-pack:version'], 'node scripts/skill-pack/version.ts');
  assert.deepEqual(
    Object.entries(scripts)
      .filter(([, command]) => command.includes('skill-pack/version.ts'))
      .map(([name]) => name),
    ['skill-pack:version'],
  );
  assert.doesNotMatch(readFileSync('.githooks/pre-commit', 'utf8'), /skill-pack\/version/);
});
