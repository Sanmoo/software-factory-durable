import { createHash } from 'node:crypto';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  composeProductionExecution,
  composeProductionTriage,
  latestContinuationPack,
  productionSkillPack,
} from '../../src/entrypoints/controller/composition.js';
import { factorySkillPackIds } from '../../src/contracts/index.js';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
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
const effective = {
  models: { builder: model, standards: model, spec: model },
  githubApp: { appId: 123, privateKeyFile: 'credentials/github-app.pem' },
  repositories: [repository],
  sandboxes: [
    {
      adapter: 'gondolin',
      concurrency: 2,
      configuration: {
        schemaVersion: 1,
        profile: 'gondolin-qemu-alpine-dev-v1',
        memoryMiB: 4096,
        vcpus: 2,
        diskGiB: 40,
        shutdownGraceSeconds: 30,
        minFreeSpaceGiB: 4,
      },
    },
  ],
};
const lambda = { adapter: 'lambda', concurrency: 3, configuration: { adapter: 'lambda', schemaVersion: 1, awsProfile: 'factory', installation: 'acme' } };
const guestAssets = { directory: '/installation/assets/guest/' + 'a'.repeat(64), manifestSha256: 'a'.repeat(64) };
const github = createGitHubAccess({ root: '/installation', appId: 123, privateKeyFile: 'credentials/github-app.pem' });

test('production skill pack is DERIVED: the latest registered pack whose manifest declares continuation (no hardcoded version)', async () => {
  assert.equal(await latestContinuationPack(['p1', 'p2', 'p3'], async id => id !== 'p1'), 'p3');
  assert.equal(await latestContinuationPack(['p1', 'p2', 'p3'], async id => id === 'p2'), 'p2');
  await assert.rejects(
    latestContinuationPack(['p1'], async () => false),
    /PRODUCTION_SKILL_PACK_UNAVAILABLE/,
  );
  // Against the real registry: the last id whose manifest capability says continuation (a later pack supersedes it by registration).
  const continues = async (id: string) =>
    (JSON.parse(await readFile(`assets/skill-pack/${id}/manifest.json`, 'utf8')) as { capabilities?: { continuation?: boolean } }).capabilities
      ?.continuation === true;
  const expected = [...factorySkillPackIds].reverse();
  let latest: string | undefined;
  for (const id of expected)
    if (await continues(id)) {
      latest = id;
      break;
    }
  assert.equal(await productionSkillPack(), latest);
  assert.ok(latest);
  // Ticket 13: the newest registered pack (multi-round reviews) declares continuation, so production derives it with no composition edit.
  assert.equal(latest, factorySkillPackIds.at(-1), 'the newest registered pack is the production pack');
});

