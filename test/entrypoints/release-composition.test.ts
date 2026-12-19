import { createHash } from 'node:crypto';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  composeFactoryDefinition,
  composeProductionExecution,
  composeProductionRetro,
  composeProductionTriage,
} from '../../src/entrypoints/controller/composition.js';
import { productionSkillPack } from '../../src/workers/index.js';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { productionProfile } from '../../src/entrypoints/release.js';
import { createGitHubAccess } from '../../src/platform/github/index.js';

// R/S boundary of the production composition (ticket 32): only object composition is exercised; nothing is prepared, booted, launched,
// fetched or issued (no GitHub, VM, model or credential). The ports themselves are the public implementations tested by tickets 03-20.
const model = { provider: 'openai', model: 'gpt-6-luna' };
const repository = {
  repository: 'owner/repo',
  base: 'main',
  installationId: 456,
  workflows: false,
  label: 'ready-for-agent',
  correctionLimit: 3,
  recoveryLimit: 3,
};
const lambda = { adapter: 'lambda', concurrency: 3, configuration: { adapter: 'lambda', schemaVersion: 1, awsProfile: 'factory', installation: 'acme' } };
const effective = {
  models: { builder: model, standards: model, spec: model },
  githubApp: { appId: 123, privateKeyFile: 'credentials/github-app.pem' },
  repositories: [repository],
  sandboxes: [lambda],
};
const github = createGitHubAccess({ root: '/installation', appId: 123, privateKeyFile: 'credentials/github-app.pem' });

test('the production skill pack is the one pack built from the source, with an id by content and the continuation protocol', async () => {
  const [folder, ...others] = await readdir('assets/skill-pack');
  assert.deepEqual(others, [], 'the checkout builds one pack');
  const manifest = JSON.parse(await readFile(`assets/skill-pack/${folder}/manifest.json`, 'utf8')) as { id: string; capabilities?: { continuation?: boolean } };
  assert.match(manifest.id, /^factory-skills-[0-9a-f]{12}$/);
  assert.deepEqual([productionSkillPack().id, manifest.id], [folder, folder]);
  assert.equal(manifest.capabilities?.continuation, true, 'the Builder of the production pack continues a preserved session');
});

