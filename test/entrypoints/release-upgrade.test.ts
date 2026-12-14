import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { after, before, test } from 'node:test';
import { spawn, spawnSync } from 'node:child_process';
import { chmod, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { inventoryTree } from '../../src/entrypoints/release-build.js';
import { questionId, storageWithPendingQuestion, writeFormatOne } from '../control/upgrade-fixture.js';
import { id, releaseBuild } from './release-fixture.js';
import { remainingMs, until } from '../runner/budget.js';
import { configuration, fakeRelease } from './upgrade-fixture.js';
import { writeMigratedConfiguration } from './configuration.fixture.js';

// I-local: the REAL release builder output (emitted JS, manifest declaring storage format 10) extracted NEXT TO a
// release on storage format 1 selected by its pinned launcher (a synthetic tree with a real manifest that still pins guest assets; it carries no code).
// The host Node runs the new release's `upgrade check/apply` (CLI → flock → upgrade owner), then the switched launcher starts the real
// controller (paused, no repository configured: no GitHub/network call), the local CLI reads/answers the pending Question over the real
// protocol and Ctrl+C stops it cleanly. The pending Question comes from the public Control with doubled execution (upgrade-fixture).
const sha = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');
let work: string, archive: string;
// Ticket 37: the run's shared release build (release-fixture), not a third build of its own; only the extraction roots are private.
before(async () => {
  const built = await releaseBuild();
  work = built.work;
  archive = join(built.output, built.report.archive);
});
after(async () => {
  if (work) await rm(work, { recursive: true, force: true });
});
/** A private installation root with the built release extracted in it (not selected); removed when the test ends. */
async function installationRoot(t: { after(fn: () => Promise<void>): void }, name: string) {
  const root = join(work, name);
  await mkdir(root, { mode: 0o700 });
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const directory of ['releases', 'credentials', 'data', 'environments', 'run']) await mkdir(join(root, directory), { mode: 0o700 });
  const extracted = spawnSync('tar', ['-xpf', archive, '-C', root, '--skip-old-files', 'releases'], { encoding: 'utf8' });
  assert.equal(extracted.status, 0, extracted.stderr);
  return root;
}
/** The host `node` running the built release's CLI (the upgrade is always run by the NEW release), as the usage text says. */
const builtCli = (root: string) => (args: string[]) =>
  spawnSync(
    '/usr/bin/env',
    [
      '-u',
      'NODE_OPTIONS',
      '-u',
      'NODE_PATH',
      '-u',
      'NODE_COMPILE_CACHE',
      'NODE_DISABLE_COMPILE_CACHE=1',
      'node',
      join(root, 'releases', id, 'dist/src/entrypoints/cli.js'),
      ...args,
    ],
    { encoding: 'utf8', timeout: remainingMs() },
  );

