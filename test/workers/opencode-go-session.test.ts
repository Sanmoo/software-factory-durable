import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { chmod, mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createSandbox, type ToolContext } from '../../src/sandbox/index.js';
import { copyPreservedSession, observePreservedSession, prepareReviewerContinuation } from '../../src/platform/host/index.js';
import { piProfileId } from '../../src/contracts/index.js';
import { createRecords } from '../../src/records/index.js';
import { sessionUsage } from '../../src/workers/harness/index.js';
import { productionSkillPack } from '../../src/workers/index.js';
import { containsSecret } from '../../src/workers/secret-scan.js';
import { nativeOwner } from '../sandbox/native-owner.fixture.js';
import { createWorkerSession } from './pi-session.fixture.js';
import { installation } from './session-continuation.fixture.js';
import { filesHolding, opencodeGoApi, opencodeGoInstallation, opencodeGoProfile, ownerSecrets, syntheticKey, type Step } from './opencode-go-api.fixture.js';
import { remainingMs } from '../runner/budget.js';

// The pack the Workers load: the one pack of the release.
const productionPack = productionSkillPack().id;

// I-local: native Pi SDK sessions with the opencode-go provider of the Pi catalog and the key of the installation's credential file; doubled
// ONLY the OpenCode Go API (chat completions and usage) and the VM exec. Not evidence of the real API.
const reviewer = (round: number): ToolContext => ({
  workId: 'work-go',
  executionId: 'execution-go',
  invocationId: `spec-execution-go-r${round}a1`,
  role: 'spec',
  environmentRef: 'environment-go',
  bootRef: 'boot-go',
  phaseId: `review-r${round}`,
});
const builder = (n: number): ToolContext => ({
  workId: 'work-go',
  executionId: `execution-go-${n}`,
  invocationId: `builder-go-${n}`,
  role: 'builder',
  environmentRef: 'environment-go',
  bootRef: `boot-go-${n}`,
  phaseId: 'p',
});
/** The bodies of the provider's 429: the plan's limit ran out, or the provider refused the call for its rate or capacity. */
const goUsageLimit = '{"error":{"type":"GoUsageLimitError","message":"Usage limit reached","metadata":{"limitName":"rolling"}}}';
const goUsageLimitEnveloped = '{"type":"error","error":{"type":"GoUsageLimitError","message":"Usage limit reached"}}';
const rateLimitExceeded = '{"error":{"type":"rate_limit_exceeded","message":"[rate_limit_exceeded] Rate limit exceeded. Please retry after a brief wait."}}';
const files: Record<string, string> = { '/artifacts/review/r1/index.json': '{"entries":[]}', '/artifacts/review/r2/index.json': '{"entries":[]}' };
const verdict = JSON.stringify({
  role: 'spec',
  conclusion: 'clean',
  coverage: { scope: 'broad', justification: 'Whole proposal.', examined: ['/artifacts/review/r1/index.json'] },
  findings: [],
  limitations: [],
});
const read = (path: string): Step => ({ toolCalls: [{ id: `call-${path.length}`, name: 'read', arguments: { path } }] });
const review = (round: number, extra: object = {}) => ({
  round,
  attempt: 1,
  handoffIndexSha256: 'e'.repeat(64),
  required: [`/artifacts/review/r${round}/index.json`],
  missing: [],
  ...extra,
});

/** A boot owner whose guest serves the review files, recording every command the guest was asked to run. */
async function guest(t: TestContext, context: ToolContext, commands: string[][]) {
  const f = await nativeOwner(context, {
    exec(argv) {
      commands.push([...argv]);
      const content = files[argv[5]!];
      return {
        async *output() {
          if (content) yield { stream: 'stdout' as const, data: Buffer.from(content) };
        },
        result: Promise.resolve({ exitCode: content ? 0 : 1 }),
      };
    },
  });
  t.after(() => f.close());
  return f;
}

