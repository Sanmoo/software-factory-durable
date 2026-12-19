import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawn } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { remainingMs, untilHolds } from '../runner/budget.js';
import { prepareController } from './controller-configuration.js';
import { migrated } from './configuration.fixture.js';
import { githubWorldServer } from './github-world-fixture.js';
import { runMain } from './cli-main.fixture.js';

// Composition: `factory run` of an installation whose Factory definition lives in a repository, the GitHub of the local world fixture
// (the App installed on the definition repository only). What the start reads and copies: configuration-definition.test.ts.

const commit = '1'.repeat(40);
const installation = `schemaVersion: 5
githubApp: {appId: 1, privateKeyFile: credentials/app.pem}
sandboxes:
  - {adapter: lambda, concurrency: 1, schemaVersion: 1, awsProfile: factory-test-no-such-profile, installation: acme}
definition: {repository: acme/factory-definition, branch: main, installationId: 7}
`;
const definition = migrated(`schemaVersion: 4
models:
  builder: {provider: synthetic, model: unused}
  standards: {provider: synthetic, model: unused}
  spec: {provider: synthetic, model: unused}
  triager: {provider: synthetic, model: unused}
repositories: []
ticketSources: []
`).definition;

function run(root: string) {
  const child = spawn(process.execPath, [resolve('dist/src/entrypoints/cli.js'), 'run', '--root', root], {
    env: { PATH: `${root}:${process.env.PATH ?? ''}`, HOME: '/forbidden-personal-profile' },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', data => void (stderr += String(data)));
  const exited = new Promise<number | null>(done => child.once('close', done));
  return {
    stderr: () => stderr,
    exited,
    async stop() {
      child.kill('SIGTERM');
      await exited;
    },
  };
}
type Status = { controller_run_id: string; paused: boolean; definition?: { commit: string | null; tip?: { commit?: string } } };
const status = async (root: string) => {
  const result = await runMain(['status', '--root', root, '--json']);
  return result.code === 0 ? (JSON.parse(result.stdout) as Status) : undefined;
};

test(
  'factory run applies the tip of the definition branch and status names its commit; with GitHub out it says so and runs the copy',
  { timeout: remainingMs() },
  async t => {
    const world = await githubWorldServer(t, {
      issues: [],
      pulls: [],
      repositories: [{ name: 'acme/factory-definition', id: 9, installation: 7 }],
      refs: { main: commit },
      definitionFiles: { [commit]: definition },
    });
    const root = world.root;
    await prepareController(root);
    await writeFile(join(root, 'config.yaml'), installation, { mode: 0o600 });
    const applied = { repository: 'acme/factory-definition', branch: 'main', installationId: 7, commit };

    const first = run(root);
    t.after(first.stop);
    await untilHolds('controller available', async () => (await status(root)) !== undefined, 50);
    assert.deepEqual((await status(root))?.definition, applied);
    await first.stop();

    await world.update(state => {
      state.transportFailures = ['/git/matching-refs'];
    });
    const second = run(root);
    t.after(second.stop);
    await untilHolds('controller available', async () => (await status(root)) !== undefined, 50);
    assert.deepEqual((await status(root))?.definition, { ...applied, tip: { unread: 'GITHUB_TRANSPORT_UNAVAILABLE' } });
    assert.match(second.stderr(), /"code":"FACTORY_DEFINITION_BRANCH_UNREAD".*the controller starts from the applied copy 1{40}/);
  },
);

test('without an applied copy and with GitHub out, factory run refuses the start and says why', { timeout: remainingMs() }, async t => {
  const world = await githubWorldServer(t, {
    issues: [],
    pulls: [],
    repositories: [{ name: 'acme/factory-definition', id: 9, installation: 7 }],
    transportFailures: ['/git/matching-refs'],
  });
  await prepareController(world.root);
  await writeFile(join(world.root, 'config.yaml'), installation, { mode: 0o600 });
  const refused = run(world.root);
  assert.equal(await refused.exited, 2);
  assert.match(refused.stderr(), /CONFIGURATION_INVALID.*FACTORY_DEFINITION_BRANCH_UNREAD/);
});

test(
  'a valid new tip of the definition branch becomes the definition in force in the same owner, with no pause and no restart; an invalid one changes nothing',
  { timeout: remainingMs() },
  async t => {
    const [invalid, next] = ['2'.repeat(40), '3'.repeat(40)];
    const nextDefinition = `# the definition of the new tip\n${definition}`;
    const world = await githubWorldServer(t, {
      issues: [],
      pulls: [],
      repositories: [{ name: 'acme/factory-definition', id: 9, installation: 7 }],
      refs: { main: commit },
      definitionFiles: { [commit]: definition, [invalid]: 'schemaVersion: 1\nmodels: {}\n', [next]: nextDefinition },
    });
    const root = world.root;
    await prepareController(root);
    await writeFile(join(root, 'config.yaml'), `${installation}pollingSeconds: 1\n`, { mode: 0o600 });
    const factory = run(root);
    t.after(factory.stop);
    await untilHolds(
      () => `controller available: ${factory.stderr()}`,
      async () => (await status(root))?.definition?.commit === commit,
      50,
    );
    const first = (await status(root))!.controller_run_id;
    let last: Status | undefined;

    await world.update(state => {
      state.refs = { main: invalid };
    });
    await untilHolds(
      () => `invalid tip refused: ${JSON.stringify(last)} ${factory.stderr()}`,
      async () => (last = await status(root))?.definition?.tip?.commit === invalid,
      50,
    );
    const refused = (await status(root))!;
    assert.equal(refused.controller_run_id, first, 'an invalid tip restarts nothing');
    assert.equal(refused.paused, false, 'an invalid tip pauses nothing');

    await world.update(state => {
      state.refs = { main: next };
    });
    await untilHolds('new tip applied', async () => (await status(root))?.definition?.commit === next, 50);
    const applied = (await status(root))!;
    assert.equal(applied.controller_run_id, first, 'the same owner applies the tip: the controller is never restarted');
    assert.equal(applied.paused, false, 'an application never pauses the installation');
    assert.doesNotMatch(factory.stderr(), /FACTORY_DEFINITION_APPLYING|stopped cleanly to apply/, 'the owner never stops to apply a definition');
  },
);
