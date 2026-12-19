import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { readConfiguration } from '../../src/entrypoints/configuration.js';
import { liveFactoryDefinition, type FactoryDefinitionComposition } from '../../src/entrypoints/factory-definition.js';
import { doctor } from '../../src/entrypoints/doctor.js';
import { readFactoryDefinitionTip } from '../../src/entrypoints/controller/factory-definition-tip.js';
import { createGitHubAccess } from '../../src/platform/github/index.js';
import { lambdaEntry, migrated, writeCredentialFiles } from './configuration.fixture.js';
import { githubWorld, type World } from './github-world-fixture.js';
import { lambdaAccountFake } from '../sandbox/lambda-service-fake.js';
import type { InvestigationHostProbe } from '../../src/sandbox/index.js';

// The Factory definition read from its repository at the start: the controller's reading of the tip of the branch through the GitHub
// double (the App installed only in the definition repository, outside `repositories`), and the applied copy the installation keeps.
// Reading without the tip reader is what `doctor` and `upgrade` see: the copy alone.

const definitionRepository = { name: 'acme/factory-definition', id: 9, installation: 7 };
const [first, second, third] = ['1'.repeat(40), '2'.repeat(40), '3'.repeat(40)];
const installation = `schemaVersion: 5
githubApp: {appId: 1, privateKeyFile: credentials/app.pem}
sandboxes:
  - ${lambdaEntry}
definition: {repository: acme/factory-definition, branch: main, installationId: 7}
`;
const definition = (model: string) =>
  migrated(`schemaVersion: 4
models:
  builder: {provider: example, model: ${model}}
  standards: {provider: example, model: standards-model}
  spec: {provider: example, model: spec-model}
  triager: {provider: example, model: triager-model}
repositories:
  - {repository: owner/project, base: main, installationId: 456, workflows: false}
ticketSources: []
`).definition;
const invalidDefinition = 'schemaVersion: 2\nmodels: {}\n';
const refused = [
  { file: 'factory.yaml', code: 'CONFIGURATION_INVALID', path: 'modelProfiles' },
  { file: 'factory.yaml', code: 'CONFIGURATION_INVALID', path: 'models.builder' },
  { file: 'factory.yaml', code: 'CONFIGURATION_INVALID', path: 'models.standards' },
  { file: 'factory.yaml', code: 'CONFIGURATION_INVALID', path: 'models.spec' },
  { file: 'factory.yaml', code: 'CONFIGURATION_INVALID', path: 'models.triager' },
  { file: 'factory.yaml', code: 'CONFIGURATION_INVALID', path: 'repositories' },
  { file: 'factory.yaml', code: 'CONFIGURATION_INVALID', path: 'ticketSources' },
];

async function installationOf(t: Parameters<typeof githubWorld>[0], world: Partial<World>) {
  const gh = await githubWorld(t, { issues: [], pulls: [], repositories: [definitionRepository], refs: { main: first }, ...world });
  await writeFile(join(gh.root, 'config.yaml'), installation, { mode: 0o600 });
  const offline = { lambdaService: lambdaAccountFake().service, hostTool: async () => true };
  return {
    gh,
    root: gh.root,
    /** The start: the tip of the branch, then the copy; with the composition this Controller has, over the definition's blocks. */
    start: (
      compose?: (definition: { models: { builder: { model: string } } }) => Promise<FactoryDefinitionComposition<unknown>>,
      triageHost: InvestigationHostProbe = async () => [],
    ) =>
      readConfiguration(gh.root, {
        ...offline,
        factoryDefinitionTip: (app, source) => readFactoryDefinitionTip(createGitHubAccess({ root: gh.root, gh: gh.gh, ...app }), source),
        ...(compose ? { composeFactoryDefinition: async (effective: { models: { builder: { model: string } } }) => compose(effective) } : {}),
        // A Host that can serve Triage: a double, so no prerequisite of this machine decides the test.
        triageHost,
      }),
    /** The branch tip, as the running controller reads it each polling cycle. */
    readTip: () =>
      readFactoryDefinitionTip(createGitHubAccess({ root: gh.root, gh: gh.gh, appId: 1, privateKeyFile: 'credentials/app.pem' }), {
        repository: 'acme/factory-definition',
        branch: 'main',
        installationId: 7,
      }),
    /** What doctor reads: the copy alone. */
    offline: () => readConfiguration(gh.root, offline),
    doctor: () => doctor(gh.root, offline),
  };
}
const builderOf = (result: Awaited<ReturnType<typeof readConfiguration>>) =>
  result.configuration.valid ? result.configuration.effective.models.builder.model : result.configuration.errors;