/** One reviewer activation by import on opencode-go, in a worker directory of the installation. */
async function reviewerRound(t: TestContext, paths: { profile: string }, credentialFile: string, round: number, commands: string[][], extra: object = {}) {
  const f = await guest(t, reviewer(round), commands);
  const owner = ownerSecrets(f.root);
  const result = await createWorkerSession({
    profile: opencodeGoProfile(paths.profile, credentialFile),
    records: f.records,
    sandbox: createSandbox({ adapter: 'lambda', root: f.root, toolEndpoint: f.owner.endpoint }),
    oauth: owner.oauth,
  }).activate({
    context: reviewer(round),
    prompt: `Review round ${round} (ROUND-${round}-MARKER).`,
    signal: f.authority.signal,
    modelBudget: 'reviewer-v1',
    review: review(round, extra),
  });
  return { f, owner, result };
}

test(
  'a Reviewer on opencode-go sends its session header, stable in the conversation, and the reasoning format of the model; its second round continues the preserved session',
  { timeout: remainingMs() },
  async t => {
    const api = opencodeGoApi(t, [read('/artifacts/review/r1/index.json'), { text: verdict }, read('/artifacts/review/r2/index.json'), { text: verdict }]);
    const { root, credentialFile } = await opencodeGoInstallation(t);
    const { root: runtime } = await installation(t);
    // The reviewer workers of one boot owner's runtime directory, where a later round finds the earlier session.
    const worker = async (suffix: string) => {
      const profile = join(runtime, `w-${suffix}`, 'profile');
      await mkdir(join(profile, 'sessions'), { recursive: true, mode: 0o700 });
      await chmod(join(runtime, `w-${suffix}`), 0o700);
      return { profile };
    };
    const commands: string[][] = [];
    const first = await worker('aaaaaa');
    const one = await reviewerRound(t, first, credentialFile, 1, commands);
    assert.ok('opinion' in one.result && one.result.opinion);
    assert.equal(one.result.opinion.code, null, JSON.stringify(one.result.opinion));
    assert.deepEqual(one.result.opinion.model, { providerId: 'opencode-go', modelId: 'deepseek-v4.1-flash' });
    assert.deepEqual(one.owner.registered, [syntheticKey, syntheticKey], 'the key is registered with the boot owner and acknowledged before any request');
    const second = await worker('bbbbbb');
    const session = await prepareReviewerContinuation(runtime, second.profile, one.result.sessionFile!);
    assert.equal(session.mode, 'continued');
    const two = await reviewerRound(t, second, credentialFile, 2, commands, { session });
    assert.ok('opinion' in two.result && two.result.opinion);
    assert.deepEqual([two.result.opinion.session.mode, two.result.opinion.session.from], ['continued', one.result.sessionFile]);

    assert.equal(api.requests.length, 4);
    const sessions = new Set(api.requests.map(request => request.headers['x-opencode-session']));
    assert.equal(sessions.size, 1, 'one conversation, one session header, across both rounds');
    assert.match([...sessions][0] ?? '', /^[0-9a-z-]{8,}$/);
    assert.match(JSON.stringify(api.requests[2]!.body), /ROUND-1-MARKER/, 'the second round carries the first round: the session was continued');
    for (const { headers, body } of api.requests) {
      assert.equal(headers.authorization, `Bearer ${syntheticKey}`);
      assert.deepEqual([body.model, body.thinking, body.reasoning_effort, body.max_tokens], ['deepseek-v4.1-flash', { type: 'enabled' }, 'high', 384000]);
      assert.doesNotMatch(JSON.stringify(body), new RegExp(syntheticKey), 'the key travels only in the authorization header');
    }
    // The key reaches no log, transcript, record, session, result nor guest command: only the credential file holds it.
    for (const directory of [root, runtime, one.f.root, two.f.root])
      assert.deepEqual(await filesHolding(directory, syntheticKey, [credentialFile]), [], directory);
    assert.doesNotMatch(JSON.stringify([one.result, two.result]), new RegExp(syntheticKey));
    assert.ok(commands.length >= 2);
    assert.doesNotMatch(JSON.stringify(commands), new RegExp(syntheticKey));
  },
);

