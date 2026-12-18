import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { chmod, mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createSandbox, type ToolContext } from '../../src/sandbox/index.js';
import { copyPreservedSession, observePreservedSession, prepareReviewerContinuation } from '../../src/platform/host/index.js';
import { piProfileId } from '../../src/contracts/index.js';
import { createRecords } from '../../src/records/index.js';
import { sessionUsage } from '../../src/workers/harness/index.js';
import { providerMessageLimit } from '../../src/workers/opencode-go.js';
import { containsSecret } from '../../src/workers/secret-scan.js';
import { nativeOwner } from '../sandbox/native-owner.fixture.js';
import { createWorkerSession } from './pi-session.fixture.js';
import { installation } from './session-continuation.fixture.js';
import { filesHolding, opencodeGoApi, opencodeGoInstallation, opencodeGoProfile, ownerSecrets, syntheticKey, type Step } from './opencode-go-api.fixture.js';
import { remainingMs } from '../runner/budget.js';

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
    assert.deepEqual(result.opinion.usageQuery, { kind: 'exhausted', resetsAt: '2026-12-14T00:00:00.000Z' });
    assert.deepEqual(result.opinion.providerRefusal, { status: 429, message: 'Usage limit reached' });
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
    assert.deepEqual(unanswered.opinion.usageQuery, { kind: 'failed', reason: 'status 404' });
    assert.deepEqual(unanswered.opinion.providerRefusal, { status: 429, message: 'Usage limit reached' });
  },
);

