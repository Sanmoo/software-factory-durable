import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { piProfileId, type Harness } from '../../src/contracts/index.js';
import * as harness from '../../src/workers/harness/index.js';
import type { HarnessStartReceipt, LaunchProfile, SessionUsage, WorkerProfile } from '../../src/workers/harness/index.js';
import { createSandbox, type ToolContext } from '../../src/sandbox/index.js';
import { startWorker, type Invocation } from '../../src/workers/worker-start.js';
import { nativeOwner } from '../sandbox/native-owner.fixture.js';
import { remainingMs } from '../runner/budget.js';
import { buildInProcess, retrospectorInProcess, reviewInProcess, triageInProcess } from './claude-code-harness.fixture.js';
import { attemptShell } from './claude-code-triager.fixture.js';
import { offlineProfile, offlineProvider } from './offline-session.fixture.js';

// The same cases run through the Harness module against each Harness adapter: what each one says of its profiles at the start of a worker.
type Contract<Profile extends WorkerProfile> = {
  /** A valid profile, with the credential the test's directory holds. */
  profile(directory: string): Promise<Profile>;
  invalid: ((profile: Profile) => Profile)[];
  receipt: HarnessStartReceipt;
  credential: string;
  /** The same profile whose credential the host cannot know, or null when every profile of this Harness has a known kind. */
  unknownCredential: ((profile: Profile) => Profile) | null;
  /** A preserved session's usage in this Harness's format (one priced response and one unreadable line), and what it measures. */
  usage: { lines: string[]; measured: SessionUsage };
};

