import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { factorySkillPackIds } from '../../src/contracts/index.js';
import {
  builderSkillPack,
  loadSkillPack,
  skillPackContinues,
  skillPackForRole,
  skillPackGuestFiles,
  skillPacks,
  triagerActivationPrompt,
} from '../../src/workers/skill-pack.js';
import { createWorkerSession } from '../../src/workers/worker-session.js';
import { sdkProfile } from '../../src/workers/sdk-profile.js';
import { createRecords } from '../../src/records/index.js';
import type { ToolContext } from '../../src/sandbox/index.js';

// Real SDK session (Pi 1.5.2 v3 staging) with an offline provider fetch double; no network, no model, no VM.
const current = factorySkillPackIds.at(-1)!;
const context: ToolContext = {
  workId: 'work-09',
  executionId: 'exec-09',
  invocationId: 'builder-09',
  role: 'builder',
  environmentRef: 'env-09',
  bootRef: 'boot-09',
  phaseId: 'phase-09',
};

test('without an id the loader takes the Builder default, v2', async () => {
  const pack = await loadSkillPack();
  assert.deepEqual([pack.id, pack.version, builderSkillPack.id], ['factory-skills-v2', '2.0.0', 'factory-skills-v2']);
});

test('AC4: any drift of the pack (changed or extra file) refuses loading', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'factory-pack-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await cp(builderSkillPack.directory, join(dir, 'a'), { recursive: true });
  await writeFile(join(dir, 'a', 'skills', 'tdd', 'SKILL.md'), 'changed');
  await assert.rejects(loadSkillPack(join(dir, 'a')), /WORKER_SKILL_PACK_DRIFT/);
  await cp(builderSkillPack.directory, join(dir, 'b'), { recursive: true });
  await writeFile(join(dir, 'b', 'skills', 'extra.md'), 'unlisted');
  await assert.rejects(loadSkillPack(join(dir, 'b')), /WORKER_SKILL_PACK_DRIFT/);
  await assert.rejects(
    loadSkillPack(skillPacks['factory-skills-v3'].directory, 'factory-skills-v4'),
    /WORKER_SKILL_PACK_DRIFT/,
    'a pack loads only as the version it declares',
  );
});

test('AC4/AC6: the Builder starts with /implement resolved by the SDK from the Factory pack only; personal skills are never loaded; the receipt names the pack', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'factory-pack-session-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const profileDirectory = join(dir, 'profile');
  await mkdir(join(profileDirectory, 'sessions'), { recursive: true, mode: 0o700 });
  await mkdir(join(dir, 'records'), { mode: 0o700 });
  // A personal Pi profile that must never be discovered.
  const home = join(dir, 'home');
  await mkdir(join(home, '.pi', 'agent', 'skills', 'personal'), { recursive: true });
  await writeFile(
    join(home, '.pi', 'agent', 'skills', 'personal', 'SKILL.md'),
    '---\nname: personal-canary\ndescription: personal-canary\n---\npersonal-canary',
  );
  const previousHome = process.env.HOME;
  process.env.HOME = home;
  const originalFetch = globalThis.fetch;
  const bodies: string[] = [];
  globalThis.fetch = async (_input: string | URL | Request, init?: RequestInit) => {
    bodies.push(String(init?.body));
    const chunk = (delta: unknown, finish: string | null) =>
      'data: ' +
      JSON.stringify({ id: 'r', object: 'chat.completion.chunk', created: 1, model: 'm', choices: [{ index: 0, delta, finish_reason: finish }] }) +
      '\n\n';
    return new Response(chunk({ role: 'assistant', content: 'BLOCKED: offline fixture' }, null) + chunk({}, 'stop') + 'data: [DONE]\n\n', {
      headers: { 'Content-Type': 'text/event-stream' },
    });
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
    process.env.HOME = previousHome;
  });
  const records = await createRecords({ root: join(dir, 'records') });
  const profile = {
    id: sdkProfile.id,
    directory: profileDirectory,
    systemPrompt: 'Factory Builder policy.',
    providerId: 'fixture',
    modelId: 'm',
    apiKey: 'synthetic-key',
    provider: {
      api: 'openai-completions' as const,
      baseUrl: 'https://offline.invalid',
      models: [
        {
          id: 'm',
          name: 'm',
          reasoning: false,
          input: ['text' as const],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 200000,
          maxTokens: 1000,
        },
      ],
    },
  };
  const sandbox = {
    async executeTool() {
      return { status: 'failure' as const, code: 'NOT_USED' };
    },
  };
  const prompt = '/implement https://github.com/acme/project/issues/3 repository=acme/project base=main branch=factory/w checkout=/workspace/checkout';
  const result = await createWorkerSession({ profile, sandbox, records }).activate({
    context,
    prompt,
    signal: new AbortController().signal,
    skillPack: 'factory-skills-v2',
    copyOutput: true,
  });
  assert.equal(result.status, 'completed');
  assert.equal(bodies.length, 1);
  const body = bodies[0]!;
  assert.match(
    body,
    /Start the Factory `implement` skill now for Ticket https:\/\/github.com\/acme\/project\/issues\/3/,
    'SDK expanded the /implement template with the Ticket link',
  );
  assert.match(body, /repository=acme\/project base=main branch=factory\/w/);
  assert.ok(body.includes('/artifacts/factory/skill-pack/factory-skills-v2/skills/tdd/SKILL.md'), 'auxiliary skills listed at their known guest paths');
  assert.ok(!body.includes('skills/implement/SKILL.md</location>'), 'implement is not model-invocable, only explicit');
  assert.doesNotMatch(body, /personal-canary/);
  const receipt = JSON.parse(await readFile(join(dir, 'records', context.workId, 'evidence', result.receipt.id, 'output'), 'utf8')).event;
  assert.deepEqual(receipt.skillPack, { id: 'factory-skills-v2', version: '2.0.0', manifestSha256: (await loadSkillPack()).manifestSha256 });
  assert.equal(receipt.promptSha256, createHash('sha256').update(prompt).digest('hex'));
  assert.equal(receipt.modelBudget, null);
  await assert.rejects(
    createWorkerSession({ profile, sandbox, records }).activate({
      context: { ...context, role: 'spec', invocationId: 'spec-09' },
      prompt: 'x',
      signal: new AbortController().signal,
      skillPack: 'factory-skills-v1',
    }),
    /WORKER_POLICY_ROLE_DENIED/,
    'reviewers never receive the Builder pack',
  );
  // A pack with roles: the Builder session lists its own skills and nothing of the Triager.
  const withRoles = await createWorkerSession({ profile, sandbox, records }).activate({
    context: { ...context, invocationId: 'builder-09b' },
    prompt: '/implement https://github.com/acme/project/issues/3 repository=acme/project',
    signal: new AbortController().signal,
    skillPack: current,
    copyOutput: true,
  });
  assert.equal(withRoles.status, 'completed');
  assert.ok(bodies.at(-1)!.includes(`/artifacts/factory/skill-pack/${current}/skills/tdd/SKILL.md`), 'the Builder skills are listed');
  assert.doesNotMatch(bodies.at(-1)!, /skills\/triage|prompts\/triage|concluir_triagem/, 'nothing of the Triager reaches the Builder session');
  await createWorkerSession({ profile, sandbox, records }).activate({
    context: { ...context, invocationId: 'builder-09c' },
    prompt: '/triage https://github.com/acme/project/issues/3',
    signal: new AbortController().signal,
    skillPack: current,
    copyOutput: true,
  });
  assert.ok(bodies.at(-1)!.includes('/triage https://github.com/acme/project/issues/3'), 'the Triager prompt is not a template of a Builder session');
  assert.doesNotMatch(bodies.at(-1)!, /You are the Factory \*\*Triager\*\*|concluir_triagem/);
});

