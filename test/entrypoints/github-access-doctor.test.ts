import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { remainingMs, untilHolds } from '../runner/budget.js';
import { runMain } from './cli-main.fixture.js';
import { controllerConfiguration, prepareController } from './controller-configuration.js';
import { writeMigratedConfiguration } from './configuration.fixture.js';
import { fixture } from './github-access.fixture.js';

// The authenticated doctor through the CLI and the controller it asks. The controller is a process of its own, for what reaches it and
// what does not: its `gh` is the double's executable, which refuses every token but the App's, and the personal identity in its
// environment is never the one it uses nor part of the report it gives. The CLI is `main` in this process: it only asks the controller.
// The adapters' access checks are proved in process in github-access.test.ts.
function owner(root: string) {
  const child = spawn(process.execPath, ['--import', join(root, 'native-fixture.mjs'), resolve('dist/src/entrypoints/cli.js'), 'run', '--root', root], {
    env: { PATH: `${root}:${process.env.PATH ?? ''}`, GH_TOKEN: 'synthetic-personal-not-authorized', HOME: '/forbidden-personal-profile' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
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

test(
  'authenticated doctor is owned by the controller, which never persists grants nor uses the personal identity in its environment',
  { timeout: remainingMs() },
  async t => {
    const options = await fixture(t, 'controller');
    await prepareController(options.root);
    const config = controllerConfiguration
      .replace('credentials/unused.pem', 'credentials/app.pem')
      .replace('repositories: []', 'repositories: [{repository: acme/project, base: main, installationId: 2, workflows: false}]')
      .replace('ticketSources: []', 'ticketSources: [{tracker: github, repository: acme/project, discover: true}]');
    await writeMigratedConfiguration(options.root, config);
    const cli = (...args: string[]) => runMain([...args, '--root', options.root, '--json']);
    const unavailable = await cli('doctor', '--authenticated');
    assert.equal(unavailable.code, 3);
    assert.match(unavailable.stderr, /CONTROLLER_UNAVAILABLE/);
    const controller = owner(options.root);
    t.after(async () => {
      controller.child.kill('SIGTERM');
      await controller.result;
    });
    await untilHolds('controller available', async () => (await cli('status')).code === 0, 20);
    const result = await cli('doctor', '--authenticated');
    assert.equal(result.code, 0, result.stdout + result.stderr);
    const report = JSON.parse(result.stdout);
    assert.equal(report.kind, 'access');
    assert.equal(report.scope, 'authenticated');
    assert.equal(report.results[0].tracker.status, 'ok');
    assert.equal(report.results[0].repository.status, 'ok');
    assert.doesNotMatch(result.stdout + result.stderr, /synthetic-installation-secret|synthetic-personal-not-authorized|PRIVATE KEY/);
    const status = JSON.parse((await cli('status')).stdout);
    assert.equal(status.historyLength, 0, 'diagnosis is not a durable command or workflow');
    controller.child.kill('SIGTERM');
    const stopped = await controller.result;
    assert.equal(stopped.code, 0, stopped.stderr);
    const database = await readFile(join(options.root, 'data/control.sqlite'));
    assert.equal(database.includes(Buffer.from('synthetic-installation-secret')), false);
    assert.equal(database.includes(Buffer.from('PRIVATE KEY')), false);
  },
);
