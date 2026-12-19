import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ModelRuntime } from '#factory-pi';
import { openaiFailureOf, type ProviderFailure } from '../../src/workers/provider-failure.js';

// What the Pi really delivers of a failed request of the OpenAI Responses path the release uses (`gpt-6-luna` through the ChatGPT login):
// the provider's answer is scripted at the HTTP boundary, the Pi's own stream runs, and the message it reports is what the worker classifies.
const now = Date.parse('2026-12-10T12:00:00Z');
const inTwoHours = Math.floor(now / 1000) + 2 * 3600;

async function piMessage(t: TestContext, answer: { status: number; body: string } | { events: object[] } | { throws: Error }): Promise<string | undefined> {
  const directory = await mkdtemp(join(tmpdir(), 'openai-failure-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const runtime = await ModelRuntime.create({
    authPath: join(directory, 'auth.json'),
    modelsPath: null,
    modelsStorePath: join(directory, 'models-store.json'),
    allowModelNetwork: false,
    refreshOnCreate: false,
  });
  const model = runtime.getModel('openai', 'gpt-6-luna');
  assert.ok(model && model.api === 'openai-responses');
  await runtime.setRuntimeApiKey('openai', 'synthetic-chatgpt-token');
  const requests: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
    requests.push(input instanceof Request ? input.url : String(input));
    if ('throws' in answer) throw answer.throws;
    if ('events' in answer)
      return new Response(answer.events.map(event => `event: x\ndata: ${JSON.stringify(event)}\n\n`).join(''), {
        headers: { 'content-type': 'text/event-stream' },
      });
    return new Response(answer.body, { status: answer.status, headers: { 'content-type': 'application/json', 'retry-after': '30' } });
  });
  const stream = runtime.streamSimple(model, { messages: [{ role: 'user', content: 'hello', timestamp: 1 }] }, {});
  let last: { type: string; error?: { stopReason: string; errorMessage?: string } } | undefined;
  for await (const event of stream) last = event as typeof last;
  assert.equal(last?.type, 'error');
  assert.equal(requests.length, 1, 'the Pi never repeats the request');
  return last.error?.errorMessage;
}
const http = (status: number, error: object) => ({ status, body: JSON.stringify({ error }) });
const classified = async (t: TestContext, answer: Parameters<typeof piMessage>[1]) => openaiFailureOf(await piMessage(t, answer), now);

test('the individual and shared limits of the subscription are a used-up quota, with the reset the body gives when reliable', async t => {
  const shared = await classified(
    t,
    http(429, { type: 'usage_limit_reached', code: 'subscription_sharing_usage_limit_exceeded', message: 'Used up', resets_at: inTwoHours }),
  );
  assert.deepEqual(shared, { kind: 'quota-limit', status: 429, resetsAt: new Date(inTwoHours * 1000).toISOString() });
  const individual = await classified(t, http(429, { code: 'subscription_sharing_workplace_individual_usage_limit_exceeded', resets_in_seconds: 5400 }));
  assert.deepEqual(individual, { kind: 'quota-limit', status: 429, resetsAt: new Date(now + 5400_000).toISOString() });
  // The plan's own limit; a body whose only field is the code (the Pi then carries the whole body in the message and repeats the status).
  assert.deepEqual(await classified(t, http(429, { type: 'usage_limit_reached' })), { kind: 'quota-limit', status: 429 });
  assert.deepEqual(await classified(t, { status: 429, body: '{"error":{"code":"subscription_sharing_usage_limit_exceeded"}}' }), {
    kind: 'quota-limit',
    status: 429,
  });
});

test('a reset that is not reliable is not kept: past, absurdly far, in another unit or not a number', async t => {
  const code = 'subscription_sharing_usage_limit_exceeded';
  for (const resets of [
    { resets_at: Math.floor(now / 1000) - 60 },
    { resets_at: inTwoHours * 1000 },
    { resets_at: 'tomorrow' },
    { resets_in_seconds: 90 * 86_400 },
    { resets_in_seconds: -5 },
    {},
  ])
    assert.deepEqual(await classified(t, http(429, { code, ...resets })), { kind: 'quota-limit', status: 429 }, JSON.stringify(resets));
});

