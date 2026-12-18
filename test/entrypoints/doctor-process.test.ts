import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { remainingMs } from '../runner/budget.js';

// What only a process of its own shows of the CLI: what importing its modules reaches under `--permission` and a forbidden profile
// (isolation between processes), and `doctor` under a module resolution that lacks the pi SDK, which is process-wide. The reports and
// exit codes of `doctor`: doctor.test.ts.
const cli = resolve('dist/src/entrypoints/cli.js');

test('importing public modules cannot write, spawn probes, or read a personal profile', { timeout: remainingMs() }, async () => {
  const { pathToFileURL } = await import('node:url');
  const root = await mkdtemp(join(tmpdir(), 'factory-import-'));
  try {
    const script =
      `await import(${JSON.stringify(pathToFileURL(cli).href)});\n` +
      `await import(${JSON.stringify(pathToFileURL(resolve('dist/src/sandbox/index.js')).href)});\n` +
      `await import(${JSON.stringify(pathToFileURL(resolve('dist/src/control/index.js')).href)});\n` +
      `await import(${JSON.stringify(pathToFileURL(resolve('dist/src/protocol/index.js')).href)});`;
    const result = spawnSync(process.execPath, ['--permission', `--allow-fs-read=${resolve('.')}`, '--input-type=module', '-e', script], {
      cwd: root,
      encoding: 'utf8',
      env: { HOME: join(root, 'forbidden-profile'), GH_TOKEN: 'synthetic-not-to-inherit' },
      timeout: remainingMs(),
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, '');
    assert.deepEqual(await readdir(root), []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('doctor fails as a local I/O failure, without a report, when the main file of the pi SDK is absent', { timeout: remainingMs() }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'factory-doctor-pi-sdk-'));
  try {
    const absentPiSdk = resolve('dist/test/workers/pi-sdk-index-absent.js');
    const result = spawnSync(process.execPath, ['--import', absentPiSdk, cli, 'doctor', '--root', root, '--json'], {
      encoding: 'utf8',
      timeout: remainingMs(),
    });
    assert.equal(result.status, 2, result.stderr);
    assert.equal(result.stdout, '');
    assert.equal(JSON.parse(result.stderr).code, 'LOCAL_IO_FAILED');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