test('a valid tip is applied at the start, and the installation keeps it as a private copy with its commit', async t => {
  const { root, start, offline } = await installationOf(t, { definitionFiles: { [first]: definition('tip-model') } });
  const started = await start();
  assert.equal(builderOf(started), 'tip-model');
  assert.deepEqual(started.definition, { repository: 'acme/factory-definition', branch: 'main', installationId: 7, commit: first });
  assert.equal((await stat(join(root, 'factory.applied.json'))).mode & 0o777, 0o600);
  const read = await offline();
  assert.equal(builderOf(read), 'tip-model', 'without the branch, the copy');
  assert.deepEqual(read.definition, started.definition);
});

test('an invalid tip keeps the applied copy, and the start and doctor name the tip commit and its error codes', async t => {
  const { gh, start, offline, doctor } = await installationOf(t, { definitionFiles: { [first]: definition('applied-model'), [second]: invalidDefinition } });
  await start();
  await gh.update(world => {
    world.refs = { main: second };
  });
  const started = await start();
  assert.equal(builderOf(started), 'applied-model');
  assert.deepEqual(started.definition, {
    repository: 'acme/factory-definition',
    branch: 'main',
    installationId: 7,
    commit: first,
    tip: { commit: second, errors: refused },
  });
  assert.deepEqual((await offline()).definition, started.definition, 'doctor reads the refused tip the start recorded');
  const check = (await doctor()).checks.find(item => item.id === 'factory-definition');
  assert.equal(check?.status, 'unverified');
  assert.match(check?.message ?? '', new RegExp(`tip ${second} of acme/factory-definition@main .*CONFIGURATION_INVALID modelProfiles.*applied copy ${first}`));
});

// The copy a release before the definition's version 2 left: the file the installation keeps, as an earlier release wrote it.
const copyOf = (commit: string, text: string) => JSON.stringify({ repository: 'acme/factory-definition', branch: 'main', commit, text });
const version1Copy = 'schemaVersion: 1\nmodels:\n  builder: {provider: example, model: old-model}\nrepositories: []\nticketSources: []\n';

for (const [reason, text, code] of [
  ['its schema version', version1Copy, 'FACTORY_DEFINITION_SCHEMA_VERSION_NOT_2'],
  ['its content', invalidDefinition, 'CONFIGURATION_INVALID'],
] as const) {
  test(`an applied copy the release refuses by ${reason} is INVALID_CONFIGURATION, and doctor does not say the factory runs it`, async t => {
    const { root, doctor } = await installationOf(t, {});
    await writeFile(join(root, 'factory.applied.json'), copyOf(first, text), { mode: 0o600 });
    const report = await doctor();
    assert.equal(report.code, 'INVALID_CONFIGURATION');
    assert.ok(
      !report.configuration.valid && report.configuration.errors.some(error => 'file' in error && error.file === 'factory.applied.json' && error.code === code),
    );
    const check = report.checks.find(item => item.id === 'factory-definition');
    assert.notEqual(check?.status, 'ok');
    assert.doesNotMatch(check?.message ?? '', /runs the applied copy/);
    assert.match(check?.message ?? '', new RegExp(`applied copy ${first} of acme/factory-definition@main is refused by this release`));
    assert.match(check?.message ?? '', /the next start reads the tip of acme\/factory-definition@main/);
  });
}