test('production composition: the release profile for all three roles, the derived continuation pack with reviews and session observation, and configured capacity/sandbox', async () => {
  const pack = productionSkillPack().id;
  const composed = await composeProductionExecution({ root: '/installation', effective, github });
  assert.equal(composed.status, 'composed');
  if (composed.status !== 'composed') return;
  const { ports: composedPorts, summary } = composed;
  const [adapter] = composedPorts.sandboxes;
  assert.ok(adapter);
  assert.deepEqual([composedPorts.sandboxes.length, adapter.adapter, adapter.capacity], [1, 'lambda', 3]);
  assert.equal(adapter.configuration, null, 'the Lambda profile never reaches Control');
  const ports = { ...composedPorts, sandbox: adapter.sandbox };
  // Control receives the boot duration of the configured profile, never the adapter itself.
  assert.deepEqual(ports.sandbox.bootDuration, { maxSeconds: 28200, rotationMarginSeconds: 1800 });
  assert.deepEqual(ports.builder, {
    skillPack: pack,
    modelBudget: 'builder-v1',
    copyOutput: true,
    editSourceMaxBytes: 8192,
    imageSourceMaxBytes: 5 * 1024 * 1024,
  });
  // The Builder reads the Visual evidence it left with the Reviewer's image limit, and the Reviewer's policy does not move.
  assert.equal(ports.builder.imageSourceMaxBytes, productionProfile.reviewer.imageSourceMaxBytes);
  // Ticket 13: production repeats review rounds inside the Execution (treatments/gates/verification), bounded by the release profile.
  // Ticket 28: and recovers partial reviews (only the failed reviewer; lost notifications from Records; carried opinions after recovery).
  assert.deepEqual(ports.reviews, {
    reviewer: { modelBudget: 'reviewer-v1', imageSourceMaxBytes: 5 * 1024 * 1024 },
    rounds: { max: 4 },
    partialRecovery: true,
  });
  assert.deepEqual(productionProfile.reviewRounds, { max: 4 });
  assert.match(productionProfile.prompts.builder, /treat ONLY the findings the results list/);
  assert.match(
    productionProfile.prompts.builder,
    /failed or not run is shown to the human reviewer, puts the label `factory:gate-not-passed` on the pull request and blocks nothing/,
  );
  assert.match(
    productionProfile.prompts.builder,
    /You decide whether to adopt each finding: declaring a treatment for each one is recommended, goes to the pull request and does not block/,
  );
  assert.doesNotMatch(productionProfile.prompts.builder, /call the handoff tool once/, 'the multi-round pack hands off again');
  for (const name of ['prepare', 'start', 'stop', 'observeProposal', 'verifyPreservedSource'] as const)
    assert.equal(typeof ports.sandbox[name], 'function', name);
  assert.equal(typeof ports.workers.activate, 'function');
  assert.equal(typeof ports.workers.deliver, 'function');
  // Ticket 11: the planned next Builder may continue a preserved session only through the Workers observation port.
  assert.equal(typeof ports.workers.observe, 'function');
  // Ticket 26: boot reconciliation observes/stops own boots through the host path and discovers start receipts without notification.
  assert.equal(typeof ports.sandbox.observe, 'function');
  assert.equal(typeof ports.workers.observeStart, 'function');
  // Ticket 28: a reviewer's complete opinion record is located through the Workers opinion facet (never by rerunning it).
  assert.equal(typeof ports.workers.observeOpinion, 'function');
  assert.equal(typeof ports.credentials.issue, 'function');
  assert.deepEqual(summary.artifactSeeds, [`factory/skill-pack/${pack}`]);
  for (const role of ['builder', 'standards', 'spec'] as const) {
    assert.deepEqual(
      { ...summary.profiles[role], systemPromptSha256: undefined },
      {
        harness: 'pi',
        id: 'pi-1.8.0',
        auth: 'factory-oauth',
        providerId: 'openai',
        modelId: 'gpt-6-luna',
        api: 'openai-responses',
        thinkingLevel: 'max',
        systemPromptSha256: undefined,
      },
    );
    assert.match(summary.profiles[role].systemPromptSha256, /^[0-9a-f]{64}$/);
  }
  assert.notEqual(summary.profiles.builder.systemPromptSha256, summary.profiles.spec.systemPromptSha256);
  // Production composes NO worker clock deadline; the repository's timeout applies, 4 h when it declares none.
  assert.equal('deadlineMs' in ports.builder, false);
  assert.equal('deadlineSeconds' in ports.builder, false);
  assert.equal('timeoutSeconds' in ports.builder, false);
  assert.match(
    productionProfile.limits.deadline,
    /^not set by production composition; the per-repository timeoutSeconds applies, 14400 s when the repository declares none$/,
  );
  assert.doesNotMatch(JSON.stringify(productionProfile.limits), /deadlineMinutes|deadlineMs/);
});

test('#48: a role runs at its configured reasoning level; the roles without one keep the maximum', async () => {
  const models = { ...effective.models, standards: { ...effective.models.standards, thinkingLevel: 'high' as const } };
  const composed = await composeProductionExecution({ root: '/installation', effective: { ...effective, models }, github });
  assert.equal(composed.status, 'composed');
  if (composed.status !== 'composed') return;
  assert.deepEqual(
    (['builder', 'standards', 'spec'] as const).map(role => composed.summary.profiles[role].thinkingLevel),
    ['max', 'high', 'max'],
  );
});

