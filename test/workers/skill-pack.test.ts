import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { loadSkillPack, productionSkillPack, skillPack, skillPackContinues, skillPackForRole, skillPackGuestFiles } from '../../src/workers/skill-pack.js';
import { createWorkerSession } from './pi-session.fixture.js';
import { piProfileId } from '../../src/contracts/index.js';
import { createRecords } from '../../src/records/index.js';
import type { ToolContext } from '../../src/sandbox/index.js';

// Real SDK session (installed Pi package) with an offline provider fetch double; no network, no model, no VM.
const production = productionSkillPack();
const current = production.id;
const context: ToolContext = {
  workId: 'work-09',
  executionId: 'exec-09',
  invocationId: 'builder-09',
  role: 'builder',
  environmentRef: 'env-09',
  bootRef: 'boot-09',
  phaseId: 'phase-09',
};

test('the production pack is the one pack present, with an id by content, and the loader takes it when no pack is named', async () => {
  assert.match(current, /^factory-skills-[0-9a-f]{12}$/);
  assert.deepEqual(await readdir(join(production.directory, '..')), [current], 'the release and the checkout hold this one pack');
  assert.equal(production.guestDirectory, `/artifacts/factory/skill-pack/${current}`);
  const pack = await loadSkillPack();
  assert.deepEqual([pack.id, pack.directory], [current, production.directory]);
});

test('a pack directory with no pack, two packs or a folder out of the id format has no production pack', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'factory-packs-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  assert.throws(() => productionSkillPack(dir), /PRODUCTION_SKILL_PACK_UNAVAILABLE/, 'no pack');
  await mkdir(join(dir, 'factory-skills-0123456789ab'));
  assert.equal(productionSkillPack(dir).id, 'factory-skills-0123456789ab');
  assert.equal(productionSkillPack(dir).directory, join(dir, 'factory-skills-0123456789ab'));
  await mkdir(join(dir, 'factory-skills-ba9876543210'));
  assert.throws(() => productionSkillPack(dir), /PRODUCTION_SKILL_PACK_UNAVAILABLE/, 'two packs');
  await rm(join(dir, 'factory-skills-ba9876543210'), { recursive: true });
  await mkdir(join(dir, 'factory-skills-v39'));
  assert.throws(() => productionSkillPack(dir), /PRODUCTION_SKILL_PACK_UNAVAILABLE/, 'a folder out of the format');
});

test('the loader accepts an id by content and refuses an id out of the format', async t => {
  assert.throws(() => skillPack('factory-skills-v38'), /WORKER_SKILL_PACK_ID_INVALID/);
  assert.throws(() => skillPack('factory-skills-0123456789AB'), /WORKER_SKILL_PACK_ID_INVALID/);
  assert.equal(skillPack('factory-skills-0123456789ab').guestDirectory, '/artifacts/factory/skill-pack/factory-skills-0123456789ab');
  const dir = await mkdtemp(join(tmpdir(), 'factory-pack-id-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await cp(production.directory, dir, { recursive: true });
  const manifest = JSON.parse(await readFile(join(dir, 'manifest.json'), 'utf8')) as Record<string, unknown>;
  await writeFile(
    join(dir, 'manifest.json'),
    JSON.stringify({ ...manifest, id: 'factory-skills-v38', guestDirectory: '/artifacts/factory/skill-pack/factory-skills-v38' }),
  );
  await assert.rejects(loadSkillPack(dir), /WORKER_SKILL_PACK_DRIFT/, 'a manifest with an id out of the format');
  await writeFile(join(dir, 'manifest.json'), JSON.stringify({ ...manifest, guestDirectory: '/artifacts/factory/skill-pack/factory-skills-0123456789ab' }));
  await assert.rejects(loadSkillPack(dir), /WORKER_SKILL_PACK_DRIFT/, 'a guest directory of another id');
});

test('AC4: any drift of the pack (changed or extra file) refuses loading', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'factory-pack-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await cp(production.directory, join(dir, 'a'), { recursive: true });
  await writeFile(join(dir, 'a', 'skills', 'tdd', 'SKILL.md'), 'changed');
  await assert.rejects(loadSkillPack(join(dir, 'a')), /WORKER_SKILL_PACK_DRIFT/);
  await cp(production.directory, join(dir, 'b'), { recursive: true });
  await writeFile(join(dir, 'b', 'skills', 'extra.md'), 'unlisted');
  await assert.rejects(loadSkillPack(join(dir, 'b')), /WORKER_SKILL_PACK_DRIFT/);
  await assert.rejects(
    loadSkillPack(production.directory, 'factory-skills-0123456789ab'),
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
    id: piProfileId,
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
    skillPack: current,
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
  assert.ok(body.includes(`/artifacts/factory/skill-pack/${current}/skills/tdd/SKILL.md`), 'auxiliary skills listed at their known guest paths');
  assert.ok(!body.includes('skills/implement/SKILL.md</location>'), 'implement is not model-invocable, only explicit');
  assert.doesNotMatch(body, /personal-canary/);
  const receipt = JSON.parse(await readFile(join(dir, 'records', context.workId, 'evidence', result.receipt.id, 'output'), 'utf8')).event;
  const loaded = await loadSkillPack();
  assert.deepEqual(receipt.skillPack, { id: current, version: loaded.version, manifestSha256: loaded.manifestSha256 });
  assert.equal(receipt.promptSha256, createHash('sha256').update(prompt).digest('hex'));
  assert.equal(receipt.modelBudget, null);
  await assert.rejects(
    createWorkerSession({ profile, sandbox, records }).activate({
      context: { ...context, role: 'spec', invocationId: 'spec-09' },
      prompt: 'x',
      signal: new AbortController().signal,
      skillPack: current,
    }),
    /WORKER_POLICY_ROLE_DENIED/,
    'reviewers never receive the Builder pack',
  );
  // The Builder session lists its own skills and nothing of the Triager.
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
test('a Triager session gets only `triage`, its support document and its prompt; Builder and Reviewers never get it', async () => {
  const pack = await loadSkillPack(production.directory, current);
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

test('the production pack continues a session, and every guest path its Builder texts cite is a file of that same pack', async () => {
  assert.equal(await skillPackContinues(current), true);
  const pack = await loadSkillPack(production.directory, current);
  const files = await skillPackGuestFiles(current, 'builder');
  const { skills, prompts } = skillPackForRole(pack, 'builder');
  const texts = [
    ...prompts.map(prompt => prompt.content),
    ...(await Promise.all(skills.map(skill => readFile(join(production.directory, skill.path), 'utf8')))),
  ];
  const cited = texts.flatMap(text => text.match(/\/artifacts\/factory\/skill-pack\/[A-Za-z0-9._/-]+\.md/g) ?? []);
  assert.ok(cited.length > 0, 'the Builder texts cite the pack by its guest path');
  for (const path of cited) assert.ok(files.includes(path), path);
});