test(
  'a resubmission turn is charged to the attempt budget: a budget that runs out while asking for the Opinion again ends REVIEWER_BUDGET_EXHAUSTED',
  { timeout: remainingMs() },
  async t => {
    // Two requests of budget: the first turn, then the resubmission turn. A third one would exceed it.
    const api = opencodeGoApi(t, [{ text: 'The proposal looks fine to me.' }]);
    const { credentialFile } = await opencodeGoInstallation(t);
    const { worker } = await installation(t);
    const paths = await worker('boot-go', 'resubmit-budget');
    const f = await guest(t, reviewer(1), []);
    const bounded = await createWorkerSession({
      profile: opencodeGoProfile(paths.profile, credentialFile),
      records: f.records,
      sandbox: createSandbox({ adapter: 'lambda', root: f.root, toolEndpoint: f.owner.endpoint }),
      oauth: ownerSecrets(f.root).oauth,
    }).activate({
      context: reviewer(1),
      prompt: 'Review round 1.',
      signal: f.authority.signal,
      modelBudget: 'reviewer-v1',
      reviewerBudget: { requests: 2, tools: 160, deadlineMs: 30 * 60_000 },
      review: review(1),
    });
    assert.equal(api.requests.length, 2, 'the resubmission turn was a model request of the same session');
    assert.match(JSON.stringify(api.requests[1]!.body.messages), /not an Opinion in the required format/, 'the second request carried the resubmission');
    assert.ok('opinion' in bounded && bounded.opinion);
    assert.deepEqual([bounded.opinion.conclusion, bounded.opinion.code], ['cancelled', 'REVIEWER_BUDGET_EXHAUSTED']);
    assert.deepEqual(
      bounded.opinion.resubmissions?.map(item => item.code),
      ['format'],
      'the one request the session ran is recorded; the one the budget refused is not',
    );
  },
);

test(
  'a Reviewer whose key or subscription is refused, or whose request the API refuses for good, closes with the API message; a transient failure stays transient',
  { timeout: remainingMs() },
  async t => {
    const { credentialFile } = await opencodeGoInstallation(t);
    const { worker } = await installation(t);
    const cases: [number, string, string, string | null][] = [
      [401, '{"error":{"type":"authentication_error","message":"Invalid credential"}}', 'WORKER_CREDENTIAL_REFUSED', 'Invalid credential'],
      [
        403,
        '{"type":"error","error":{"type":"EntitlementError","message":"OpenCode Go subscription required."}}',
        'WORKER_CREDENTIAL_REFUSED',
        'OpenCode Go subscription required.',
      ],
      [
        400,
        '{"type":"error","error":{"type":"ModelError","message":"Model blocked by the privacy settings"}}',
        'WORKER_PROVIDER_REFUSED',
        'Model blocked by the privacy settings',
      ],
      [503, 'upstream unavailable', 'WORKER_PROVIDER_UNAVAILABLE', null],
    ];
    for (const [status, body, code, message] of cases) {
      const api = opencodeGoApi(t, [{ status, body }]);
      const { result } = await reviewerRound(t, await worker('boot-go', `c${status}`), credentialFile, 1, []);
      assert.ok('opinion' in result && result.opinion, String(status));
      assert.equal(result.opinion.code, code, String(status));
      assert.deepEqual(result.opinion.providerRefusal, message === null ? undefined : { status, message }, String(status));
      assert.equal(api.requests.length, 1, 'never retried inside the session');
      t.mock.restoreAll();
    }
  },
);