test('a Model profile shared by the roles reaches each role with its name and runs as the direct model of today did', async () => {
  const shared = { ...model, thinkingLevel: 'high' as const, modelProfile: 'gpt' };
  const composed = await composeProductionExecution({
    root: '/installation',
    effective: { ...effective, models: { builder: shared, standards: shared, spec: shared } },
    github,
  });
  const direct = await composeProductionExecution({
    root: '/installation',
    effective: {
      ...effective,
      models: { builder: { ...model, thinkingLevel: 'high' }, standards: { ...model, thinkingLevel: 'high' }, spec: { ...model, thinkingLevel: 'high' } },
    },
    github,
  });
  assert.equal(composed.status, 'composed');
  assert.equal(direct.status, 'composed');
  if (composed.status !== 'composed' || direct.status !== 'composed') return;
  for (const role of ['builder', 'standards', 'spec'] as const) {
    const profile: { modelProfile?: string } = composed.summary.profiles[role];
    assert.equal(profile.modelProfile, 'gpt', role);
    const rest = Object.fromEntries(Object.entries(profile).filter(([key]) => key !== 'modelProfile'));
    assert.deepEqual(rest, direct.summary.profiles[role], `${role} runs as a direct model`);
    assert.equal(Object.keys(direct.summary.profiles[role]).includes('modelProfile'), false, 'a model no definition named carries no name');
  }
});

test('a Builder on the Claude Code Harness runs its configured model with the installation credential; the Reviewers stay on the Pi', async () => {
  const builder = {
    provider: 'anthropic',
    model: 'claude-any-id',
    harness: 'claude-code' as const,
    credentialFile: 'credentials/claude-code.json',
    thinkingLevel: 'high' as const,
  };
  const composed = await composeProductionExecution({
    root: '/installation',
    effective: { ...effective, models: { ...effective.models, builder } },
    github,
  });
  assert.equal(composed.status, 'composed');
  if (composed.status !== 'composed') return;
  assert.deepEqual(
    { ...composed.summary.profiles.builder, systemPromptSha256: undefined },
    {
      harness: 'claude-code',
      id: 'claude-code-2.1.335',
      providerId: 'anthropic',
      modelId: 'claude-any-id',
      thinkingLevel: 'high',
      credentialFile: '/installation/credentials/claude-code.json',
      systemPromptSha256: undefined,
    },
  );
  // The same Factory prompt as the Builder on the Pi.
  assert.equal(composed.summary.profiles.builder.systemPromptSha256, createHash('sha256').update(productionProfile.prompts.builder).digest('hex'));
  assert.equal(composed.summary.profiles.spec.harness, 'pi');
  // A quota wait of the Harness holds every Builder of this credential.
  assert.equal(composed.ports.builderCredential, 'credentials/claude-code.json');
  const pi = await composeProductionExecution({ root: '/installation', effective, github });
  assert.equal(pi.status === 'composed' && 'builderCredential' in pi.ports, false);
});

test("each Reviewer on the Claude Code Harness runs its own configured model and its own entry's credential, with the Factory's prompt", async () => {
  const claudeCode = (model: string) => ({
    provider: 'anthropic',
    model,
    harness: 'claude-code' as const,
    credentialFile: 'credentials/claude-code.json',
  });
  const composed = await composeProductionExecution({
    root: '/installation',
    effective: { ...effective, models: { ...effective.models, standards: claudeCode('claude-standards'), spec: claudeCode('claude-spec') } },
    github,
  });
  assert.equal(composed.status, 'composed');
  if (composed.status !== 'composed') return;
  for (const role of ['standards', 'spec'] as const)
    assert.deepEqual(composed.summary.profiles[role], {
      harness: 'claude-code',
      id: 'claude-code-2.1.335',
      providerId: 'anthropic',
      modelId: `claude-${role}`,
      thinkingLevel: 'max',
      credentialFile: '/installation/credentials/claude-code.json',
      systemPromptSha256: createHash('sha256').update(productionProfile.prompts[role]).digest('hex'),
    });
  assert.equal(composed.summary.profiles.builder.harness, 'pi', 'the Builder stays where it is configured');
  // A quota wait of the Harness holds every Reviewer of its credential; the Builder on the Pi names none.
  assert.deepEqual(composed.ports.reviewerCredentials, { standards: 'credentials/claude-code.json', spec: 'credentials/claude-code.json' });
  assert.equal('builderCredential' in composed.ports, false);
  const pi = await composeProductionExecution({ root: '/installation', effective, github });
  assert.equal(pi.status === 'composed' && 'reviewerCredentials' in pi.ports, false);
});

