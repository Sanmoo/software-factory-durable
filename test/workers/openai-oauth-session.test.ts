import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createSandbox, type ToolContext } from '../../src/sandbox/index.js';
import { piProfileId } from '../../src/contracts/index.js';
import { createRecords } from '../../src/records/index.js';
import { productionSkillPack } from '../../src/workers/index.js';
import { nativeOwner } from '../sandbox/native-owner.fixture.js';
import { attemptShell } from './claude-code-investigation.fixture.js';
import { createWorkerSession } from './pi-session.fixture.js';
import { installation } from './session-continuation.fixture.js';
import { ownerSecrets } from './opencode-go-api.fixture.js';
import { remainingMs } from '../runner/budget.js';

// The OAuth path of the release: native Pi SDK sessions with `gpt-6-luna` on the OpenAI Responses API and the login of the installation's
// credential file; doubled ONLY the provider's HTTP answer. What the session says of a failed request is its public result.
const productionPack = productionSkillPack().id;
const accessToken = 'synthetic-chatgpt-access-token-0123456789';
const refreshToken = 'synthetic-chatgpt-refresh-token-0123456789';

const builder = (n: number): ToolContext => ({
  workId: 'work-oa',
  executionId: `execution-oa-${n}`,
  invocationId: `builder-oa-${n}`,
  role: 'builder',
  environmentRef: 'environment-oa',
  bootRef: `boot-oa-${n}`,
  phaseId: 'p',
});
const reviewer = (n: number): ToolContext => ({ ...builder(n), invocationId: `spec-execution-oa-${n}-r1a1`, role: 'spec', phaseId: 'review-r1' });

/** An installation with the ChatGPT login of the Factory (valid for an hour, so the session never refreshes it) and its worker trees. */
async function login(t: TestContext) {
  const { root, worker } = await installation(t);
  await mkdir(join(root, 'environments'), { mode: 0o700 });
  await mkdir(join(root, 'credentials'), { mode: 0o700 });
  const credential = {
    type: 'oauth',
    access: accessToken,
    refresh: refreshToken,
    expires: Date.now() + 3600_000,
    clientId: 'synthetic-client',
    scopes: ['chatgpt.tokens.use.direct'],
  };
  await writeFile(join(root, 'credentials', 'chatgpt.json'), JSON.stringify({ openai: credential }), { mode: 0o600 });
  await chmod(join(root, 'credentials', 'chatgpt.json'), 0o600);
  return { root, worker };
}
const profile = (directory: string) => ({
  id: piProfileId,
  directory,
  systemPrompt: 'Factory OAuth fixture. No personal resources.',
  auth: 'factory-oauth' as const,
  providerId: 'openai' as const,
  modelId: 'gpt-6-luna' as const,
  api: 'openai-responses' as const,
});

type Answer = { status: number; body: string } | { events: object[] } | { throws: Error };
/** The provider's HTTP boundary: every request to the Responses API gets the same scripted answer, and is counted. */
function provider(t: TestContext, answer: Answer) {
  const seen: { url: string; authorization: string | null }[] = [];
  const original = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.startsWith('http://127.0.0.1:')) return original(input, init);
    assert.match(url, /^https:\/\/api\.openai\.com\/v1\/responses/);
    seen.push({ url, authorization: new Headers(input instanceof Request ? input.headers : init?.headers).get('authorization') });
    if ('throws' in answer) throw answer.throws;
    if ('events' in answer)
      return new Response(answer.events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } });
    return new Response(answer.body, { status: answer.status, headers: { 'content-type': 'application/json' } });
  });
  return seen;
}
const failure = (status: number, error: object): Answer => ({ status, body: JSON.stringify({ error }) });

async function builderActivation(t: TestContext, login_: Awaited<ReturnType<typeof login>>, n: number) {
  const paths = await login_.worker('boot-oa', `b${n}`);
  const f = await nativeOwner(builder(n), { exec: () => ({ async *output() {}, result: Promise.resolve({ exitCode: 0 }) }) });
  t.after(() => f.close());
  const records = await createRecords({ root: join(paths.directory, 'records') });
  const owner = ownerSecrets(login_.root);
  const result = await createWorkerSession({
    profile: profile(paths.profile),
    records,
    sandbox: createSandbox({ adapter: 'lambda', root: f.root, toolEndpoint: f.owner.endpoint }),
    oauth: owner.oauth,
  }).activate({
    context: builder(n),
    prompt: `Implement the Ticket (ACTIVATION-${n}).`,
    signal: f.authority.signal,
    skillPack: productionPack,
    modelBudget: 'builder-v1',
  });
  return { result: result as Record<string, unknown>, registered: owner.registered };
}

