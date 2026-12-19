import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { childEnvironment, runE2E } from '../../scripts/test-runner/steps.ts';

// The E2E executor fails, instead of passing, whenever a run proves nothing or proves a failure: each case runs the pinned Cucumber over a
// feature and step definitions of its own, as the E2E tests check runs features/.

const cucumber = import.meta.resolve('@cucumber/cucumber');
const feature = (scenario: string) => `# language: pt\nFuncionalidade: Executor\n${scenario}`;
const scenario = (steps: string) => `\n  Cenário: Um cenário\n${steps}`;
const definitions = `import { Given, Then } from '${cucumber}';
Given('um estado', () => {});
Then('o resultado é {int}', value => { if (value !== 2) throw new Error('o resultado é 2, não ' + value); });
Then('um passo por escrever', () => 'pending');
`;

async function run(t: { after(fn: () => Promise<void>): void }, input: { feature: string; support?: string }) {
  const directory = await mkdtemp(join(tmpdir(), 'sf-scenarios-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(join(directory, 'executor.feature'), input.feature);
  await writeFile(join(directory, 'steps.mjs'), definitions + (input.support ?? ''));
  return runE2E(process.cwd(), childEnvironment(process.env), new AbortController().signal, {
    features: [join(directory, 'executor.feature')],
    imports: [join(directory, 'steps.mjs')],
  });
}

test('a scenario whose steps all pass is green, and the report gives its time and the setup of the suite', async t => {
  const result = await run(t, { feature: feature(scenario('    Dado um estado\n    Então o resultado é 2\n')) });
  assert.deepEqual([result.ok, result.findings], [true, []]);
  assert.match(result.section![0]!, /^e2e: 1 scenarios; suite setup and loading \d+\.\d\d s$/);
  assert.match(result.section![1]!, /^ {2}feature \d+\.\d\d s .*executor\.feature \(1 scenarios\)$/);
  assert.match(result.section![2]!, /^ {2}scenario \d+\.\d\d s .*executor\.feature:4 Um cenário$/);
});

test('several features run in one execution: the report gives the time of each feature (none for one that runs no scenario), of the setup and of each scenario, and a failing scenario fails the check at its feature and line', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'sf-scenarios-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(join(directory, 'entrega.feature'), feature(scenario('    Dado um estado\n    Então o resultado é 2\n')));
  await writeFile(
    join(directory, 'painel.feature'),
    feature(scenario('    Dado um estado\n    Então o resultado é 2\n') + scenario('    Então o resultado é 3\n')),
  );
  // Its only scenario is left out by the tags: the feature runs none.
  await writeFile(join(directory, 'release.feature'), feature(`\n  @release${scenario('    Dado um estado\n')}`));
  await writeFile(join(directory, 'steps.mjs'), definitions);
  const result = await runE2E(process.cwd(), childEnvironment(process.env), new AbortController().signal, {
    features: [join(directory, 'entrega.feature'), join(directory, 'painel.feature'), join(directory, 'release.feature')],
    imports: [join(directory, 'steps.mjs')],
    tags: 'not @release',
  });
  assert.equal(result.ok, false);
  assert.deepEqual(
    result.findings!.map(item => [item.rule, item.location.replace(/^.*\//, '')]),
    [['e2e:failed', 'painel.feature:9 o resultado é 3 — Error: o resultado é 2, não 3']],
  );
  const times = Object.fromEntries(Object.entries(result.features!).map(([file, ms]) => [file.replace(/^.*\//, ''), ms]));
  assert.deepEqual(Object.keys(times).sort(), ['entrega.feature', 'painel.feature', 'release.feature']);
  assert.ok(times['entrega.feature']! > 0 && times['painel.feature']! > 0);
  assert.equal(times['release.feature'], 0, 'a feature that runs no scenario has a time: nothing');
  const section = result.section!.map(line => line.replace(/ \S*\//, ' '));
  assert.match(section[0]!, /^e2e: 3 scenarios; suite setup and loading \d+\.\d\d s$/);
  assert.deepEqual(
    section.slice(1).map(line => line.replace(/\d+\.\d\d s/, 'T s')),
    [
      '  feature T s entrega.feature (1 scenarios)',
      '  scenario T s entrega.feature:4 Um cenário',
      '  feature T s painel.feature (2 scenarios)',
      '  scenario T s painel.feature:4 Um cenário',
      '  scenario T s painel.feature:8 Um cenário',
    ],
  );
});

test('a wrong assertion fails at the line of its step', async t => {
  const result = await run(t, { feature: feature(scenario('    Dado um estado\n    Então o resultado é 3\n')) });
  assert.equal(result.ok, false);
  assert.deepEqual(
    result.findings!.map(item => [item.rule, item.location.replace(/^.*\//, '')]),
    [['e2e:failed', 'executor.feature:6 o resultado é 3 — Error: o resultado é 2, não 3']],
  );
});

test('a run that finds no scenario fails', async t => {
  const result = await run(t, { feature: feature('') });
  assert.equal(result.ok, false);
  assert.deepEqual(
    result.findings!.map(item => item.rule),
    ['e2e:no-scenarios'],
  );
});

test('an undefined step fails at its line', async t => {
  const result = await run(t, { feature: feature(scenario('    Dado um estado\n    Então algo que nenhum passo define\n')) });
  assert.equal(result.ok, false);
  assert.deepEqual(
    result.findings!.map(item => [item.rule, item.location.replace(/^.*\//, '')]),
    [['e2e:undefined', 'executor.feature:6 algo que nenhum passo define']],
  );
});

test('a pending step fails at its line', async t => {
  const result = await run(t, { feature: feature(scenario('    Dado um estado\n    Então um passo por escrever\n')) });
  assert.equal(result.ok, false);
  assert.deepEqual(
    result.findings!.map(item => [item.rule, item.location.replace(/^.*\//, '')]),
    [['e2e:pending', 'executor.feature:6 um passo por escrever']],
  );
});

test('a world whose composition does not come up fails the scenario at its line', async t => {
  const support = `import { Before } from '${cucumber}';\nBefore(() => { throw new Error('not composed: CONFIGURATION_INVALID'); });\n`;
  const result = await run(t, { feature: feature(scenario('    Dado um estado\n    Então o resultado é 2\n')), support });
  assert.equal(result.ok, false);
  assert.deepEqual(
    result.findings!.map(item => [item.rule, item.location.replace(/^.*\//, '')]),
    [['e2e:failed', 'executor.feature:4 hook — Error: not composed: CONFIGURATION_INVALID']],
  );
});

test('a call to an agent that the factory interrupted does not fail the scenario at its end, and a call nobody answered still does', async t => {
  // The world and the end of the scenario are the E2E steps' own; the factory's call reaches the narrated agents the way a launch does.
  const support = `import { When } from '${cucumber}';
import '${new URL('../e2e/steps.js', import.meta.url).href}';
const calls = new WeakMap();
Given('uma chamada da fábrica ao Builder', async function () {
  const stop = new AbortController();
  calls.set(this, stop);
  const context = { workId: 'w', executionId: 'e', invocationId: 'i', role: 'builder', phaseId: 'builder-initial' };
  await (await this.factory()).agents.launcher({ context, prompt: '' }, 'endpoint', stop.signal);
});
When('a fábrica interrompe a chamada', function () {
  calls.get(this).abort();
});
`;
  const interrupted = scenario('    Dado uma chamada da fábrica ao Builder\n    Quando a fábrica interrompe a chamada\n');
  const unanswered = scenario('    Dado uma chamada da fábrica ao Builder\n');
  const result = await run(t, { feature: feature(interrupted + unanswered), support });
  assert.equal(result.ok, false);
  assert.deepEqual(
    result.findings!.map(item => [item.rule, item.location.replace(/^.*\//, '')]),
    [['e2e:failed', 'executor.feature:8 hook — AssertionError [ERR_ASSERTION]: o cenário terminou com chamadas sem resposta: o Builder']],
  );
});

test('step definitions that do not load fail the run', async t => {
  const result = await run(t, { feature: feature(scenario('    Dado um estado\n')), support: 'throw new Error("the steps do not load");\n' });
  assert.equal(result.ok, false);
  assert.deepEqual(
    result.findings!.map(item => item.rule),
    ['e2e:not-run'],
  );
  assert.match(result.findings![0]!.location, /the steps do not load/);
});

test('a release that does not come up fails every @release scenario at its Contexto and the run, without building anything', async t => {
  // The run's shared release build (test/entrypoints/release-fixture.ts, release r32-test) already holds a failed outcome: the steps read
  // it instead of building.
  const id = 'r32-test';
  const shared = await mkdtemp(join(tmpdir(), 'sf-release-run-'));
  t.after(() => rm(shared, { recursive: true, force: true }));
  await mkdir(join(shared, `release-${id}`));
  await writeFile(join(shared, `release-${id}.json`), JSON.stringify({ ok: false, error: 'Error: the release build failed' }));
  const result = await runE2E(process.cwd(), { ...childEnvironment(process.env), FACTORY_TEST_RUN_DIRECTORY: shared }, new AbortController().signal, {
    features: ['features/instalacao-e-diagnostico.feature'],
    imports: ['dist/test/e2e/release-steps.js'],
    tags: '@release',
    check: 'e2e-release',
  });
  assert.equal(result.ok, false);
  assert.equal(result.check, 'e2e-release');
  assert.equal(result.name, 'cucumber (7 scenarios)');
  assert.deepEqual(
    result.findings!.map(item => [item.rule, item.location.split(' — ')[0]]),
    Array(7).fill([
      'e2e:failed',
      'features/instalacao-e-diagnostico.feature:8 uma release da Factory sem assets de guest, extraída numa raiz de instalação nova',
    ]),
  );
  assert.match(result.findings![0]!.location, /shared release build failed: Error: the release build failed/);
});