test('an applied copy the release refuses is reported as refused even when the last start also refused a tip', async t => {
  const { root, doctor } = await installationOf(t, {});
  await writeFile(
    join(root, 'factory.applied.json'),
    JSON.stringify({ ...JSON.parse(copyOf(first, version1Copy)), tip: { commit: second, errors: refused } }),
    { mode: 0o600 },
  );
  const check = (await doctor()).checks.find(item => item.id === 'factory-definition');
  assert.notEqual(check?.status, 'ok');
  assert.doesNotMatch(check?.message ?? '', /the factory runs the applied copy/);
  assert.match(check?.message ?? '', /is refused by this release/);
});

test('a tip still in version 1 is refused with the migration to Model profiles, and the applied copy stays in force', async t => {
  const version1 = 'schemaVersion: 1\nmodels:\n  builder: {provider: example, model: old-model}\nrepositories: []\nticketSources: []\n';
  const { gh, root, start } = await installationOf(t, { definitionFiles: { [first]: definition('applied-model'), [second]: version1 } });
  await start();
  const inForce = async () => {
    const { commit, text } = JSON.parse(await readFile(join(root, 'factory.applied.json'), 'utf8')) as { commit: string; text: string };
    return { commit, text };
  };
  const copy = await inForce();
  await gh.update(world => {
    world.refs = { main: second };
  });
  const started = await start();
  assert.equal(builderOf(started), 'applied-model');
  const refusedTip = started.definition && 'tip' in started.definition ? started.definition.tip : undefined;
  const tip = refusedTip && 'errors' in refusedTip ? refusedTip : undefined;
  assert.deepEqual(
    tip?.errors.map(({ code, path }) => ({ code, path })),
    [{ code: 'FACTORY_DEFINITION_SCHEMA_VERSION_NOT_2', path: 'schemaVersion' }],
  );
  assert.match(String(tip?.errors[0]?.message), /modelProfiles.*schemaVersion: 2/);
  assert.doesNotMatch(JSON.stringify(tip), /old-model/);
  assert.deepEqual(await inForce(), copy, 'the definition in force and its commit are not replaced by the refused tip');
});

test('with GitHub out, the start runs the applied copy and says the branch was not read', async t => {
  const { gh, start } = await installationOf(t, { definitionFiles: { [first]: definition('applied-model') } });
  await start();
  await gh.update(world => {
    world.transportFailures = ['/git/matching-refs'];
  });
  const started = await start();
  assert.equal(builderOf(started), 'applied-model');
  assert.equal(started.definition?.commit, first);
  assert.deepEqual(started.definition?.tip, { unread: 'GITHUB_TRANSPORT_UNAVAILABLE' });
});

test('without an applied copy, an invalid or unreadable tip refuses the start with the reason, and nothing is copied', async t => {
  const { gh, root, start, offline } = await installationOf(t, { definitionFiles: { [first]: invalidDefinition } });
  const invalid = await start();
  assert.equal(invalid.configuration.valid, false);
  assert.ok(
    !invalid.configuration.valid && invalid.configuration.errors.some(error => 'commit' in error && error.commit === first),
    JSON.stringify(invalid.configuration),
  );
  await gh.update(world => {
    world.transportFailures = ['/git/matching-refs'];
  });
  const unread = await start();
  assert.ok(!unread.configuration.valid && unread.configuration.errors.some(error => error.code === 'FACTORY_DEFINITION_BRANCH_UNREAD'));
  const doctor = await offline();
  assert.ok(!doctor.configuration.valid && doctor.configuration.errors.some(error => error.code === 'FACTORY_DEFINITION_NOT_APPLIED'));
  await assert.rejects(readFile(join(root, 'factory.applied.json')), { code: 'ENOENT' });
});