test("a Builder and a Reviewer on opencode-go run on the Pi with the installation's key file, beside a role on the OAuth login; their quota wait is that file's", async () => {
  const opencodeGo = {
    provider: 'opencode-go',
    model: 'deepseek-v4.1-flash',
    harness: 'pi' as const,
    credentialFile: 'credentials/opencode-go.json',
    thinkingLevel: 'high' as const,
  };
  const composed = await composeProductionExecution({
    root: '/installation',
    effective: { ...effective, models: { ...effective.models, builder: opencodeGo, spec: opencodeGo } },
    github,
  });
  assert.equal(composed.status, 'composed', JSON.stringify(composed));
  if (composed.status !== 'composed') return;
  for (const role of ['builder', 'spec'] as const)
    assert.deepEqual(composed.summary.profiles[role], {
      harness: 'pi',
      id: productionProfile.sdkProfileId,
      auth: 'api-key',
      providerId: 'opencode-go',
      modelId: 'deepseek-v4.1-flash',
      api: 'openai-completions',
      thinkingLevel: 'high',
      credentialFile: '/installation/credentials/opencode-go.json',
      systemPromptSha256: createHash('sha256').update(productionProfile.prompts[role]).digest('hex'),
    });
  assert.deepEqual([composed.summary.profiles.standards.providerId, composed.summary.profiles.standards.modelId], ['openai', 'gpt-6-luna']);
  assert.equal(composed.ports.builderCredential, 'credentials/opencode-go.json');
  assert.deepEqual(composed.ports.reviewerCredentials, { spec: 'credentials/opencode-go.json' });
  // The Triager keeps the model of the release: opencode-go is refused for it.
  const triage = await composeProductionTriage({
    root: '/installation',
    release: 'release-under-test',
    effective: {
      triage: { status: 'on' },
      triager: { capacity: 1, investigationMinutes: 15, attempts: 2, environment: { memoryGiB: 2, processes: 512, commandSeconds: 120 }, mcpProfiles: [] },
      mcpServers: [],
      mcpProfiles: [],
      models: { triager: opencodeGo },
      repositories: [repository],
    },
    github,
  });
  assert.deepEqual(triage, { status: 'refused', code: 'WORKER_PROFILE_UNSUPPORTED', roles: ['triager'] });
});

/** The model profile the production Triage composition hands to the agent of an attempt: the one its bootstrap file carries. */
async function triagerProfile(
  t: { after(fn: () => Promise<void>): void },
  triager: Parameters<typeof composeProductionTriage>[0]['effective']['models']['triager'],
) {
  const root = await mkdtemp(join(tmpdir(), 'fc-triage-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const composed = await composeProductionTriage({
    root,
    release: 'release-under-test',
    effective: {
      triage: { status: 'on' },
      triager: { capacity: 1, investigationMinutes: 15, attempts: 2, environment: { memoryGiB: 2, processes: 512, commandSeconds: 120 }, mcpProfiles: [] },
      mcpServers: [],
      mcpProfiles: [],
      models: { triager },
      repositories: [repository],
    },
    github,
  });
  assert.equal(composed.status, 'composed', JSON.stringify(composed));
  if (composed.status !== 'composed') throw new Error('unreachable');
  const activated = await composed.ports.triager.activate({
    attempt: 'composition-1',
    activation: {
      ticket: 'owner/repo#7',
      origin: 'GitHub issue owner/repo#7',
      candidateRepositories: '- owner/repo',
      openBlockers: 'None observed.',
      builderReach: 'The repository.',
      remainingInvestigationTime: '15 minutes',
    },
    host: { requestClone: async () => ({ status: 'refused', code: 'CLONE_NOT_A_CANDIDATE', message: '' }), conclude: async () => ({ status: 'recorded' }) },
  });
  await activated.close();
  return (JSON.parse(await readFile(activated.agent.argv.at(-1)!, 'utf8')) as { profile: Record<string, unknown> }).profile;
}