async function reviewerActivation(t: TestContext, login_: Awaited<ReturnType<typeof login>>, n: number) {
  const paths = await login_.worker('boot-oa', `r${n}`);
  const context = reviewer(n);
  const f = await nativeOwner(context, { exec: () => ({ async *output() {}, result: Promise.resolve({ exitCode: 1 }) }) });
  t.after(() => f.close());
  const result = await createWorkerSession({
    profile: profile(paths.profile),
    records: f.records,
    sandbox: createSandbox({ adapter: 'lambda', root: f.root, toolEndpoint: f.owner.endpoint }),
    oauth: ownerSecrets(login_.root).oauth,
  }).activate({
    context,
    prompt: 'Review round 1.',
    signal: f.authority.signal,
    modelBudget: 'reviewer-v1',
    review: { round: 1, attempt: 1, handoffIndexSha256: 'e'.repeat(64), required: ['/artifacts/review/r1/index.json'], missing: [] },
  });
  assert.ok('opinion' in result && result.opinion);
  return result.opinion;
}

test(
  'a failed request on the OAuth path reaches the Builder result as the class the provider gave, with its reset and no raw message',
  { timeout: remainingMs() },
  async t => {
    const access = await login(t);
    const reset = Math.floor(Date.now() / 1000) + 3 * 3600;
    const cases: [string, Answer, Record<string, unknown>][] = [
      [
        'the subscription shared with other apps',
        failure(429, { type: 'usage_limit_reached', code: 'subscription_sharing_usage_limit_exceeded', message: 'Org org-123 used it up', resets_at: reset }),
        { harnessFailure: 'quota-limit', quotaResetsAt: new Date(reset * 1000).toISOString() },
      ],
      [
        "a workspace member's individual limit, with no reset",
        failure(429, { code: 'subscription_sharing_workplace_individual_usage_limit_exceeded', message: 'Org org-123 used it up' }),
        { harnessFailure: 'quota-limit' },
      ],
      [
        'an explicit insufficient balance',
        failure(429, { type: 'insufficient_quota', code: 'insufficient_quota', message: 'Org org-123 has no balance' }),
        { harnessFailure: 'credits-exhausted' },
      ],
      ['a rate limit', failure(429, { code: 'rate_limit_exceeded', message: 'Org org-123 is too fast' }), { harnessFailure: 'rate-limit' }],
      ['a bare 429', { status: 429, body: 'Too many requests' }, { harnessFailure: 'rate-limit' }],
      [
        'a refused login',
        failure(401, { code: 'invalid_api_key', message: 'Incorrect token' }),
        { harnessFailure: 'credential-refused', cause: { kind: 'provider-refusal', status: 401, message: 'Incorrect token' } },
      ],
      [
        'a generic 402',
        failure(402, { message: 'Payment required' }),
        { harnessFailure: 'provider-refused', cause: { kind: 'provider-refusal', status: 402, message: 'Payment required' } },
      ],
      ['an unavailable provider', failure(503, { message: 'overloaded' }), { providerUnavailable: true }],
      ['a transport that failed', { throws: new TypeError('fetch failed') }, { providerUnavailable: true }],
      [
        'a failure no class explains',
        { events: [{ type: 'response.incomplete', response: { status: 'incomplete', incomplete_details: { reason: 'content_filter' } } }] },
        {},
      ],
    ];
    let n = 1;
    for (const [label, answer, expected] of cases) {
      const seen = provider(t, answer);
      const { result, registered } = await builderActivation(t, access, n++);
      assert.equal(result.status, 'interrupted', label);
      const { harnessFailure, quotaResetsAt, cause, providerUnavailable } = result;
      assert.deepEqual(
        { harnessFailure, quotaResetsAt, cause, providerUnavailable },
        { harnessFailure: undefined, quotaResetsAt: undefined, cause: undefined, providerUnavailable: undefined, ...expected },
        label,
      );
      assert.equal(seen.length, 1, `${label}: the session ends at the failure and nothing is repeated`);
      assert.equal(seen[0]!.authorization, `Bearer ${accessToken}`, label);
      assert.ok(registered.includes(accessToken), 'the token was registered as a secret before the request');
      assert.doesNotMatch(JSON.stringify(result), /org-123|synthetic-chatgpt/, `${label}: no raw message, key or token in the result`);
      assert.doesNotMatch(await readFile(String(result.sessionFile), 'utf8'), /org-123|synthetic-chatgpt/, `${label}: nor in the preserved session`);
      t.mock.restoreAll();
    }
  },
);