test('production composition: the release profile for all three roles, the derived continuation pack with reviews and session observation, configured capacity/sandbox and the release asset pin', async () => {
  const pack = await productionSkillPack();
  const composed = await composeProductionExecution({ root: '/installation', effective, guestAssets, github });
  assert.equal(composed.status, 'composed');
  if (composed.status !== 'composed') return;
  const { ports: composedPorts, summary } = composed;
  const [adapter] = composedPorts.sandboxes;
  assert.ok(adapter);
  assert.deepEqual([composedPorts.sandboxes.length, adapter.adapter, adapter.capacity], [1, 'gondolin', 2]);
  assert.equal(adapter.configuration, effective.sandboxes[0]?.configuration);
  const ports = { ...composedPorts, sandbox: adapter.sandbox };
  // Control receives the capabilities the configured adapter declares (Gondolin: Docker, persistent disk, no boot limit, mediated egress,
  // the reviewers' Bash), never the adapter itself.
  assert.deepEqual(ports.sandbox.capabilities, {
    docker: true,
    persistentDisk: true,
    bootDuration: null,
    egress: { mediation: 'http', publicTcp: false, udp: false, ipv6: false, privateNetwork: false },
    reviewerBash: true,
  });
  assert.deepEqual(ports.builder, { skillPack: pack, modelBudget: 'builder-v1', copyOutput: true, editSourceMaxBytes: 8192 });
  // Ticket 13: production repeats review rounds inside the Execution (treatments/gates/verification), bounded by the release profile.
  // Ticket 28: and recovers partial reviews (only the failed reviewer; lost notifications from Records; carried opinions after recovery).
  assert.deepEqual(ports.reviews, {
    reviewer: { modelBudget: 'reviewer-v1', imageSourceMaxBytes: 5 * 1024 * 1024, reviewerBash: true },
    rounds: { max: 4 },
    partialRecovery: true,
  });
  assert.deepEqual(productionProfile.reviewRounds, { max: 4 });
  assert.match(productionProfile.prompts.builder, /treat ONLY the findings the results list/);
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
  assert.deepEqual(summary.guestAssets, guestAssets);
  assert.deepEqual(summary.artifactSeeds, [`factory/skill-pack/${pack}`]);
  for (const role of ['builder', 'standards', 'spec'] as const) {
    assert.deepEqual(
      { ...summary.profiles[role], systemPromptSha256: undefined },
      {
        harness: 'pi',
        id: 'factory-development-pi-1.5.2-read-async-bash-lexical-v3',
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
  // Spec §4.4: production composes NO worker clock deadline; only the optional configured per-repository timeout applies.
  assert.equal('deadlineMs' in ports.builder, false);
  assert.equal('deadlineSeconds' in ports.builder, false);
  assert.equal('timeoutSeconds' in ports.builder, false);
  assert.match(productionProfile.limits.deadline, /^not set by production composition; only the optional configured per-repository timeoutSeconds applies$/);
  assert.doesNotMatch(JSON.stringify(productionProfile.limits), /deadlineMinutes|deadlineMs/);
});

test('#48: a role runs at its configured reasoning level; the roles without one keep the maximum', async () => {
  const models = { ...effective.models, standards: { ...effective.models.standards, thinkingLevel: 'high' as const } };
  const composed = await composeProductionExecution({ root: '/installation', effective: { ...effective, models }, guestAssets, github });
  assert.equal(composed.status, 'composed');
  if (composed.status !== 'composed') return;
  assert.deepEqual(
    (['builder', 'standards', 'spec'] as const).map(role => composed.summary.profiles[role].thinkingLevel),
    ['max', 'high', 'max'],
  );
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
    guestAssets,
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
  const pi = await composeProductionExecution({ root: '/installation', effective, guestAssets, github });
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
    guestAssets,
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
  const pi = await composeProductionExecution({ root: '/installation', effective, guestAssets, github });
  assert.equal(pi.status === 'composed' && 'reviewerCredentials' in pi.ports, false);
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
    const refused = await composeProductionExecution({ root: '/installation', effective: { ...effective, models }, guestAssets, github });
    assert.deepEqual(refused.status === 'refused' ? { status: refused.status, code: refused.code, roles: refused.roles } : refused, {
      status: 'refused',
      code: 'WORKER_PROFILE_UNSUPPORTED',
      roles: [role],
    });
    assert.equal('ports' in refused, false);
  }
});

test('v2 ticket 06: the Lambda adapter is composed with its declared capabilities and its profile never reaches Control; an invalid profile refuses the whole composition', async () => {
  const composed = await composeProductionExecution({ root: '/installation', effective: { ...effective, sandboxes: [lambda] }, guestAssets, github });
  assert.equal(composed.status, 'composed');
  if (composed.status !== 'composed') return;
  const [port] = composed.ports.sandboxes;
  assert.deepEqual(
    [port?.adapter, port?.sandbox.capabilities?.persistentDisk, port?.sandbox.capabilities?.docker, port?.configuration],
    ['lambda', false, true, null],
  );
  // No fallback to another sandbox: a selection that cannot be composed refuses everything.
  for (const sandboxes of [[{ ...lambda, configuration: { adapter: 'lambda', schemaVersion: 1 } }], [{ ...lambda, adapter: 'gondolin' }], []]) {
    const refused = await composeProductionExecution({ root: '/installation', effective: { ...effective, sandboxes }, guestAssets, github });
    assert.deepEqual(refused, { status: 'refused', code: 'SANDBOX_CONFIGURATION_INVALID', roles: [] }, JSON.stringify(sandboxes));
  }
});

test('ADR 0011: Gondolin and Lambda in the list compose two adapters in that order, and the installation capacity is the sum of their Slots', async () => {
  const composed = await composeProductionExecution({
    root: '/installation',
    effective: { ...effective, sandboxes: [...effective.sandboxes, lambda] },
    guestAssets,
    github,
  });
  assert.equal(composed.status, 'composed');
  if (composed.status !== 'composed') return;
  const { sandboxes } = composed.ports;
  assert.deepEqual(
    sandboxes.map(item => [item.adapter, item.capacity, item.sandbox.capabilities?.persistentDisk]),
    [
      ['gondolin', 2, true],
      ['lambda', 3, false],
    ],
  );
  assert.equal(
    sandboxes.reduce((sum, item) => sum + item.capacity, 0),
    5,
  );
  // Each port is its adapter's: only the Lambda one reports boot usage and environment builds.
  assert.deepEqual(
    sandboxes.map(item => typeof item.sandbox.usage),
    ['undefined', 'function'],
  );
  assert.equal(composed.ports.reviews?.reviewer.reviewerBash, true, "both adapters declare the reviewers' Bash");
});

test('#62: a release without guest assets composes the Lambda adapter; the Gondolin adapter is refused with RELEASE_GUEST_ASSETS_ABSENT', async () => {
  const composed = await composeProductionExecution({ root: '/installation', effective: { ...effective, sandboxes: [lambda] }, github });
  assert.equal(composed.status, 'composed');
  if (composed.status === 'composed') assert.equal(composed.summary.guestAssets, null);
  // Gondolin boots the release's guest assets: without them nothing is composed (no fallback, no partial ports), even beside Lambda.
  for (const sandboxes of [effective.sandboxes, [lambda, ...effective.sandboxes]]) {
    const refused = await composeProductionExecution({ root: '/installation', effective: { ...effective, sandboxes }, github });
    assert.deepEqual(refused, { status: 'refused', code: 'RELEASE_GUEST_ASSETS_ABSENT', roles: [] });
  }
});