test("a Triager on the Claude Code Harness runs its configured model with its entry's credential and the Factory's prompt; without a Harness it stays on the Pi", async t => {
  const profile = await triagerProfile(t, {
    provider: 'anthropic',
    model: 'claude-triager',
    harness: 'claude-code',
    credentialFile: 'credentials/claude-code.json',
  });
  const root = String(profile.directory).split('/triage/')[0]!;
  assert.deepEqual(profile, {
    harness: 'claude-code',
    systemPrompt: productionProfile.prompts.triager,
    providerId: 'anthropic',
    modelId: 'claude-triager',
    thinkingLevel: 'max',
    credentialFile: join(root, 'credentials/claude-code.json'),
    directory: join(root, 'triage/a/composition-1/profile'),
  });
  const pi = await triagerProfile(t, { provider: productionProfile.model.providerId, model: productionProfile.model.modelId });
  assert.deepEqual([pi.harness, pi.modelId], ['pi', productionProfile.model.modelId]);
});

test('production composition refuses any role whose configured provider/model is not the release profile; no fallback, no partial ports', async () => {
  for (const role of ['builder', 'standards', 'spec'] as const) {
    const models = { ...effective.models, [role]: { provider: 'openai', model: 'other-model' } };
    const refused = await composeProductionExecution({ root: '/installation', effective: { ...effective, models }, github });
    assert.deepEqual(refused.status === 'refused' ? { status: refused.status, code: refused.code, roles: refused.roles } : refused, {
      status: 'refused',
      code: 'WORKER_PROFILE_UNSUPPORTED',
      roles: [role],
    });
    assert.equal('ports' in refused, false);
  }
});

/** A validated Factory definition as the Controller composes it: the installation's configuration under the definition's blocks. */
const factoryDefinition = {
  ...effective,
  pollingSeconds: 60,
  retentionDays: 30,
  dependencyRepositories: [],
  ticketSources: [{ tracker: 'github' as const, repository: repository.repository, discover: true }],
  mcpServers: [],
  mcpProfiles: [],
  triager: { capacity: 1, investigationMinutes: 15, attempts: 2, environment: { memoryGiB: 2, processes: 512, commandSeconds: 120 }, mcpProfiles: [] },
  models: { ...effective.models, triager: model },
};

test('the composition of a Factory definition is ONE function of it: the ports Control uses, or the refusal with its code, its reason and the block to fix', async () => {
  const composed = await composeFactoryDefinition({
    root: '/installation',
    effective: factoryDefinition,
    triage: { status: 'off' },
    github,
    release: 'release-under-test',
  });
  assert.equal(composed.status, 'composed', JSON.stringify(composed));
  if (composed.status !== 'composed') return;
  assert.deepEqual(
    composed.composed.execution?.sandboxes.map(item => [item.adapter, item.capacity]),
    [['lambda', 3]],
  );
  assert.equal(composed.composed.triage, undefined, 'Triage is composed only where a Ticket source asks for it');
  assert.deepEqual(
    composed.composed.access.repositories.map(item => item.repository),
    ['owner/repo'],
  );

  // A model no Harness accepts for a role refuses the whole composition: the code, the reason and the block to fix.
  const refused = await composeFactoryDefinition({
    root: '/installation',
    effective: { ...factoryDefinition, models: { ...factoryDefinition.models, spec: { provider: 'openai', model: 'other-model' } } },
    triage: { status: 'off' },
    github,
    release: 'release-under-test',
  });
  assert.equal(refused.status, 'refused', JSON.stringify(refused));
  if (refused.status !== 'refused') return;
  assert.deepEqual([refused.code, refused.roles], ['WORKER_PROFILE_UNSUPPORTED', ['spec']]);
  assert.match(refused.reason, /provider openai with model gpt-6-luna/);
  assert.deepEqual(
    refused.errors.map(error => [error.code, error.path]),
    [['WORKER_PROFILE_UNSUPPORTED', 'models.spec']],
  );

  // A definition with the retro block composes the Retrospector ports over the same definition, and refuses its unsupported model.
  const retro = {
    everyDays: 7,
    environment: { memoryGiB: 2, processes: 512, commandSeconds: 120 },
    repository: true,
    factory: true,
    investigatedWorks: 5,
    tickets: 3,
    investigationMinutes: 60,
    attempts: 2,
  };
  const withRetro = { ...factoryDefinition, retro, models: { ...factoryDefinition.models, retro: model } };
  const composedRetro = await composeFactoryDefinition({
    root: '/installation',
    effective: withRetro,
    triage: { status: 'off' },
    github,
    release: 'release-under-test',
  });
  assert.equal(composedRetro.status, 'composed', JSON.stringify(composedRetro));
  if (composedRetro.status !== 'composed') return;
  assert.deepEqual(composedRetro.composed.retroInvestigation?.limits, retro.environment);
  assert.deepEqual(composedRetro.composed.retroInvestigation?.repositories, [{ repository: 'owner/repo', base: 'main', installationId: 456 }]);
  const composedRetroClaude = await composeFactoryDefinition({
    root: '/installation',
    effective: {
      ...withRetro,
      models: {
        ...withRetro.models,
        retro: { provider: 'anthropic', model: 'claude-retro', harness: 'claude-code', credentialFile: 'credentials/claude-code.json' },
      },
    },
    triage: { status: 'off' },
    github,
    release: 'release-under-test',
  });
  assert.equal(composedRetroClaude.status, 'composed', JSON.stringify(composedRetroClaude));
  if (composedRetroClaude.status === 'composed') assert.deepEqual(composedRetroClaude.composed.retroInvestigation?.limits, retro.environment);
  const retroRefused = await composeFactoryDefinition({
    root: '/installation',
    effective: { ...withRetro, models: { ...withRetro.models, retro: { provider: 'openai', model: 'other-model' } } },
    triage: { status: 'off' },
    github,
    release: 'release-under-test',
  });
  assert.equal(retroRefused.status, 'refused', JSON.stringify(retroRefused));
  if (retroRefused.status !== 'refused') return;
  assert.deepEqual([retroRefused.code, retroRefused.roles], ['WORKER_PROFILE_UNSUPPORTED', ['retro']]);
  assert.deepEqual(
    retroRefused.errors.map(error => [error.code, error.path]),
    [['WORKER_PROFILE_UNSUPPORTED', 'models.retro']],
  );
});