test('the valid tip an application applied is the copy the next start runs, past a newer invalid tip or an unread branch', async t => {
  const { gh, start, readTip } = await installationOf(t, {
    definitionFiles: { [first]: definition('first-model'), [second]: definition('second-model'), [third]: invalidDefinition },
  });
  const started = (await start()).definition!;
  const watch = liveFactoryDefinition(gh.root, { report: { ...started, commit: started.commit! }, composed: undefined }, readTip);
  await gh.update(world => {
    world.refs = { main: second };
  });
  assert.equal((await watch.apply())?.commit, second, 'the valid tip becomes the definition in force and is written at once');
  await gh.update(world => {
    world.refs = { main: third };
  });
  assert.equal(await watch.apply(), null, 'the invalid tip is refused while the definition in force goes on');
  const invalid = await start();
  assert.equal(builderOf(invalid), 'second-model');
  assert.equal(invalid.definition?.commit, second);
  assert.equal(invalid.definition?.tip && 'commit' in invalid.definition.tip ? invalid.definition.tip.commit : undefined, third);
  await gh.update(world => {
    world.transportFailures = ['/git/matching-refs'];
  });
  const unread = await start();
  assert.equal(builderOf(unread), 'second-model');
  assert.equal(unread.definition?.commit, second);
});

/** A composition that refuses the model `uncomposable-model` for the Builder, as the release's Harness rule does, and composes the rest. */
const refusal = { code: 'WORKER_PROFILE_UNSUPPORTED', path: 'models.builder', message: 'On the Pi, this release supports another model' };
const composition = async (definition: { models: { builder: { model: string } } }): Promise<FactoryDefinitionComposition<undefined>> =>
  definition.models.builder.model === 'uncomposable-model' ? { status: 'refused', errors: [refusal] } : { status: 'composed', composed: undefined };

test('a tip the schema and the credentials pass but the composition refuses is refused with its commit and errors, and the applied copy runs', async t => {
  const { gh, start, readTip } = await installationOf(t, {
    definitionFiles: { [first]: definition('applied-model'), [second]: definition('uncomposable-model') },
  });
  const applied = await start();
  const copy = JSON.parse(await readFile(join(gh.root, 'factory.applied.json'), 'utf8')) as { commit: string; text: string };
  assert.deepEqual([applied.definition?.commit, copy.commit], [first, first]);
  await gh.update(world => {
    world.refs = { main: second };
  });

  // The start with the composition of this Controller: the tip is refused as an invalid one, and the copy still runs.
  const started = await start(composition);
  assert.equal(builderOf(started), 'applied-model');
  assert.deepEqual(started.definition, {
    repository: 'acme/factory-definition',
    branch: 'main',
    installationId: 7,
    commit: first,
    tip: { commit: second, errors: [{ file: 'factory.yaml', ...refusal }] },
  });
  const kept = JSON.parse(await readFile(join(gh.root, 'factory.applied.json'), 'utf8')) as { commit: string; text: string };
  assert.equal(kept.text, copy.text, 'the applied copy keeps the last valid definition');
  assert.equal(kept.commit, copy.commit);

  // And while the controller runs: the same tip is refused at the end of the cycle, and no commit is applied (no pause, no restart).
  const appliedReport = applied.definition!;
  const watch = liveFactoryDefinition(gh.root, { report: { ...appliedReport, commit: appliedReport.commit! }, composed: undefined }, readTip, composition);
  assert.equal(await watch.apply(), null, 'a tip the composition refuses is not applied');
  assert.deepEqual(watch.report().tip, { commit: second, errors: [{ file: 'factory.yaml', ...refusal }] });
});