test(
  'a used-up quota closes the Reviewer with the latest reset among the meters the usage endpoint reports rate-limited, asked with the same key',
  { timeout: remainingMs() },
  async t => {
    const { credentialFile } = await opencodeGoInstallation(t);
    const { worker } = await installation(t);
    const usage = {
      usage: {
        rolling: { status: 'rate-limited', percent: 100, resetsAt: '2026-12-10T05:00:00Z' },
        weekly: { status: 'rate-limited', percent: 100, resetsAt: '2026-12-14T00:00:00.000Z' },
        monthly: { status: 'ok', percent: 40, resetsAt: '2027-01-01T00:00:00Z' },
      },
    };
    const api = opencodeGoApi(t, [{ status: 429, body: '{"error":{"type":"rate_limit","message":"Usage limit reached"}}' }], usage);
    const { result } = await reviewerRound(t, await worker('boot-go', 'quota1'), credentialFile, 1, []);
    assert.ok('opinion' in result && result.opinion);
    assert.deepEqual([result.opinion.code, result.opinion.quotaResetsAt], ['WORKER_HARNESS_QUOTA_LIMIT', '2026-12-14T00:00:00.000Z']);
    assert.deepEqual(
      api.usageRequests.map(headers => headers.authorization),
      [`Bearer ${syntheticKey}`],
    );
    t.mock.restoreAll();
    // The provider says the plan's limit ran out: without an answer of the usage endpoint it is still the quota, at the fixed interval.
    opencodeGoApi(t, [{ status: 429, body: goUsageLimit }]);
    const { result: unanswered } = await reviewerRound(t, await worker('boot-go', 'quota2'), credentialFile, 1, []);
    assert.ok('opinion' in unanswered && unanswered.opinion);
    assert.deepEqual([unanswered.opinion.code, unanswered.opinion.quotaResetsAt], ['WORKER_HARNESS_QUOTA_LIMIT', undefined]);
  },
);

test('a rate limit of the provider with quota left closes the Reviewer as a rate limit, never as a used-up quota', { timeout: remainingMs() }, async t => {
  const { credentialFile } = await opencodeGoInstallation(t);
  const { worker } = await installation(t);
  const api = opencodeGoApi(t, [{ status: 429, body: rateLimitExceeded }], { usage: { rolling: { status: 'ok', percent: 11 } } });
  const { result } = await reviewerRound(t, await worker('boot-go', 'rate1'), credentialFile, 1, []);
  assert.ok('opinion' in result && result.opinion);
  assert.deepEqual([result.opinion.code, result.opinion.quotaResetsAt], ['WORKER_HARNESS_RATE_LIMIT', undefined]);
  assert.equal(api.requests.length, 1, 'never retried inside the session');
});

/** A Builder activation by import on opencode-go, with its records under its worker directory. */
async function builderActivation(t: TestContext, paths: { directory: string; profile: string }, credentialFile: string, n: number, extra: object = {}) {
  const f = await nativeOwner(builder(n), {
    exec() {
      return { async *output() {}, result: Promise.resolve({ exitCode: 0 }) };
    },
  });
  t.after(() => f.close());
  const records = await createRecords({ root: join(paths.directory, 'records') });
  return createWorkerSession({
    profile: opencodeGoProfile(paths.profile, credentialFile, 'max'),
    records,
    sandbox: createSandbox({ adapter: 'lambda', root: f.root, toolEndpoint: f.owner.endpoint }),
    oauth: ownerSecrets(f.root).oauth,
    questions: { send: async () => ({ status: 'recorded' }), containsSecret: text => containsSecret(text, [syntheticKey]) },
  }).activate({
    context: builder(n),
    prompt: `Implement the Ticket (ACTIVATION-${n}).`,
    signal: f.authority.signal,
    skillPack: productionPack,
    modelBudget: 'builder-v1',
    ...extra,
  });
}
const ask: Step = { toolCalls: [{ id: 'ask-1', name: 'ask_user', arguments: { question: 'Which file name?', context: 'The Ticket names none.' } }] };

