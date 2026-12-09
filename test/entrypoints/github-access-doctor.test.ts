import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { remainingMs, untilHolds } from '../runner/budget.js';
import { controllerConfiguration, prepareController } from './controller-configuration.js';
import { writeMigratedConfiguration } from './configuration.fixture.js';
import { fixture } from './github-access.fixture.js';

// The authenticated doctor through the CLI and the controller it asks: the process boundary of GitHub access. The adapters' access
// checks are proved in process in github-access.test.ts.
function invoke(root: string, args: string[], fixturePath: string) {
  const child = spawn(
    process.execPath,
    ['--import', join(fixturePath, 'native-fixture.mjs'), resolve('dist/src/entrypoints/cli.js'), ...args, '--root', root, '--json'],
    {
      env: { PATH: `${fixturePath}:${process.env.PATH ?? ''}`, GH_TOKEN: 'synthetic-personal-not-authorized', HOME: '/forbidden-personal-profile' },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  let stdout = '',
    stderr = '';
  child.stdout.on('data', data => {
    stdout += String(data);
  });
  child.stderr.on('data', data => {
    stderr += String(data);
  });
  return {
    child,
    result: new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', code => resolve({ code, stdout, stderr }));
    }),
  };
}

test('authenticated doctor is owned by the controller and never persists grants or uses the CLI personal identity', { timeout: remainingMs() }, async t => {
  const options = await fixture(t, 'controller');
  await prepareController(options.root);
  const config = controllerConfiguration
    .replace('credentials/unused.pem', 'credentials/app.pem')
    .replace('repositories: []', 'repositories: [{repository: acme/project, base: main, installationId: 2, workflows: false}]')
    .replace('ticketSources: []', 'ticketSources: [{tracker: github, repository: acme/project, discover: true}]');
  await writeMigratedConfiguration(options.root, config);
  const unavailable = await invoke(options.root, ['doctor', '--authenticated'], options.root).result;
  assert.equal(unavailable.code, 3);
  assert.match(unavailable.stderr, /CONTROLLER_UNAVAILABLE/);
  const owner = invoke(options.root, ['run'], options.root);
  t.after(async () => {
    owner.child.kill('SIGTERM');
    await owner.result;
  });
  await untilHolds('controller available', async () => (await invoke(options.root, ['status'], options.root).result).code === 0, 20);
  const result = await invoke(options.root, ['doctor', '--authenticated'], options.root).result;
  assert.equal(result.code, 0, result.stdout + result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.kind, 'access');
  assert.equal(report.scope, 'authenticated');
  assert.equal(report.results[0].tracker.status, 'ok');
  assert.equal(report.results[0].repository.status, 'ok');
  assert.doesNotMatch(result.stdout + result.stderr, /synthetic-installation-secret|synthetic-personal-not-authorized|PRIVATE KEY/);
  const status = JSON.parse((await invoke(options.root, ['status'], options.root).result).stdout);
  assert.equal(status.historyLength, 0, 'diagnosis is not a durable command or workflow');
  owner.child.kill('SIGTERM');
  const stopped = await owner.result;
  assert.equal(stopped.code, 0, stopped.stderr);
  const database = await readFile(join(options.root, 'data/control.sqlite'));
  assert.equal(database.includes(Buffer.from('synthetic-installation-secret')), false);
  assert.equal(database.includes(Buffer.from('PRIVATE KEY')), false);
});