test('the composition of a definition an Execution fixed stays in memory while it runs, and is dropped with the last one', async t => {
  const { gh, start, readTip } = await installationOf(t, {
    definitionFiles: { [first]: definition('first-model'), [second]: definition('second-model') },
  });
  type Marked = { marker: string };
  const composed = async (definition: { models: { builder: { model: string } } }): Promise<FactoryDefinitionComposition<Marked>> => ({
    status: 'composed',
    composed: { marker: definition.models.builder.model },
  });
  const started = (await start(composed)).definition!;
  const watch = liveFactoryDefinition(gh.root, { report: { ...started, commit: started.commit! }, composed: { marker: 'first-model' } }, readTip, composed);
  // An Execution fixed the definition in force, and another one begins to hold it: the first keeps the composition alive.
  watch.hold(first);
  watch.hold(first);
  await gh.update(world => {
    world.refs = { main: second };
  });
  assert.deepEqual((await watch.apply())?.composed, { marker: 'second-model' }, 'the newer definition becomes the one in force');
  assert.deepEqual(watch.fixed(first), { marker: 'first-model' }, 'the definition the Execution fixed is still there while it runs');
  watch.release(first);
  assert.deepEqual(watch.fixed(first), { marker: 'first-model' }, 'one Execution of it still runs');
  watch.release(first);
  assert.equal(watch.fixed(first), undefined, 'the last Execution that fixed it ended: the old composition is dropped');
  assert.deepEqual(watch.fixed(second), { marker: 'second-model' }, 'the definition in force is the one applied');
});

test('an applied copy the composition refuses is an invalid copy, refused as the start refuses any invalid one', async t => {
  const { gh, start } = await installationOf(t, { definitionFiles: { [first]: definition('uncomposable-model') } });
  // The copy of a definition this Release composed when it was written.
  await start();
  assert.ok((await readFile(join(gh.root, 'factory.applied.json'), 'utf8')).includes('uncomposable-model'));
  await gh.update(world => {
    world.transportFailures = ['/git/matching-refs'];
  });
  const refused = await start(composition);
  assert.equal(refused.configuration.valid, false);
  assert.deepEqual(refused.configuration.valid ? [] : refused.configuration.errors, [{ file: 'factory.applied.json', ...refusal }]);
});

test('the Triage a definition asks of the Host is decided once, and this reading reuses it', async t => {
  let probes = 0;
  const counting = async () => {
    probes += 1;
    return [];
  };
  const triaged = definition('applied-model').replace(
    'ticketSources: []',
    'ticketSources:\n  - {tracker: github, repository: owner/project, discover: true, triage: {}}',
  );
  const { start } = await installationOf(t, { definitionFiles: { [first]: triaged } });
  const started = await start(composition, counting);
  assert.equal(started.configuration.valid, true, JSON.stringify(started.configuration));
  assert.deepEqual(started.configuration.valid && started.configuration.effective.triage, { status: 'on' });
  assert.equal(probes, 1, 'the Host is probed once for the definition in force');
});

test('a tip at a new commit with the factory.yaml text in force is not a new definition in the polling cycle', async t => {
  const { gh, root, start, readTip } = await installationOf(t, {
    definitionFiles: { [first]: definition('same-model'), [second]: definition('same-model') },
  });
  const started = (await start()).definition!;
  const copy = await readFile(join(root, 'factory.applied.json'), 'utf8');
  const composed: string[] = [];
  const compose = async (definition: { models: { builder: { model: string } } }): Promise<FactoryDefinitionComposition<unknown>> => {
    composed.push(definition.models.builder.model);
    return { status: 'composed', composed: undefined };
  };
  const watch = liveFactoryDefinition(root, { report: { ...started, commit: started.commit! }, composed: undefined }, readTip, compose);
  await gh.update(world => {
    world.refs = { main: second };
  });
  assert.equal(await watch.apply(), null, 'a tip with the text in force applies nothing');
  assert.deepEqual(composed, [], 'the composer is not asked to compose the text in force again');
  assert.equal(await readFile(join(root, 'factory.applied.json'), 'utf8'), copy, 'the applied copy is unchanged');
  assert.equal(watch.commit(), first);
  assert.equal(watch.report().commit, first);
  assert.equal(watch.report().tip, undefined);
});