test('a Builder continuation reopens the preserved session with the opencode-go model and the same session header', { timeout: remainingMs() }, async t => {
  const api = opencodeGoApi(t, [ask, ask]);
  const { credentialFile } = await opencodeGoInstallation(t);
  const { root, worker } = await installation(t);
  const first = await worker('bootA', 'aaaa');
  const asked = await builderActivation(t, first, credentialFile, 1);
  assert.equal(asked.status, 'question');
  const launch = {
    context: { role: 'builder' },
    profile: { id: piProfileId, providerId: 'opencode-go', modelId: 'deepseek-v4.1-flash' },
    skillPack: productionPack,
  };
  const tools = 'sessionTools' in asked ? asked.sessionTools : [];
  const ref = (await observePreservedSession(root, first.sessions, asked.sessionFile, tools, launch))!;
  assert.ok(ref, 'the session is preserved');
  const copied = await copyPreservedSession(root, (await worker('bootB', 'bbbb')).sessions, ref, ref.format);
  const continued = await builderActivation(t, await worker('bootB', 'bbbb'), credentialFile, 2, { continuedSession: copied });
  assert.equal(continued.status, 'question');
  assert.equal(api.requests.length, 2);
  assert.match(JSON.stringify(api.requests[1]!.body), /ACTIVATION-1/, 'the continuation carries the first conversation');
  assert.equal(api.requests[0]!.headers['x-opencode-session'], api.requests[1]!.headers['x-opencode-session']);
  assert.deepEqual(
    api.requests.map(request => [request.body.model, request.body.reasoning_effort]),
    [
      ['deepseek-v4.1-flash', 'max'],
      ['deepseek-v4.1-flash', 'max'],
    ],
  );
});

test(
  'a Builder whose key is refused, whose request the API refuses for good or whose quota ran out ends with that failure and the API message, never as transient',
  { timeout: remainingMs() },
  async t => {
    const { credentialFile } = await opencodeGoInstallation(t);
    const { worker } = await installation(t);
    const usage = { usage: { rolling: { status: 'rate-limited', resetsAt: '2026-12-10T05:00:00Z' } } };
    const left = { usage: { rolling: { status: 'ok', percent: 11 } } };
    const refusal = (status: number, message: string) => ({ kind: 'provider-refusal', status, message });
    // The usage endpoint shows a meter rate-limited, except for the unknown model, whose refusal it does not explain.
    const cases: [number, string, object, object][] = [
      [401, '{"error":{"message":"Invalid credential"}}', usage, { harnessFailure: 'credential-refused', cause: refusal(401, 'Invalid credential') }],
      [404, '{"error":{"message":"Unknown model"}}', left, { harnessFailure: 'provider-refused', cause: refusal(404, 'Unknown model') }],
      [429, goUsageLimit, usage, { harnessFailure: 'quota-limit', quotaResetsAt: '2026-12-10T05:00:00.000Z', cause: refusal(429, 'Usage limit reached') }],
    ];
    for (const [status, body, meters, expected] of cases) {
      opencodeGoApi(t, [{ status, body }], meters);
      const result = (await builderActivation(t, await worker(`boot-${status}`, `b${status}`), credentialFile, status)) as Record<string, unknown>;
      assert.equal(result.status, 'interrupted', String(status));
      const { harnessFailure, quotaResetsAt, cause, providerUnavailable } = result;
      assert.deepEqual({ harnessFailure, cause, ...(quotaResetsAt ? { quotaResetsAt } : {}) }, expected, String(status));
      assert.equal(providerUnavailable, undefined, String(status));
      t.mock.restoreAll();
    }
  },
);