const names = (entries: readonly { name: string }[]) => entries.map(entry => entry.name).sort();
const builderSkills = ['code-review', 'codebase-design', 'environment-diagnostics', 'implement', 'pr', 'tdd'];
// Packs published before the distro-neutral environment named their diagnostics skill after the Alpine guest.
const alpineBuilderSkills = ['alpine-diagnostics', 'code-review', 'codebase-design', 'implement', 'pr', 'tdd'];

test('a Triager session gets only `triage`, its support document and its prompt; Builder and Reviewers never get it', async () => {
  const pack = await loadSkillPack(skillPacks[current].directory, current);
  const triager = skillPackForRole(pack, 'triager');
  assert.deepEqual([names(triager.skills), names(triager.prompts)], [['triage'], ['triage']]);
  assert.deepEqual(triager.files, ['prompts/triage.md', 'skills/triage/AGENT-BRIEF.md', 'skills/triage/SKILL.md']);
  const builder = skillPackForRole(pack, 'builder');
  assert.deepEqual([names(builder.skills), names(builder.prompts)], [builderSkills, ['implement', 'pr']]);
  assert.ok(!builder.files.some(path => /triage/.test(path)), 'no file of the Triager among the Builder files');
  const guest = await skillPackGuestFiles(current, 'builder');
  assert.ok(guest.includes(`/artifacts/factory/skill-pack/${current}/manifest.json`));
  assert.ok(!guest.some(path => /triage/.test(path)), 'the Builder Read authority never covers a Triager file');
  for (const reviewer of ['standards', 'spec']) {
    const view = skillPackForRole(pack, reviewer);
    assert.deepEqual([view.skills, view.prompts, view.files], [[], [], []], `${reviewer} loads nothing of the pack`);
  }
});

test('packs published before the roles belong to the Builder alone, with the Read authority they always had, and have no Triager prompt', async () => {
  const v12 = await loadSkillPack(skillPacks['factory-skills-v12'].directory, 'factory-skills-v12');
  assert.deepEqual(
    [names(skillPackForRole(v12, 'builder').skills), names(skillPackForRole(v12, 'builder').prompts)],
    [alpineBuilderSkills, ['implement', 'pr']],
  );
  assert.deepEqual(Object.values(skillPackForRole(v12, 'triager')), [[], [], []]);
  assert.deepEqual(
    await skillPackGuestFiles('factory-skills-v12', 'builder'),
    ['manifest.json', ...v12.manifest.files.map(file => file.path)].map(path => `/artifacts/factory/skill-pack/factory-skills-v12/${path}`),
  );
  await assert.rejects(triagerActivationPrompt(v12, {} as never), /WORKER_SKILL_PACK_ROLE_UNAVAILABLE/);
});

test('every pack continues a session from v4 on, and every guest path its Builder texts cite is a file of that same version', async () => {
  for (const id of factorySkillPackIds) {
    assert.equal(await skillPackContinues(id), factorySkillPackIds.indexOf(id) >= factorySkillPackIds.indexOf('factory-skills-v4'), id);
    const pack = await loadSkillPack(skillPacks[id].directory, id);
    const files = await skillPackGuestFiles(id, 'builder');
    const { skills, prompts } = skillPackForRole(pack, 'builder');
    const texts = [
      ...prompts.map(prompt => prompt.content),
      ...(await Promise.all(skills.map(skill => readFile(join(skillPacks[id].directory, skill.path), 'utf8')))),
    ];
    for (const text of texts)
      for (const cited of text.match(/\/artifacts\/factory\/skill-pack\/[A-Za-z0-9._/-]+\.md/g) ?? []) assert.ok(files.includes(cited), `${id}: ${cited}`);
  }
});