test('a Triager on the Pi that is not the release profile refuses the Triage composition, and a role on Claude Code without its credential file is never put on the Pi', async () => {
  const refused = await composeProductionTriage({
    root: '/installation',
    release: 'release-under-test',
    effective: {
      triage: { status: 'on' },
      triager: { capacity: 1, investigationMinutes: 15, attempts: 2, environment: { memoryGiB: 2, processes: 512, commandSeconds: 120 }, mcpProfiles: [] },
      mcpServers: [],
      mcpProfiles: [],
      models: { triager: { provider: 'openai', model: 'other-model' } },
      repositories: [repository],
    },
    github,
  });
  assert.deepEqual(refused, { status: 'refused', code: 'WORKER_PROFILE_UNSUPPORTED', roles: ['triager'] });
  const builder = { provider: 'anthropic', model: 'claude-any-id', harness: 'claude-code' as const };
  await assert.rejects(
    composeProductionExecution({ root: '/installation', effective: { ...effective, models: { ...effective.models, builder } }, github }),
    /HARNESS_CREDENTIAL_FILE/,
  );
});

test('the Retro composition is off without the retro block, hands the Retrospector the release profile and the retro.environment limits, and refuses a model the role cannot run on', async t => {
  const off = await composeProductionRetro({
    root: '/installation',
    release: 'release-under-test',
    effective: { models: { builder: model }, repositories: [repository] },
    github,
  });
  assert.deepEqual(off, { status: 'off' });
  const root = await mkdtemp(join(tmpdir(), 'fc-retro-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const retro = {
    everyDays: 7,
    environment: { memoryGiB: 3, processes: 256, commandSeconds: 90 },
    repository: true,
    factory: true,
    investigatedWorks: 4,
    tickets: 2,
    investigationMinutes: 30,
    attempts: 1,
  };
  const composed = await composeProductionRetro({
    root,
    release: 'release-under-test',
    effective: { retro, models: { builder: model, retro: model }, repositories: [repository] },
    github,
  });
  assert.equal(composed.status, 'composed', JSON.stringify(composed));
  if (composed.status !== 'composed') return;
  assert.deepEqual(composed.ports.limits, retro.environment);
  assert.deepEqual(composed.ports.repositories, [{ repository: 'owner/repo', base: 'main', installationId: 456 }]);
  const started = await composed.ports.retrospector.start({ attempt: 'composition-1' });
  assert.deepEqual(started.skillPack.id, productionSkillPack().id);
  assert.deepEqual(started.agent.env, { PATH: '/usr/bin:/bin', LANG: 'C', LC_ALL: 'C', NODE_DISABLE_COMPILE_CACHE: '1' });
  assert.equal(started.agent.executable, process.execPath);
  assert.ok(started.agent.argv[0]?.endsWith('/entrypoints/retrospector.js'), started.agent.argv[0]);
  const activated = await composed.ports.retrospector.activate({
    attempt: 'composition-1',
    activation: {
      index: 'One index per handed Work: w-1.md (owner/repo#7).',
      memory: 'The read-only memory of the earlier Retros of owner/repo is under /mounts/memory.',
      repository: 'owner/repo is cloned at /mounts/clone (read-only, with its history), on the branch `main`, at commit ' + 'a'.repeat(40) + '.',
      outputs: 'On: `repository` and `factory`.',
      investigatedWorks: 'Up to 4 Works may be investigated; a result that states more is refused.',
      remainingInvestigationTime: '30 minutes',
    },
    host: { conclude: async () => ({ status: 'recorded' }) },
  });
  const bootstrap = JSON.parse(await readFile(started.agent.argv.at(-1)!, 'utf8')) as { profile: Record<string, unknown>; prompt: string };
  assert.deepEqual(
    [bootstrap.profile.harness, bootstrap.profile.modelId, bootstrap.profile.systemPrompt],
    ['pi', productionProfile.model.modelId, productionProfile.prompts.retro],
  );
  assert.match(bootstrap.prompt, /Start the Factory `retro` skill now/);
  assert.match(bootstrap.prompt, /Up to 4 Works may be investigated/);
  await activated.close();
  // The same Retrospector composes on the Claude Code Harness from its configured entry.
  const composedClaude = await composeProductionRetro({
    root,
    release: 'release-under-test',
    effective: {
      retro,
      models: {
        builder: model,
        retro: { provider: 'anthropic', model: 'claude-retro', harness: 'claude-code' as const, credentialFile: 'credentials/claude-code.json' },
      },
      repositories: [repository],
    },
    github,
  });
  assert.equal(composedClaude.status, 'composed', JSON.stringify(composedClaude));
  if (composedClaude.status === 'composed') {
    const startedClaude = await composedClaude.ports.retrospector.start({ attempt: 'composition-claude' });
    const activatedClaude = await composedClaude.ports.retrospector.activate({
      attempt: 'composition-claude',
      activation: {
        index: 'One index per handed Work: w-1.md (owner/repo#7).',
        memory: 'The read-only memory of the earlier Retros of owner/repo is under /mounts/memory.',
        repository: 'owner/repo is cloned at /mounts/clone (read-only, with its history), on the branch `main`, at commit ' + 'a'.repeat(40) + '.',
        outputs: 'On: `repository` and `factory`.',
        investigatedWorks: 'Up to 4 Works may be investigated; a result that states more is refused.',
        remainingInvestigationTime: '30 minutes',
      },
      host: { conclude: async () => ({ status: 'recorded' }) },
    });
    const claudeBootstrap = JSON.parse(await readFile(startedClaude.agent.argv.at(-1)!, 'utf8')) as {
      profile: Record<string, unknown>;
      prompt: string;
    };
    assert.deepEqual(
      [
        claudeBootstrap.profile.harness,
        claudeBootstrap.profile.providerId,
        claudeBootstrap.profile.modelId,
        claudeBootstrap.profile.thinkingLevel,
        claudeBootstrap.profile.systemPrompt,
      ],
      ['claude-code', 'anthropic', 'claude-retro', 'max', productionProfile.prompts.retro],
    );
    assert.equal(claudeBootstrap.profile.credentialFile, join(root, 'credentials', 'claude-code.json'));
    assert.equal(claudeBootstrap.profile.directory, join(root, 'retro', 'a', 'composition-claude', 'profile'));
    assert.match(claudeBootstrap.prompt, /Start the Factory `retro` skill now/);
    await activatedClaude.close();
  }
  for (const retroModel of [
    { provider: 'openai', model: 'other-model' },
    { provider: 'anthropic', model: 'claude-retro', harness: 'pi' as const, credentialFile: 'credentials/claude-code.json' },
  ]) {
    const refused = await composeProductionRetro({
      root,
      release: 'release-under-test',
      effective: { retro, models: { builder: model, retro: retroModel }, repositories: [repository] },
      github,
    });
    assert.deepEqual(refused, { status: 'refused', code: 'WORKER_PROFILE_UNSUPPORTED', roles: ['retro'] });
  }
});

test('v2 ticket 06: the Lambda adapter is composed with its boot duration and its profile never reaches Control; an invalid profile refuses the whole composition', async () => {
  const composed = await composeProductionExecution({ root: '/installation', effective, github });
  assert.equal(composed.status, 'composed');
  if (composed.status !== 'composed') return;
  const [port] = composed.ports.sandboxes;
  assert.deepEqual([port?.adapter, port?.sandbox.bootDuration, port?.configuration], ['lambda', { maxSeconds: 28200, rotationMarginSeconds: 1800 }, null]);
  // No fallback to another sandbox: a selection that cannot be composed refuses everything.
  // ADR 0017: an entry naming the Gondolin adapter, alone or beside Lambda, refuses the start like any other invalid selection.
  const gondolin = { adapter: 'gondolin', concurrency: 2, configuration: { schemaVersion: 1, profile: 'gondolin-qemu-alpine-dev-v1' } };
  for (const sandboxes of [
    [{ ...lambda, configuration: { adapter: 'lambda', schemaVersion: 1 } }],
    [{ ...lambda, adapter: 'gondolin' }],
    [gondolin],
    [lambda, gondolin],
    [],
  ]) {
    const refused = await composeProductionExecution({ root: '/installation', effective: { ...effective, sandboxes }, github });
    assert.deepEqual(refused, { status: 'refused', code: 'SANDBOX_CONFIGURATION_INVALID', roles: [] }, JSON.stringify(sandboxes));
  }
});

test('an installation that lists the Daytona adapter is composed with it, alone or beside Lambda, each with its own Slots and boot duration', async () => {
  const daytona = {
    adapter: 'daytona',
    concurrency: 2,
    configuration: { adapter: 'daytona', schemaVersion: 1, installation: 'acme', apiKeyFile: 'credentials/daytona-api-key' },
  };
  for (const sandboxes of [[daytona], [lambda, daytona]]) {
    const composed = await composeProductionExecution({ root: '/installation', effective: { ...effective, sandboxes }, github });
    assert.equal(composed.status, 'composed', JSON.stringify(sandboxes));
    if (composed.status !== 'composed') return;
    assert.deepEqual(
      composed.ports.sandboxes.map(port => [port.adapter, port.capacity, port.sandbox.bootDuration, port.configuration]),
      sandboxes.map(entry => [entry.adapter, entry.concurrency, { maxSeconds: 28200, rotationMarginSeconds: 1800 }, null]),
    );
  }
});

test('an installation that lists the Lizard adapter is composed with it, alone or beside Lambda, each with its own Slots and boot duration', async () => {
  const lizard = {
    adapter: 'lizard',
    concurrency: 1,
    configuration: {
      adapter: 'lizard',
      schemaVersion: 1,
      installation: 'acme',
      apiKeyFile: 'credentials/lizard-api-key',
      projectId: 'proj_acme',
    },
  };
  for (const sandboxes of [[lizard], [lambda, lizard]]) {
    const composed = await composeProductionExecution({ root: '/installation', effective: { ...effective, sandboxes }, github });
    assert.equal(composed.status, 'composed', JSON.stringify(sandboxes));
    if (composed.status !== 'composed') return;
    assert.deepEqual(
      composed.ports.sandboxes.map(port => [port.adapter, port.capacity, port.sandbox.bootDuration, port.configuration]),
      sandboxes.map(entry => [entry.adapter, entry.concurrency, { maxSeconds: 28200, rotationMarginSeconds: 1800 }, null]),
    );
  }
});