test(
  "a Builder's 429 is a used-up quota when the body says the plan's limit ran out or a meter is rate-limited, else a rate limit, whatever the usage endpoint failed",
  { timeout: remainingMs() },
  async t => {
    const { credentialFile } = await opencodeGoInstallation(t);
    const { worker } = await installation(t);
    const exhausted = { usage: { rolling: { status: 'ok', percent: 11 }, weekly: { status: 'rate-limited', resetsAt: '2026-12-21T00:00:00Z' } } };
    const left = { usage: { rolling: { status: 'ok', percent: 11 }, weekly: { status: 'ok', percent: 30 }, monthly: { status: 'ok', percent: 64 } } };
    const message = 'Rate limit exceeded. Please retry after a brief wait.';
    const cases: [string, string, object | undefined, string, string | undefined][] = [
      ['GoUsageLimitError, meter rate-limited', goUsageLimit, exhausted, 'quota-limit', '2026-12-21T00:00:00.000Z'],
      ['GoUsageLimitError, usage endpoint failed', goUsageLimit, undefined, 'quota-limit', undefined],
      ['enveloped GoUsageLimitError, usage endpoint failed', goUsageLimitEnveloped, undefined, 'quota-limit', undefined],
      ['no GoUsageLimitError, meter rate-limited', rateLimitExceeded, exhausted, 'quota-limit', '2026-12-21T00:00:00.000Z'],
      ['no GoUsageLimitError, no meter rate-limited', rateLimitExceeded, left, 'rate-limit', undefined],
      ['no GoUsageLimitError, usage endpoint failed (404)', rateLimitExceeded, undefined, 'rate-limit', undefined],
      ['no GoUsageLimitError, usage endpoint answered an invalid body', rateLimitExceeded, { meters: [] }, 'rate-limit', undefined],
    ];
    let n = 500;
    for (const [label, body, usage, expected, resetsAt] of cases) {
      const api = opencodeGoApi(t, [{ status: 429, body }], usage);
      const result = (await builderActivation(t, await worker(`boot-r${n}`, `r${n}`), credentialFile, n++)) as Record<string, unknown>;
      assert.equal(result.status, 'interrupted', label);
      assert.deepEqual([result.harnessFailure, result.quotaResetsAt], [expected, resetsAt], label);
      if (expected === 'rate-limit')
        assert.deepEqual(result.cause, { kind: 'provider-refusal', status: 429, message: `[rate_limit_exceeded] ${message}` }, label);
      assert.deepEqual([api.requests.length, api.usageRequests.length], [1, 1], `${label}: the session ends at the 429, and the usage endpoint is asked once`);
      t.mock.restoreAll();
    }
  },
);

test("the activation's budget bounds an opencode-go session, and its usage is recorded under the opencode-go model", { timeout: remainingMs() }, async t => {
  opencodeGoApi(t, [read('/artifacts/review/r1/index.json'), { text: verdict }]);
  const { credentialFile } = await opencodeGoInstallation(t);
  const { worker } = await installation(t);
  // One request of budget: the second one closes the session as the reviewer's own budget end, as on the OAuth profile.
  const reviewerBudget = { requests: 1, tools: 160, deadlineMs: 30 * 60_000 };
  const { result } = await reviewerRound(t, await worker('boot-go', 'budget'), credentialFile, 1, []);
  assert.ok('opinion' in result && result.opinion);
  t.mock.restoreAll();
  opencodeGoApi(t, [read('/artifacts/review/r1/index.json'), { text: verdict }]);
  const paths = await worker('boot-go', 'budget2');
  const f = await guest(t, reviewer(1), []);
  const bounded = await createWorkerSession({
    profile: opencodeGoProfile(paths.profile, credentialFile),
    records: f.records,
    sandbox: createSandbox({ adapter: 'lambda', root: f.root, toolEndpoint: f.owner.endpoint }),
    oauth: ownerSecrets(f.root).oauth,
  }).activate({ context: reviewer(1), prompt: 'Review round 1.', signal: f.authority.signal, modelBudget: 'reviewer-v1', reviewerBudget, review: review(1) });
  assert.ok('opinion' in bounded && bounded.opinion);
  assert.equal(bounded.opinion.code, 'REVIEWER_BUDGET_EXHAUSTED');
  // The usage of the completed session (`factory usage` reads it): each answer under the opencode-go model.
  const usage = sessionUsage('pi', await readFile(result.sessionFile!), 'unused');
  assert.equal(usage.state, 'read');
  if (usage.state !== 'read') return;
  assert.ok(usage.entries.length >= 2);
  for (const entry of usage.entries) assert.deepEqual([entry.provider, entry.model, entry.outcome], ['opencode-go', 'deepseek-v4.1-flash', 'ok']);
});