test('only the explicit insufficient balance is a lack of credits: a bare 429, a generic message, a 402 and a failed login are not', async t => {
  assert.deepEqual(await classified(t, http(429, { type: 'insufficient_quota', code: 'insufficient_quota', message: 'You exceeded your current quota' })), {
    kind: 'credits-exhausted',
    status: 429,
  });
  const notCredits: [string, Parameters<typeof piMessage>[1], ProviderFailure['kind']][] = [
    ['a 429 with no code', http(429, { message: 'You exceeded your current quota, please check your plan and billing details.' }), 'rate-limit'],
    ['a 429 with an unknown code', http(429, { code: 'something_new', message: 'Insufficient balance' }), 'rate-limit'],
    ['a 429 whose body is text', { status: 429, body: 'insufficient_quota' }, 'rate-limit'],
    ['a generic 402', http(402, { message: 'Payment required' }), 'provider-refused'],
    ['a refused login', http(401, { code: 'invalid_api_key', message: 'Incorrect API key' }), 'credential-refused'],
    ['a forbidden account', http(403, { message: 'Forbidden' }), 'credential-refused'],
  ];
  for (const [label, answer, kind] of notCredits) assert.equal((await classified(t, answer)).kind, kind, label);
});

test('a rate limit, an unavailability and an unknown failure are told apart, and the last one authorizes nothing', async t => {
  assert.deepEqual(await classified(t, http(429, { type: 'tokens', code: 'rate_limit_exceeded', message: 'Rate limit reached. Please try again in 6s.' })), {
    kind: 'rate-limit',
    status: 429,
  });
  for (const answer of [
    http(500, { type: 'server_error' }),
    http(503, { message: 'overloaded' }),
    { status: 408, body: 'timeout' },
    { throws: new TypeError('fetch failed') },
  ])
    assert.deepEqual(await classified(t, answer), { kind: 'unavailable' }, JSON.stringify(answer));
  assert.deepEqual(
    await classified(t, { events: [{ type: 'response.incomplete', response: { status: 'incomplete', incomplete_details: { reason: 'content_filter' } } }] }),
    {
      kind: 'ambiguous',
    },
  );
  assert.deepEqual(await classified(t, { events: [] }), { kind: 'unavailable' }, 'a stream that ended with no terminal event is a cut transport');
  assert.equal(
    (await classified(t, { events: [{ type: 'error', code: 'insufficient_quota', message: 'You exceeded your current quota' }] })).kind,
    'ambiguous',
    'a code the Pi does not carry is not guessed',
  );
});

test('a failed response of an open stream is classified by its code, and a refusal keeps its status and a bounded message of the body', async t => {
  const failed = (code: string) => ({
    events: [{ type: 'response.failed', response: { status: 'failed', error: { code, message: 'prose that is never read' } } }],
  });
  assert.deepEqual(await classified(t, failed('insufficient_quota')), { kind: 'credits-exhausted', status: null });
  assert.deepEqual(await classified(t, failed('usage_limit_reached')), { kind: 'quota-limit', status: null });
  assert.deepEqual(await classified(t, failed('rate_limit_exceeded')), { kind: 'rate-limit', status: null });
  assert.deepEqual(await classified(t, failed('server_error')), { kind: 'unavailable' });
  assert.deepEqual(await classified(t, failed('invalid_prompt')), { kind: 'ambiguous' });
  assert.deepEqual(await classified(t, http(404, { code: 'model_not_found', message: 'The model does not exist' })), {
    kind: 'model-not-found',
    status: 404,
    message: 'The model does not exist',
  });
  const refused = await classified(t, http(400, { message: 'x'.repeat(2000) }));
  assert.equal(refused.kind, 'provider-refused');
  assert.equal('message' in refused ? refused.message?.length : 0, 512);
});

test('a body the Pi cut at its bound still gives the code it shows, and a message that only says it is not a code', () => {
  const cut = `OpenAI API error (429): {"message":"${'x'.repeat(4000)}... [truncated 9 chars]","code":"subscription_sharing_usage_limit_exceeded"}`;
  assert.equal(openaiFailureOf(cut, now).kind, 'quota-limit');
  assert.deepEqual(openaiFailureOf('OpenAI API error (429): {"message":"You have reached your usage limit"', now), { kind: 'rate-limit', status: 429 });
  assert.deepEqual(openaiFailureOf('You have hit your ChatGPT usage limit (plus plan). Try again in ~5 min.', now), { kind: 'ambiguous' });
  assert.deepEqual(openaiFailureOf(undefined, now), { kind: 'ambiguous' });
  assert.deepEqual(openaiFailureOf('WORKER_SESSION_CLOSED_BY_HOST', now), { kind: 'ambiguous' });
});