test('a failed request on the OAuth path closes the Reviewer with the code of its class, the reset and no raw message', { timeout: remainingMs() }, async t => {
  const access = await login(t);
  const reset = Math.floor(Date.now() / 1000) + 3 * 3600;
  const cases: [string, Answer, string, string | undefined][] = [
    [
      'quota',
      failure(429, { code: 'subscription_sharing_usage_limit_exceeded', resets_at: reset }),
      'WORKER_HARNESS_QUOTA_LIMIT',
      new Date(reset * 1000).toISOString(),
    ],
    ['credits', failure(429, { code: 'insufficient_quota', message: 'Org org-123 has no balance' }), 'WORKER_HARNESS_CREDITS_EXHAUSTED', undefined],
    ['rate', failure(429, { code: 'rate_limit_exceeded' }), 'WORKER_HARNESS_RATE_LIMIT', undefined],
    ['login', failure(401, { message: 'Incorrect token' }), 'WORKER_CREDENTIAL_REFUSED', undefined],
    ['model', failure(404, { code: 'model_not_found', message: 'No such model' }), 'WORKER_MODEL_NOT_FOUND', undefined],
    ['unavailable', failure(502, { message: 'bad gateway' }), 'WORKER_PROVIDER_UNAVAILABLE', undefined],
    ['unknown', { events: [] }, 'WORKER_PROVIDER_UNAVAILABLE', undefined],
    [
      'ambiguous',
      { events: [{ type: 'response.incomplete', response: { status: 'incomplete', incomplete_details: { reason: 'content_filter' } } }] },
      'REVIEWER_INTERRUPTED',
      undefined,
    ],
  ];
  let n = 1;
  for (const [label, answer, code, quotaResetsAt] of cases) {
    provider(t, answer);
    const opinion = await reviewerActivation(t, access, n++);
    assert.deepEqual([opinion.code, opinion.quotaResetsAt], [code, quotaResetsAt], label);
    assert.doesNotMatch(JSON.stringify(opinion), /org-123|synthetic-chatgpt/, `${label}: no raw message, key or token in the opinion`);
    t.mock.restoreAll();
  }
});

// The investigations of the Triager and the Retrospector run the same OAuth profile, in an attempt whose agent reports how its session ended
// over the attempt's channel to the Host: the evidence of the failure must cross it (its strict schema refused any field it did not name).
const investigationCases: [string, Answer, Record<string, unknown>][] = [
  [
    'an individual limit with a reset',
    failure(429, { code: 'subscription_sharing_workplace_individual_usage_limit_exceeded', resets_in_seconds: 7200 }),
    { closedBy: 'provider', harnessFailure: 'quota-limit', reset: true },
  ],
  [
    'no credits',
    failure(429, { code: 'insufficient_quota', message: 'Org org-123 has no balance' }),
    { closedBy: 'provider', harnessFailure: 'credits-exhausted' },
  ],
  ['a rate limit', failure(429, { code: 'rate_limit_exceeded' }), { closedBy: 'provider', harnessFailure: 'rate-limit' }],
  ['an unavailable provider', failure(503, {}), { closedBy: 'provider' }],
  [
    'a failure no class explains',
    { events: [{ type: 'response.incomplete', response: { status: 'incomplete', incomplete_details: { reason: 'content_filter' } } }] },
    { closedBy: null },
  ],
];
const evidenceOf = (completion: Record<string, unknown>) => ({
  status: completion.status,
  closedBy: completion.closedBy,
  harnessFailure: completion.harnessFailure,
  reset:
    completion.quotaResetsAt === null
      ? undefined
      : typeof completion.quotaResetsAt === 'string' && Date.parse(completion.quotaResetsAt) > Date.now()
        ? true
        : completion.quotaResetsAt,
});
const expectedEvidence = (expected: Record<string, unknown>) => ({
  status: 'interrupted',
  closedBy: null,
  harnessFailure: null,
  reset: undefined,
  ...expected,
});