function contract<Profile extends WorkerProfile>(name: Harness, cases: Contract<Profile>) {
  const withProfile = async (t: { after(fn: () => Promise<void>): void }) => {
    const directory = await mkdtemp(join(tmpdir(), 'harness-contract-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    return cases.profile(directory);
  };
  test(`${name}: a profile of its Harness is valid; one without what that Harness needs is not`, async t => {
    const profile = await withProfile(t);
    assert.equal(harness.profileValid(profile), true);
    for (const refuse of cases.invalid) assert.equal(harness.profileValid(refuse(profile)), false);
  });
  test(`${name}: the start receipt names the Harness, its runtime profile and the format of the session it preserves`, async t => {
    assert.deepEqual(harness.startReceipt(await withProfile(t)), cases.receipt);
  });
  test(`${name}: the kind of the profile's credential, as the host knows it before the worker starts`, async t => {
    const profile = await withProfile(t);
    const { directory: _, ...launched } = profile;
    assert.equal(await harness.credentialKind(launched as LaunchProfile), cases.credential);
    if (cases.unknownCredential) {
      const { directory: __, ...unknown } = cases.unknownCredential(profile);
      assert.equal(await harness.credentialKind(unknown as LaunchProfile), null);
    }
  });
  test(`${name}: the usage of a preserved session is measured from its Harness's format, an unreadable line counted as a gap`, () => {
    assert.deepEqual(harness.sessionUsage(name, Buffer.from(cases.usage.lines.join('\n')), 's-1'), cases.usage.measured);
  });
}

const tokens = { input: 3, output: 2, cacheRead: 1, cacheWrite: 0 };

contract('pi', {
  profile: async directory => ({
    id: piProfileId,
    directory,
    systemPrompt: 's',
    auth: 'factory-oauth' as const,
    providerId: 'openai' as const,
    modelId: 'gpt-6-luna' as const,
    api: 'openai-responses' as const,
  }),
  invalid: [profile => ({ ...profile, modelId: 'other' as 'gpt-6-luna' }), profile => ({ ...profile, systemPrompt: '' })],
  receipt: { harness: 'pi', profile: { id: piProfileId }, format: 'pi-session-jsonl-v3' },
  credential: 'factory-oauth',
  unknownCredential: null,
  usage: {
    lines: [
      JSON.stringify({ type: 'session', version: 3, id: 's-1', timestamp: 't', cwd: '/workspace' }),
      JSON.stringify({
        type: 'message',
        id: 'a1',
        message: { role: 'assistant', provider: 'openai', model: 'gpt-6-luna', stopReason: 'stop', usage: { ...tokens, totalTokens: 6, cost: { total: 0.5 } } },
      }),
      '{not json',
    ],
    measured: {
      state: 'read',
      sessionId: 's-1',
      entries: [{ id: 'a1', provider: 'openai', model: 'gpt-6-luna', outcome: 'ok', tokens: { ...tokens, total: 6 }, cost: 0.5 }],
      malformed: 1,
    },
  },
});

contract('claude-code', {
  profile: async directory => {
    const credentialFile = join(directory, 'claude-code.json');
    await writeFile(credentialFile, JSON.stringify({ type: 'api-key', value: `sk-ant-api03-${'a'.repeat(40)}`, createdAt: new Date().toISOString() }));
    await chmod(credentialFile, 0o600);
    return { harness: 'claude-code' as const, directory, systemPrompt: 's', providerId: 'anthropic' as const, modelId: 'claude-any-id', credentialFile };
  },
  invalid: [profile => ({ ...profile, providerId: 'openai' as 'anthropic' }), profile => ({ ...profile, credentialFile: '' })],
  receipt: { harness: 'claude-code', profile: null, thinkingLevel: 'max', format: 'claude-code-native' },
  credential: 'api-key',
  unknownCredential: profile => ({ ...profile, credentialFile: join(profile.directory, 'absent.json') }),
  usage: {
    lines: [
      JSON.stringify({ type: 'session', id: 's-1' }),
      JSON.stringify({ type: 'response', id: 'msg_1', model: 'claude-any-id', tokens }),
      JSON.stringify({ type: 'turn', id: 't-1', cost: 0.5 }),
      '{not json',
    ],
    measured: {
      state: 'read',
      sessionId: 's-1',
      entries: [{ id: 'msg_1', provider: 'anthropic', model: 'claude-any-id', outcome: 'ok', tokens: { ...tokens, total: 6 }, cost: 0.5 }],
      malformed: 1,
    },
  },
});

test('claude-code: the module and its adapters never load the index of the Pi SDK, which only a session of the Pi Harness loads', async () => {
  // One fresh process for both: what the Harness module resolved by itself, then what a Pi session added to it.
  const url = (module: string) => JSON.stringify(new URL(module, import.meta.url).href);
  const probe = `import { registerHooks } from 'node:module';
const loaded = [];
registerHooks({ resolve(specifier, context, next) { const resolved = next(specifier, context); loaded.push(resolved.url); return resolved; } });
await import(${url('../../src/workers/harness/index.js')});
const harness = [...loaded];
await import(${url('../../src/workers/worker-session.js')});
process.stdout.write(JSON.stringify({ harness, session: loaded }));`;
  const { stdout } = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', probe]);
  const { harness, session } = JSON.parse(stdout) as { harness: string[]; session: string[] };
  const piIndex = import.meta.resolve('#factory-pi');
  assert.ok(session.includes(piIndex), 'the probe sees a Pi session load the index');
  assert.ok(!harness.includes(piIndex));
});

// The session of each role, run through the module on each Harness: a Builder whose model only answers, a Reviewer whose answer carries no verdict and a
// Triager that ends without concluding end the same way on both Harnesses.
type Outcome = Record<string, unknown>;
type Sessions = {
  build(t: TestContext): Promise<Outcome>;
  review(t: TestContext): Promise<{ opinion: Outcome }>;
  triage(t: TestContext): Promise<Outcome>;
  retro(t: TestContext): Promise<Outcome>;
};

function sessions(name: string, run: Sessions) {
  test(`${name}: a Builder's session that only answers completes`, { timeout: remainingMs() }, async t => {
    assert.equal((await run.build(t)).status, 'completed');
  });
  test(`${name}: a Reviewer's session that answers no verdict ends in a failed opinion`, { timeout: remainingMs() }, async t => {
    const { opinion } = await run.review(t);
    assert.deepEqual([opinion.conclusion, opinion.code], ['failure', 'REVIEW_VERDICT_INVALID']);
  });
  test(`${name}: a Triager's session that ends without a Verdict completes unconcluded`, { timeout: remainingMs() }, async t => {
    const completion = await run.triage(t);
    assert.deepEqual([completion.status, completion.concluded], ['completed', false]);
  });
  test(`${name}: a Retrospector's session that ends without a result completes unconcluded`, { timeout: remainingMs() }, async t => {
    const completion = await run.retro(t);
    assert.deepEqual([completion.status, completion.concluded], ['completed', false]);
  });
}

const review = { round: 1, attempt: 1, handoffIndexSha256: 'e'.repeat(64), required: [], missing: [] };
const role = (name: ToolContext['role']): ToolContext => ({
  workId: 'contract-work',
  executionId: 'contract-exec',
  invocationId: `contract-${name}`,
  role: name,
  environmentRef: 'contract-env',
  bootRef: 'contract-boot',
  phaseId: 'contract-phase',
});
/** A Pi session of the context's role through the Harness module, as the worker process runs it: the offline profile, its start synchronized first. */
async function piSession(t: TestContext, context: ToolContext, policies: Partial<Invocation> = {}) {
  offlineProvider(t, () => ({ text: '' }));
  const f = await nativeOwner(context, { exec: () => assert.fail('no guest call') });
  t.after(() => f.close());
  const profile = offlineProfile(join(f.root, 'profile'));
  await mkdir(join(profile.directory, 'sessions'), { recursive: true, mode: 0o700 });
  f.records.registerSecret(profile.apiKey);
  const invocation = { ...policies, context, prompt: 'Contract session.', signal: f.authority.signal };
  const receipt = await startWorker(profile, f.records, invocation, harness);
  const oauth = { factoryRoot: f.root, acknowledgeSecrets: async () => {}, registerSecret: () => {}, publicInputIsSafe: () => true };
  const sandbox = createSandbox({ adapter: 'lambda', root: f.root, toolEndpoint: f.owner.endpoint });
  return (await harness.workerSession({ profile, records: f.records, sandbox, oauth }, invocation, receipt)) as Outcome;
}

sessions('pi', {
  build: t => piSession(t, role('builder')),
  review: async t => (await piSession(t, role('spec'), { review })) as { opinion: Outcome },
  async triage(t) {
    offlineProvider(t, () => ({ text: 'No verdict.' }));
    const directory = await mkdtemp(join(tmpdir(), 'harness-contract-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const profile = offlineProfile(join(directory, 'profile'));
    await mkdir(join(profile.directory, 'sessions'), { recursive: true, mode: 0o700 });
    const host = { requestClone: async () => assert.fail('no clone'), conclude: async () => assert.fail('no verdict') };
    const shell = attemptShell(directory);
    return harness.triagerSession({ profile, prompt: 'Triage the Ticket.', shell, host, signal: new AbortController().signal });
  },
  async retro(t) {
    offlineProvider(t, () => ({ text: 'No result.' }));
    const directory = await mkdtemp(join(tmpdir(), 'harness-contract-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const profile = offlineProfile(join(directory, 'profile'));
    await mkdir(join(profile.directory, 'sessions'), { recursive: true, mode: 0o700 });
    const host = { conclude: async () => assert.fail('no result') };
    const shell = attemptShell(directory);
    return harness.retrospectorSession({ profile, prompt: 'Investigate.', shell, host, signal: new AbortController().signal });
  },
});

sessions('claude-code', {
  build: async t => (await buildInProcess(t, [{ text: 'Done.' }])).result,
  // The model answers no verdict, to the first turn and to each resubmission request, as the Pi's offline provider does.
  review: async t => (await reviewInProcess(t, [{ text: '' }, { text: '' }, { text: '' }], { review })).result,
  triage: async t => (await triageInProcess(t, [{ text: 'No verdict.' }])).completion,
  retro: async t => (await retrospectorInProcess(t, [{ text: 'No result.' }])).completion,
});