test('built release: extracted next to the previous one, explicit migration, switched selection, paused start, pending Question answered, clean stop', async t => {
  // Previous (pre-33) release selected; storage format 1 with a pending Question, paused, cleanly stopped.
  const root = await installationRoot(t, 'root');
  const previous = await fakeRelease(root, 'mvp-32.1', { storage: false, skillPack: 'factory-skills-v4', legacyFiles: true });
  await writeFile(join(root, 'factory'), previous.launcher, { mode: 0o755 });
  await writeMigratedConfiguration(root, configuration, { mode: 0o600 });
  await writeFile(join(root, 'credentials', 'github-app.pem'), 'synthetic-never-read', { mode: 0o600 });
  const source = join(work, 'source.sqlite');
  await storageWithPendingQuestion(source);
  await writeFormatOne(source, join(root, 'data', 'control.sqlite'));
  await chmod(join(root, 'data', 'control.sqlite'), 0o600);
  const releasesBefore = JSON.stringify(await inventoryTree(join(root, 'releases', 'mvp-32.1')));
  const target = builtCli(root);
  const checked = target(['upgrade', 'check']);
  assert.equal(checked.status, 0, checked.stderr);
  const report = JSON.parse(checked.stdout);
  assert.equal(report.code, 'UPGRADE_MIGRATION_REQUIRED');
  assert.deepEqual(
    report.checks.filter((item: { status: string }) => item.status === 'blocked'),
    [],
  );
  assert.equal(
    report.checks.find((item: { id: string }) => item.id === 'upgrade:target').status,
    'ok',
    'the built release is recognized by its manifest, next to a previous one whose manifest still lists its entries',
  );
  // Only what belongs to the installed artifact is proven here. The 3→4 step alone (other documents byte for byte, the refusal without the
  // explicit request, the rollback refusal) is in upgrade.test.ts; an older release refusing format 4 is in storage-migration-3-to-4.test.ts.
  assert.equal(sha(await readFile(join(root, 'factory'))), previous.manifest.launcher.sha256);
  await assert.rejects(stat(join(root, 'data', 'upgrade')), { code: 'ENOENT' }, 'check writes nothing');
  const applied = target([
    'upgrade',
    'apply',
    '--migrate',
    'factory-storage-1-to-2,factory-storage-2-to-3,factory-storage-3-to-4,factory-storage-4-to-5,factory-storage-5-to-6,factory-storage-6-to-7,factory-storage-7-to-8,factory-storage-8-to-9,factory-storage-9-to-10',
  ]);
  assert.equal(applied.status, 0, applied.stderr + applied.stdout);
  assert.equal(JSON.parse(applied.stdout).code, 'UPGRADE_COMPLETED');
  assert.equal(JSON.stringify(await inventoryTree(join(root, 'releases', 'mvp-32.1'))), releasesBefore, 'previous release preserved');
  // The installation launcher now selects the new release; doctor agrees.
  const factory = (args: string[]) => spawnSync(join(root, 'factory'), args, { encoding: 'utf8', timeout: remainingMs() });
  const doctor = JSON.parse(factory(['doctor', '--json']).stdout);
  assert.equal(doctor.release.release, id);
  assert.equal(doctor.checks.find((item: { id: string }) => item.id === 'release:selected').status, 'ok');
  // Start paused, inspect, answer the pending Question, stop cleanly.
  const run = spawn(join(root, 'factory'), ['run'], { stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = '';
  run.stderr.on('data', chunk => {
    stderr += String(chunk);
  });
  const exited = new Promise<number | null>(resolve => run.once('exit', code => resolve(code)));
  try {
    // The owner is up when its status answers: re-probed, bounded by the runner budget instead of 100 x 100 ms.
    const status = await until(
      () => `controller status (stderr: ${stderr.slice(-300)})`,
      async () => {
        const probe = factory(['status', '--json']);
        return probe.status === 0 ? probe : undefined;
      },
      100,
    );
    const view = JSON.parse(status.stdout).payload ?? JSON.parse(status.stdout);
    assert.deepEqual([view.paused, view.storage.format, view.questions.open], [true, 9, 1]);
    const question = JSON.parse(factory(['question', questionId, '--json']).stdout);
    assert.equal(question.question.state, 'open');
    const answered = factory(['answer', questionId, 'Use docs/factory.md']);
    assert.equal(answered.status, 0, answered.stderr);
    assert.equal(JSON.parse(factory(['question', questionId, '--json']).stdout).question.state, 'answered');
  } finally {
    run.kill('SIGINT');
  }
  assert.equal(await exited, 0, stderr);
  const restarted = spawnSync(join(root, 'factory'), ['upgrade', 'status'], { encoding: 'utf8', timeout: remainingMs() });
  assert.equal(JSON.parse(restarted.stdout).code, 'UPGRADE_COMPLETED');
  assert.equal(JSON.parse(restarted.stdout).storage.lifecycle.last.end, 'clean', 'the clean stop is recorded only after confirmed cessation/persistence');
  assert.doesNotMatch(await readFile(join(root, 'data', 'control.sqlite'), 'latin1'), /synthetic-never-read/);
});