test('a rate limit of the provider with quota left closes the Reviewer as a rate limit, never as a used-up quota', { timeout: remainingMs() }, async t => {
  const { credentialFile } = await opencodeGoInstallation(t);
  const { worker } = await installation(t);
  const api = opencodeGoApi(t, [{ status: 429, body: rateLimitExceeded }], { usage: { rolling: { status: 'ok', percent: 11 } } });
  const { result } = await reviewerRound(t, await worker('boot-go', 'rate1'), credentialFile, 1, []);
  assert.ok('opinion' in result && result.opinion);
  assert.deepEqual([result.opinion.code, result.opinion.quotaResetsAt], ['WORKER_HARNESS_RATE_LIMIT', undefined]);
  assert.deepEqual(result.opinion.usageQuery, { kind: 'not-exhausted' });
  assert.deepEqual(result.opinion.providerRefusal, {
    status: 429,
    message: '[rate_limit_exceeded] Rate limit exceeded. Please retry after a brief wait.',
  });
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
    skillPack: 'factory-skills-v4',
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
    skillPack: 'factory-skills-v4',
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
    const refusal = (status: number, message: string) => ({ kind: 'provider-refusal', status, message });
    const cases: [number, string, object][] = [
      [401, '{"error":{"message":"Invalid credential"}}', { harnessFailure: 'credential-refused', cause: refusal(401, 'Invalid credential') }],
      [404, '{"error":{"message":"Unknown model"}}', { harnessFailure: 'provider-refused', cause: refusal(404, 'Unknown model') }],
      [
        429,
        goUsageLimit,
        {
          harnessFailure: 'quota-limit',
          quotaResetsAt: '2026-12-10T05:00:00.000Z',
          cause: refusal(429, 'Usage limit reached'),
          usageQuery: { kind: 'exhausted', resetsAt: '2026-12-10T05:00:00.000Z' },
        },
      ],
    ];
    for (const [status, body, expected] of cases) {
      opencodeGoApi(t, [{ status, body }], usage);
      const result = (await builderActivation(t, await worker(`boot-${status}`, `b${status}`), credentialFile, status)) as Record<string, unknown>;
      assert.equal(result.status, 'interrupted', String(status));
      const { harnessFailure, quotaResetsAt, cause, usageQuery, providerUnavailable } = result;
      assert.deepEqual({ harnessFailure, cause, ...(quotaResetsAt ? { quotaResetsAt } : {}), ...(usageQuery ? { usageQuery } : {}) }, expected, String(status));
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
    const failed = (reason: string) => ({ kind: 'failed', reason });
    const cases: [string, string, object | undefined, string, string | undefined, object][] = [
      [
        'GoUsageLimitError, meter rate-limited',
        goUsageLimit,
        exhausted,
        'quota-limit',
        '2026-12-21T00:00:00.000Z',
        { kind: 'exhausted', resetsAt: '2026-12-21T00:00:00.000Z' },
      ],
      ['GoUsageLimitError, usage endpoint failed', goUsageLimit, undefined, 'quota-limit', undefined, failed('status 404')],
      ['enveloped GoUsageLimitError, usage endpoint failed', goUsageLimitEnveloped, undefined, 'quota-limit', undefined, failed('status 404')],
      [
        'no GoUsageLimitError, meter rate-limited',
        rateLimitExceeded,
        exhausted,
        'quota-limit',
        '2026-12-21T00:00:00.000Z',
        { kind: 'exhausted', resetsAt: '2026-12-21T00:00:00.000Z' },
      ],
      ['no GoUsageLimitError, no meter rate-limited', rateLimitExceeded, left, 'rate-limit', undefined, { kind: 'not-exhausted' }],
      ['no GoUsageLimitError, usage endpoint failed (404)', rateLimitExceeded, undefined, 'rate-limit', undefined, failed('status 404')],
      ['no GoUsageLimitError, usage endpoint answered an invalid body', rateLimitExceeded, { meters: [] }, 'rate-limit', undefined, failed('invalid body')],
    ];
    let n = 500;
    for (const [label, body, usage, expected, resetsAt, usageQuery] of cases) {
      const api = opencodeGoApi(t, [{ status: 429, body }], usage);
      const result = (await builderActivation(t, await worker(`boot-r${n}`, `r${n}`), credentialFile, n++)) as Record<string, unknown>;
      assert.equal(result.status, 'interrupted', label);
      assert.deepEqual([result.harnessFailure, result.quotaResetsAt, result.usageQuery], [expected, resetsAt, usageQuery], label);
      if (expected === 'rate-limit')
        assert.deepEqual(result.cause, { kind: 'provider-refusal', status: 429, message: `[rate_limit_exceeded] ${message}` }, label);
      assert.deepEqual([api.requests.length, api.usageRequests.length], [1, 1], `${label}: the session ends at the 429, and the usage endpoint is asked once`);
      t.mock.restoreAll();
    }
  },
);

test('a provider message reaches the result and the opinion filtered of the key and cut at providerMessageLimit', { timeout: remainingMs() }, async t => {
  const { credentialFile } = await opencodeGoInstallation(t);
  const { worker } = await installation(t);
  const long = `${'x'.repeat(providerMessageLimit - 5)}${syntheticKey} ${'y'.repeat(200)}`;
  const body = JSON.stringify({ error: { type: 'rate_limit_exceeded', message: long } });
  opencodeGoApi(t, [{ status: 429, body }], { usage: { rolling: { status: 'ok', percent: 11 } } });
  const result = (await builderActivation(t, await worker('boot-msg', 'msg1'), credentialFile, 701)) as Record<string, unknown>;
  const cause = result.cause as { kind?: string; message?: string };
  assert.equal(cause.kind, 'provider-refusal');
  assert.ok(cause.message && cause.message.length <= providerMessageLimit, String(cause.message?.length));
  assert.doesNotMatch(cause.message!, new RegExp(syntheticKey));
  assert.match(cause.message!, /█/);
  t.mock.restoreAll();
  opencodeGoApi(t, [{ status: 429, body }], { usage: { rolling: { status: 'ok', percent: 11 } } });
  const { result: refused } = await reviewerRound(t, await worker('boot-msg', 'msg2'), credentialFile, 1, []);
  assert.ok('opinion' in refused && refused.opinion);
  const message = refused.opinion.providerRefusal?.message ?? '';
  assert.ok(message.length <= providerMessageLimit, String(message.length));
  assert.doesNotMatch(message, new RegExp(syntheticKey));
  assert.match(message, /█/);
});

test(
  "a Builder's 429 carries the wait its response asked for: retry-after in seconds or as an HTTP date, retry-after-ms first, none without them",
  { timeout: remainingMs() },
  async t => {
    const { credentialFile } = await opencodeGoInstallation(t);
    const { worker } = await installation(t);
    const exhausted = { usage: { weekly: { status: 'rate-limited', resetsAt: '2026-12-21T00:00:00Z' } } };
    const left = { usage: { rolling: { status: 'ok', percent: 11 } } };
    const aheadMs = 600_000;
    let dateMs = 0;
    const cases: [string, string, object, () => Record<string, string>, string, string | undefined, [number, number] | undefined][] = [
      ['quota, retry-after in seconds', goUsageLimit, exhausted, () => ({ 'retry-after': '120' }), 'quota-limit', '2026-12-21T00:00:00.000Z', [120, 120]],
      ['rate, retry-after in seconds', rateLimitExceeded, left, () => ({ 'retry-after': '30' }), 'rate-limit', undefined, [30, 30]],
      [
        'retry-after-ms before retry-after',
        rateLimitExceeded,
        left,
        () => ({ 'retry-after-ms': '1500', 'retry-after': '99' }),
        'rate-limit',
        undefined,
        [2, 2],
      ],
      [
        'retry-after as an HTTP date',
        goUsageLimit,
        left,
        () => {
          const date = new Date(Date.now() + aheadMs).toUTCString();
          dateMs = Date.parse(date);
          return { 'retry-after': date };
        },
        'quota-limit',
        undefined,
        [595, 600],
      ],
      ['no header', rateLimitExceeded, left, () => ({}), 'rate-limit', undefined, undefined],
    ];
    let n = 600;
    for (const [label, body, usage, headers, expected, resetsAt, waited] of cases) {
      const requestHeaders = headers();
      const before = Date.now();
      opencodeGoApi(t, [{ status: 429, body, headers: requestHeaders }], usage);
      const result = (await builderActivation(t, await worker(`boot-ra${n}`, `ra${n}`), credentialFile, n++)) as Record<string, unknown>;
      const after = Date.now();
      assert.deepEqual([result.status, result.harnessFailure, result.quotaResetsAt], ['interrupted', expected, resetsAt], label);
      const seconds = result.retryAfterSeconds as number | undefined;
      if (waited === undefined) assert.equal(seconds, undefined, label);
      else if (label === 'retry-after as an HTTP date') {
        const least = Math.ceil((dateMs - after) / 1000);
        const most = Math.ceil((dateMs - before) / 1000);
        assert.ok(seconds !== undefined && seconds >= least && seconds <= most, `${label}: ${seconds} not in [${least}, ${most}]`);
      } else assert.ok(seconds !== undefined && seconds >= waited[0] && seconds <= waited[1], `${label}: ${seconds}`);
      t.mock.restoreAll();
    }
  },
);

test("a Reviewer's 429 carries the wait its response asked for in its opinion", { timeout: remainingMs() }, async t => {
  const { credentialFile } = await opencodeGoInstallation(t);
  const { worker } = await installation(t);
  opencodeGoApi(t, [{ status: 429, body: rateLimitExceeded, headers: { 'retry-after': '45' } }], { usage: { rolling: { status: 'ok', percent: 11 } } });
  const { result } = await reviewerRound(t, await worker('boot-go', 'rate-after'), credentialFile, 1, []);
  assert.ok('opinion' in result && result.opinion);
  assert.deepEqual([result.opinion.code, result.opinion.retryAfterSeconds], ['WORKER_HARNESS_RATE_LIMIT', 45]);
});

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