test('a Triager whose request failed reports the class of its provider over the attempt channel, and no raw message', { timeout: remainingMs() }, async t => {
  const access = await login(t);
  for (const [label, answer, expected] of investigationCases) {
    provider(t, answer);
    const { createTriager, runTriagerAgent } = await import('../../src/workers/index.js');
    const temporary = join(access.root, `tmp-${label.length}`);
    await mkdir(temporary, { mode: 0o700 });
    const triager = createTriager({
      root: access.root,
      skillPack: productionPack,
      profile: {
        id: piProfileId,
        systemPrompt: 'Triager OAuth fixture.',
        auth: 'factory-oauth',
        providerId: 'openai',
        modelId: 'gpt-6-luna',
        api: 'openai-responses',
      },
      agent: bootstrap => ({ executable: process.execPath, argv: [bootstrap], env: {} }),
    });
    const activation = await triager.activate({
      attempt: `t${label.length}aaaa-1`,
      activation: {
        ticket: 'acme/project#7\nTitle: Total errado',
        origin: 'GitHub issue acme/project#7',
        candidateRepositories: '- acme/project (default branch `main`)',
        openBlockers: 'None observed.',
        builderReach: 'The repository and its issues.',
        remainingInvestigationTime: '15 minutes',
      },
      host: { requestClone: async () => assert.fail('no clone'), conclude: async () => assert.fail('no verdict') },
    });
    await runTriagerAgent(activation.agent.argv[0]!, { signal: new AbortController().signal, shell: async () => attemptShell(temporary) });
    const completion = (await activation.completed) as Record<string, unknown>;
    assert.deepEqual(evidenceOf(completion), expectedEvidence(expected), label);
    assert.doesNotMatch(JSON.stringify(completion), /org-123|synthetic-chatgpt/, label);
    await activation.close();
    t.mock.restoreAll();
  }
});

test(
  'a Retrospector whose request failed reports the class of its provider over the attempt channel, and no raw message',
  { timeout: remainingMs() },
  async t => {
    const access = await login(t);
    for (const [label, answer, expected] of investigationCases) {
      provider(t, answer);
      const { createRetrospector, runRetrospectorAgent } = await import('../../src/workers/index.js');
      const temporary = join(access.root, `tmp-${label.length}`);
      await mkdir(temporary, { mode: 0o700 });
      const retrospector = createRetrospector({
        root: access.root,
        skillPack: productionPack,
        profile: {
          id: piProfileId,
          systemPrompt: 'Retrospector OAuth fixture.',
          auth: 'factory-oauth',
          providerId: 'openai',
          modelId: 'gpt-6-luna',
          api: 'openai-responses',
        },
        agent: bootstrap => ({ executable: process.execPath, argv: [bootstrap], env: {} }),
      });
      const attempt = `r${label.length}aaaa-1`;
      const started = await retrospector.start({ attempt });
      const activation = await retrospector.activate({
        attempt,
        activation: {
          index: 'One index per handed Work: w-1.md (acme/project#7).',
          memory: 'No memory of earlier Retros.',
          repository: 'acme/project is cloned at /clone.',
          outputs: 'On: `repository` and `factory`.',
          investigatedWorks: 'Up to 5 Works may be investigated.',
          remainingInvestigationTime: '60 minutes',
        },
        host: { conclude: async () => assert.fail('no result') },
      });
      await runRetrospectorAgent(started.agent.argv[0]!, { signal: new AbortController().signal, shell: async () => attemptShell(temporary) });
      const completion = (await activation.completed) as Record<string, unknown>;
      assert.deepEqual(evidenceOf(completion), expectedEvidence(expected), label);
      assert.doesNotMatch(JSON.stringify(completion), /org-123|synthetic-chatgpt/, label);
      await activation.close();
      t.mock.restoreAll();
    }
  },
);