test(
  "a used-up quota's renewal is the one that frees every exhausted meter: a meter without a reliable reset leaves it unknown, and a failed usage query keeps the plan's own signal",
  { timeout: remainingMs() },
  async t => {
    const { credentialFile } = await opencodeGoInstallation(t);
    const { worker } = await installation(t);
    const meter = (resetsAt?: string) => ({ status: 'rate-limited', ...(resetsAt === undefined ? {} : { resetsAt }) });
    const cases: [string, object | undefined, string | undefined][] = [
      [
        'two meters, the later one frees both',
        { usage: { rolling: meter('2026-12-10T05:00:00Z'), weekly: meter('2026-12-14T00:00:00Z') } },
        '2026-12-14T00:00:00.000Z',
      ],
      ['an exhausted meter gives no reset', { usage: { rolling: meter('2026-12-10T05:00:00Z'), weekly: meter() } }, undefined],
      ['an exhausted meter gives an invalid reset', { usage: { rolling: meter('2026-12-10T05:00:00Z'), monthly: meter('soon') } }, undefined],
      ['the usage query failed', undefined, undefined],
    ];
    let n = 700;
    for (const [label, usage, resetsAt] of cases) {
      opencodeGoApi(t, [{ status: 429, body: goUsageLimit }], usage);
      const result = (await builderActivation(t, await worker(`boot-m${n}`, `m${n}`), credentialFile, n++)) as Record<string, unknown>;
      assert.deepEqual([result.harnessFailure, result.quotaResetsAt], ['quota-limit', resetsAt], label);
      assert.deepEqual(result.cause, { kind: 'provider-refusal', status: 429, message: 'Usage limit reached' }, `${label}: the provider's own evidence stays`);
      t.mock.restoreAll();
    }
  },
);

// The 402 of a plan whose limit is used up, as the Builders of #1234 and #1236 met it (19/12, ~11:51 UTC): the message below under the status
// 402 instead of 429, with the plan's own error type, in the envelope of the other fixtures. The Pi delivers it as `402: {"type":...}`.
const planUsedUp402 =
  '{"type":"error","error":{"type":"GoUsageLimitError","message":"Your OpenCode Go limit is used up. Use balance is on, but the workspace balance is empty. Add balance to continue."}}';