test('a tip that returns to the factory.yaml text in force clears the refused tip without composing again', async t => {
  const { gh, root, start, readTip } = await installationOf(t, {
    definitionFiles: { [first]: definition('in-force-model'), [second]: definition('uncomposable-model'), [third]: definition('in-force-model') },
  });
  const started = (await start()).definition!;
  const composed: string[] = [];
  const compose = async (definition: { models: { builder: { model: string } } }): Promise<FactoryDefinitionComposition<unknown>> => {
    composed.push(definition.models.builder.model);
    return definition.models.builder.model === 'uncomposable-model' ? { status: 'refused', errors: [refusal] } : { status: 'composed', composed: undefined };
  };
  const watch = liveFactoryDefinition(root, { report: { ...started, commit: started.commit! }, composed: undefined }, readTip, compose);
  await gh.update(world => {
    world.refs = { main: second };
  });
  assert.equal(await watch.apply(), null, 'a tip the composition refuses is not applied');
  assert.deepEqual(composed, ['uncomposable-model']);
  assert.deepEqual(watch.report().tip, { commit: second, errors: [{ file: 'factory.yaml', ...refusal }] });
  const refusedCopy = JSON.parse(await readFile(join(root, 'factory.applied.json'), 'utf8')) as { commit: string; tip?: { commit: string } };
  assert.deepEqual([refusedCopy.commit, refusedCopy.tip?.commit], [first, second], 'the refusal is recorded beside the copy');
  assert.equal(await watch.apply(), null, 'a tip already refused at the same commit is not composed again');
  assert.deepEqual(composed, ['uncomposable-model']);

  await gh.update(world => {
    world.refs = { main: third };
  });
  assert.equal(await watch.apply(), null, 'a tip with the text in force applies nothing');
  assert.deepEqual(composed, ['uncomposable-model'], 'the text in force is not composed again');
  assert.equal(watch.commit(), first);
  assert.equal(watch.report().commit, first);
  assert.equal(watch.report().tip, undefined, 'the refusal leaves the report');
  const cleared = JSON.parse(await readFile(join(root, 'factory.applied.json'), 'utf8')) as { commit: string; text: string; tip?: unknown };
  assert.deepEqual(
    [cleared.commit, cleared.text, 'tip' in cleared],
    [first, definition('in-force-model'), false],
    'the copy keeps its commit and text without the tip',
  );
});

test('a tip whose factory.yaml text differs from the copy is still composed and applied at the end of the cycle', async t => {
  const { gh, root, start, readTip } = await installationOf(t, {
    definitionFiles: { [first]: definition('first-model'), [second]: `# a comment is a new text\n${definition('first-model')}` },
  });
  const started = (await start()).definition!;
  const composed: string[] = [];
  const compose = async (definition: { models: { builder: { model: string } } }): Promise<FactoryDefinitionComposition<unknown>> => {
    composed.push(definition.models.builder.model);
    return { status: 'composed', composed: undefined };
  };
  const watch = liveFactoryDefinition(root, { report: { ...started, commit: started.commit! }, composed: undefined }, readTip, compose);
  await gh.update(world => {
    world.refs = { main: second };
  });
  assert.deepEqual(await watch.apply(), { commit: second, composed: undefined }, 'the new text becomes the definition in force');
  assert.deepEqual(composed, ['first-model'], 'the new text is composed');
  assert.equal(watch.commit(), second);
  assert.equal(watch.report().commit, second);
  const copy = JSON.parse(await readFile(join(root, 'factory.applied.json'), 'utf8')) as { commit: string };
  assert.equal(copy.commit, second, 'the applied copy is rewritten with the new commit');
});

test('at the start, a tip with the factory.yaml text of the applied copy keeps the copy commit and is composed', async t => {
  const fifth = '5'.repeat(40);
  const { gh, root, start } = await installationOf(t, {
    definitionFiles: { [first]: definition('same-model'), [fifth]: definition('same-model') },
  });
  const applied = await start();
  assert.equal(applied.definition?.commit, first);
  const copy = await readFile(join(root, 'factory.applied.json'), 'utf8');
  await gh.update(world => {
    world.refs = { main: fifth };
  });
  const composed: string[] = [];
  const started = await start(async definition => {
    composed.push(definition.models.builder.model);
    return { status: 'composed', composed: undefined };
  });
  assert.equal(builderOf(started), 'same-model');
  assert.deepEqual(started.definition, { repository: 'acme/factory-definition', branch: 'main', installationId: 7, commit: first });
  assert.deepEqual(composed, ['same-model'], 'the start composes the definition in force');
  assert.equal(await readFile(join(root, 'factory.applied.json'), 'utf8'), copy, 'the applied copy keeps the first commit and is not rewritten');
});

test('at the start, a tip that returns to the factory.yaml text of the applied copy drops the recorded refused tip', async t => {
  const { gh, root, start, offline } = await installationOf(t, {
    definitionFiles: { [first]: definition('in-force-model'), [second]: invalidDefinition, [third]: definition('in-force-model') },
  });
  await start();
  await gh.update(world => {
    world.refs = { main: second };
  });
  const refused = await start();
  assert.equal(refused.definition?.commit, first);
  assert.equal(refused.definition?.tip && 'commit' in refused.definition.tip ? refused.definition.tip.commit : undefined, second);
  await gh.update(world => {
    world.refs = { main: third };
  });
  const back = await start();
  assert.equal(builderOf(back), 'in-force-model');
  assert.deepEqual(back.definition, { repository: 'acme/factory-definition', branch: 'main', installationId: 7, commit: first });
  const copy = JSON.parse(await readFile(join(root, 'factory.applied.json'), 'utf8')) as { commit: string; text: string; tip?: unknown };
  assert.deepEqual(
    [copy.commit, copy.text, 'tip' in copy],
    [first, definition('in-force-model'), false],
    'the applied copy keeps the first commit and its text, without the recorded tip',
  );
  assert.deepEqual((await offline()).definition, back.definition, 'doctor reads the copy without the refusal');
});

test('a tip with the factory.yaml text in force does not re-check the credential files the definition cites', async t => {
  const withCredential = (model: string) =>
    definition(model).replace(`    model: ${model}\n`, `    model: ${model}\n    credentialFile: credentials/builder-key\n`);
  const { gh, root, start, readTip } = await installationOf(t, {
    definitionFiles: { [first]: withCredential('same-model'), [second]: withCredential('same-model'), [third]: withCredential('other-model') },
  });
  await writeCredentialFiles(root, 'builder-key');
  const started = (await start()).definition!;
  assert.equal(started.commit, first);
  await rm(join(root, 'credentials/builder-key'));
  const composed: string[] = [];
  const compose = async (candidate: { models: { builder: { model: string } } }): Promise<FactoryDefinitionComposition<unknown>> => {
    composed.push(candidate.models.builder.model);
    return { status: 'composed', composed: undefined };
  };
  const watch = liveFactoryDefinition(root, { report: { ...started, commit: started.commit! }, composed: undefined }, readTip, compose);
  await gh.update(world => {
    world.refs = { main: second };
  });
  assert.equal(await watch.apply(), null, 'the text in force is not validated again, so the missing credential is not reported');
  assert.equal(watch.report().tip, undefined);
  assert.deepEqual(composed, []);
  await gh.update(world => {
    world.refs = { main: third };
  });
  assert.equal(await watch.apply(), null, 'a new text is validated, and its missing credential refuses the tip');
  const refused = watch.report().tip;
  assert.equal(refused && 'commit' in refused ? refused.commit : undefined, third);
  assert.deepEqual(composed, [], 'the schema and the cited credentials refuse the tip before the composition');
});