test(
  "a 4xx that is not a refused key is a used-up quota when the plan's own error type says it or a meter is rate-limited, whatever the status; no failure is a lack of credits",
  { timeout: remainingMs() },
  async t => {
    const { credentialFile } = await opencodeGoInstallation(t);
    const { worker } = await installation(t);
    const exhausted = {
      usage: { rolling: { status: 'rate-limited', resetsAt: '2026-12-10T05:00:00Z' }, weekly: { status: 'rate-limited', resetsAt: '2026-12-14T00:00:00Z' } },
    };
    const left = { usage: { rolling: { status: 'ok', percent: 11 } } };
    const generic402 = '{"error":{"message":"Payment required"}}';
    const cases: [string, number, string, object | undefined, string, string | undefined][] = [
      ['the plan used up (402), its meters rate-limited', 402, planUsedUp402, exhausted, 'quota-limit', '2026-12-14T00:00:00.000Z'],
      ['the plan used up (402), the usage query failed', 402, planUsedUp402, undefined, 'quota-limit', undefined],
      ['a generic 402, a meter rate-limited', 402, generic402, exhausted, 'quota-limit', '2026-12-14T00:00:00.000Z'],
      ['a generic 402, no meter rate-limited', 402, generic402, left, 'provider-refused', undefined],
      ['a generic 402, the usage query failed', 402, generic402, undefined, 'provider-refused', undefined],
      [
        'a type that says credits, which the provider is not known to send',
        402,
        '{"error":{"type":"CreditsError","message":"x"}}',
        left,
        'provider-refused',
        undefined,
      ],
      ['an unknown model (404) with a meter rate-limited', 404, '{"error":{"message":"Unknown model"}}', exhausted, 'quota-limit', '2026-12-14T00:00:00.000Z'],
    ];
    const codes = { 'quota-limit': 'WORKER_HARNESS_QUOTA_LIMIT', 'provider-refused': 'WORKER_PROVIDER_REFUSED' } as const;
    let n = 800;
    for (const [label, status, body, usage, expected, resetsAt] of cases) {
      const api = opencodeGoApi(t, [{ status, body }], usage);
      const built = (await builderActivation(t, await worker(`boot-p${n}`, `p${n}`), credentialFile, n)) as Record<string, unknown>;
      assert.deepEqual([built.harnessFailure, built.quotaResetsAt, built.providerUnavailable], [expected, resetsAt, undefined], label);
      assert.deepEqual([api.requests.length, api.usageRequests.length], [1, 1], `${label}: the session ends at the failure, the usage endpoint is asked once`);
      t.mock.restoreAll();
      opencodeGoApi(t, [{ status, body }], usage);
      const { result } = await reviewerRound(t, await worker(`boot-p${n}`, `q${n++}`), credentialFile, 1, []);
      assert.ok('opinion' in result && result.opinion, label);
      assert.deepEqual([result.opinion.code, result.opinion.quotaResetsAt], [codes[expected as keyof typeof codes], resetsAt], label);
      t.mock.restoreAll();
    }
  },
);

test('a refused key stays refused and an unavailable provider stays unavailable: the usage endpoint is not asked', { timeout: remainingMs() }, async t => {
  const { credentialFile } = await opencodeGoInstallation(t);
  const { worker } = await installation(t);
  const exhausted = { usage: { rolling: { status: 'rate-limited', resetsAt: '2026-12-10T05:00:00Z' } } };
  const cases: [number, string, string | null, string | null][] = [
    [401, '{"error":{"type":"AuthError","message":"Invalid API key."}}', 'credential-refused', 'WORKER_CREDENTIAL_REFUSED'],
    [403, planUsedUp402, 'credential-refused', 'WORKER_CREDENTIAL_REFUSED'],
    [500, 'upstream failed', null, 'WORKER_PROVIDER_UNAVAILABLE'],
  ];
  let n = 900;
  for (const [status, body, builderClass, reviewerCode] of cases) {
    const api = opencodeGoApi(t, [{ status, body }], exhausted);
    const built = (await builderActivation(t, await worker(`boot-k${n}`, `k${n}`), credentialFile, n)) as Record<string, unknown>;
    assert.deepEqual([built.harnessFailure ?? null, built.providerUnavailable ?? null], [builderClass, builderClass ? null : true], String(status));
    assert.equal(api.usageRequests.length, 0, String(status));
    t.mock.restoreAll();
    opencodeGoApi(t, [{ status, body }], exhausted);
    const { result } = await reviewerRound(t, await worker(`boot-k${n}`, `q${n++}`), credentialFile, 1, []);
    assert.ok('opinion' in result && result.opinion, String(status));
    assert.equal(result.opinion.code, reviewerCode, String(status));
    t.mock.restoreAll();
  }
});
