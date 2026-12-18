import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ModelRuntime } from '#factory-pi';
import {
  builderBudget,
  invocationBudget,
  oauthQualification,
  promptWithinLimits,
  qualifySession,
  reviewerBudget,
  triagerBudget,
} from '../../src/workers/oauth-qualification.js';
import { composeOpinion } from '../../src/workers/review.js';

// Ticket 57 (pilot 2, #126): the Spec reviewer sessions ended `aborted`/WORKER_QUALIFICATION_CLOSED at their 49th model request (the Host's
// own 48-request `reviewer-v1` count), and Control only saw REVIEWER_INTERRUPTED. The Builder's failed request was recorded nowhere as such.
// The worker now says WHY a qualified session closed (a Host fact, never a model claim).

const model = { provider: 'openai', id: 'gpt-6-luna', api: 'openai-responses' };
type Pushed = { type: string; error?: { stopReason: string; errorMessage?: string }; message?: { stopReason: string; errorMessage?: string } };
/** A runtime whose native stream records what the qualification wrapper pushes on (the session listener's view). */
function runtime() {
  const pushed: Pushed[] = [];
  const value = {
    streamSimple: () => ({
      push(event: Pushed) {
        pushed.push(event);
      },
      end() {},
    }),
  } as unknown as ModelRuntime;
  return { value, pushed };
}
const failedMessage = (stopReason: 'error' | 'aborted') => ({
  role: 'assistant',
  content: [],
  api: 'openai-responses',
  provider: 'openai',
  model: 'gpt-6-luna',
  usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
  stopReason,
  errorMessage: 'raw provider text',
  timestamp: 1,
});

test('ticket 57: a request that failed without a Host abort is a provider failure; a Host abort or a budget close is not', () => {
  const failing = runtime();
  const gate = qualifySession(
    failing.value,
    new AbortController().signal,
    () => true,
    () => {},
    reviewerBudget,
  );
  const stream = failing.value.streamSimple(model as never, { messages: [] } as never, {}) as unknown as { push(event: unknown): void };
  assert.equal(gate.providerFailed(), false);
  stream.push({ type: 'error', reason: 'error', error: failedMessage('error') });
  assert.deepEqual([gate.failed(), gate.providerFailed(), gate.exhausted()], [true, true, null]);
  assert.deepEqual(
    [failing.pushed[0]!.error!.stopReason, failing.pushed[0]!.error!.errorMessage],
    ['error', 'WORKER_PROVIDER_UNAVAILABLE'],
    'raw provider text never leaves',
  );

  // The Host aborted the session (Execution stop, owner channel lost): the stream ends `aborted`; that is not the provider's failure.
  const host = new AbortController();
  const aborted = runtime();
  const stopped = qualifySession(
    aborted.value,
    host.signal,
    () => true,
    () => {},
    reviewerBudget,
  );
  const live = aborted.value.streamSimple(model as never, { messages: [] } as never, {}) as unknown as { push(event: unknown): void };
  host.abort();
  live.push({ type: 'error', reason: 'aborted', error: failedMessage('aborted') });
  assert.deepEqual([stopped.failed(), stopped.providerFailed()], [true, false]);
  // Ticket 60: the session label of a Host abort is its own closed code, never the provider's.
  assert.deepEqual([aborted.pushed[0]!.error!.stopReason, aborted.pushed[0]!.error!.errorMessage], ['error', 'WORKER_SESSION_CLOSED_BY_HOST']);

  // Its own request budget (the pilot's reviewer case): the 49th request closes, never a provider failure.
  const counted = runtime();
  const budget = qualifySession(
    counted.value,
    new AbortController().signal,
    () => true,
    () => {},
    reviewerBudget,
  );
  for (let i = 0; i < reviewerBudget.requests; i++) counted.value.streamSimple(model as never, { messages: [] } as never, {});
  assert.throws(() => counted.value.streamSimple(model as never, { messages: [] } as never, {}), /WORKER_QUALIFICATION_CLOSED/);
  assert.deepEqual([budget.exhausted(), budget.providerFailed()], ['requests', false]);
});

test('ticket 57: an interrupted reviewer opinion names its cause: own budget, provider failure, or a plain interruption', () => {
  const opinion = (closedBy?: 'requests' | 'tools' | 'provider') =>
    composeOpinion({
      role: 'spec',
      invocationId: 'spec-x',
      status: 'interrupted',
      finalText: null,
      sessionFile: null,
      review: { round: 2, attempt: 1, handoffIndexSha256: 'e'.repeat(64), required: [], missing: [] },
      model: { providerId: 'openai', modelId: 'gpt-6-luna' },
      profile: { id: 'p', modelBudget: 'reviewer-v1' },
      host: { reads: 48, failedReads: [], requiredNotFullyRead: [] },
      ...(closedBy ? { closedBy } : {}),
    });
  assert.deepEqual([opinion('requests').conclusion, opinion('requests').code], ['cancelled', 'REVIEWER_BUDGET_EXHAUSTED']);
  assert.deepEqual([opinion('tools').conclusion, opinion('tools').code], ['cancelled', 'REVIEWER_BUDGET_EXHAUSTED']);
  assert.deepEqual([opinion('provider').conclusion, opinion('provider').code], ['failure', 'WORKER_PROVIDER_UNAVAILABLE']);
  assert.deepEqual([opinion().conclusion, opinion().code], ['cancelled', 'REVIEWER_INTERRUPTED']);
});

// #109: the SDK `bash` returns `structuredContent.output` with the full output (up to 1 MiB) besides the truncated text the model sees; it
// never enters the session or the model context, so measuring it closed every Builder whose `go test` printed more than 256 KiB.
test('#109: a tool result whose full output exceeds toolBytes keeps the session; one whose model content exceeds it names the limit', async () => {
  const run = async (content: string, structured: string) => {
    const gate = qualifySession(
      runtime().value,
      new AbortController().signal,
      () => true,
      () => {},
      builderBudget,
    );
    const tool = gate.tool({
      name: 'bash',
      execute: async () => ({ content: [{ type: 'text', text: content }], details: undefined, structuredContent: { output: structured } }),
    } as never);
    const result = await tool.execute('call', { command: 'go test ./e2e' }, undefined, undefined, undefined as never).then(
      value => value as { content: unknown; structuredContent?: unknown },
      (error: Error) => error,
    );
    return { gate, result };
  };
  const big = 'x'.repeat(builderBudget.toolBytes + 1);
  const kept = await run('truncated tail', big);
  assert.ok(!(kept.result instanceof Error));
  assert.deepEqual(kept.result.content, [{ type: 'text', text: 'truncated tail' }]);
  assert.equal(kept.result.structuredContent, undefined, 'the full output stays only in the host spill file');
  assert.deepEqual([kept.gate.failed(), kept.gate.limit()], [false, null]);

  const refused = await run(big, 'x');
  assert.match(String(refused.result), /WORKER_QUALIFICATION_CLOSED/);
  assert.deepEqual([refused.gate.failed(), refused.gate.limit(), refused.gate.exhausted()], [true, 'tool-bytes', null]);
});

test('#109: a context or provider stream above its byte limit names that limit', async () => {
  const context = runtime();
  const gate = qualifySession(
    context.value,
    new AbortController().signal,
    () => true,
    () => {},
    triagerBudget,
  );
  assert.throws(
    () => context.value.streamSimple(model as never, { messages: ['x'.repeat(triagerBudget.contextBytes)] } as never, {}),
    /WORKER_QUALIFICATION_CLOSED/,
  );
  assert.equal(gate.limit(), 'context');

  let onEvent: ((data: unknown) => Promise<void>) | undefined;
  const provider = {
    streamSimple: (_m: unknown, _c: unknown, options: { onProviderStreamEvent(data: unknown): Promise<void> }) => {
      onEvent = options.onProviderStreamEvent;
      return { push() {}, end() {} };
    },
  } as unknown as ModelRuntime;
  const streamed = qualifySession(
    provider,
    new AbortController().signal,
    () => true,
    () => {},
    builderBudget,
  );
  provider.streamSimple(model as never, { messages: [] } as never, {});
  await assert.rejects(onEvent!('x'.repeat(builderBudget.providerBytes)), /WORKER_QUALIFICATION_CLOSED/);
  assert.equal(streamed.limit(), 'provider-bytes');
});

test('the provider byte limit measures one response: small responses summing above it keep the session open, one response above it closes it', async () => {
  const events: ((data: unknown) => Promise<void>)[] = [];
  const provider = {
    streamSimple: (_m: unknown, _c: unknown, options: { onProviderStreamEvent(data: unknown): Promise<void> }) => {
      events.push(options.onProviderStreamEvent);
      return { push() {}, end() {} };
    },
  } as unknown as ModelRuntime;
  const session = qualifySession(
    provider,
    new AbortController().signal,
    () => true,
    () => {},
    builderBudget,
  );
  const chunk = 'x'.repeat(builderBudget.providerBytes / 16);
  const requests = 40;
  assert.ok(requests < builderBudget.requests);
  for (let request = 0; request < requests; request++) {
    provider.streamSimple(model as never, { messages: [] } as never, {});
    await events.at(-1)!(chunk);
  }
  assert.deepEqual([session.failed(), session.limit()], [false, null], 'the sum of the responses is no limit of the session');

  provider.streamSimple(model as never, { messages: [] } as never, {});
  for (let event = 0; event < 15; event++) await events.at(-1)!(chunk);
  await assert.rejects(events.at(-1)!(chunk), /WORKER_QUALIFICATION_CLOSED/);
  assert.deepEqual([session.failed(), session.limit()], [true, 'provider-bytes']);
});

/** A runtime whose native stream records the request options and what the wrapper pushes on. */
function recording() {
  const options: Record<string, unknown>[] = [];
  const pushed: Pushed[] = [];
  const value = {
    streamSimple: (_model: unknown, _context: unknown, given: Record<string, unknown>) => {
      options.push(given);
      return {
        push(event: Pushed) {
          pushed.push(event);
        },
        end() {},
      };
    },
  } as unknown as ModelRuntime;
  return { value, options, pushed };
}
const open = (r: ReturnType<typeof recording>) =>
  r.value.streamSimple(model as never, { messages: [] } as never, { sessionId: 's' }) as unknown as { push(event: unknown): void };
const answered = { ...failedMessage('error'), stopReason: 'stop', errorMessage: undefined };

test('the Builder context is bounded by the Pi compaction, not a byte count; requests use the short prompt cache keyed by the session', () => {
  for (const budget of [builderBudget, reviewerBudget]) {
    const r = recording();
    const gate = qualifySession(
      r.value,
      new AbortController().signal,
      () => true,
      () => {},
      budget,
    );
    r.value.streamSimple(model as never, { messages: ['x'.repeat(8 * 1024 * 1024)] } as never, { sessionId: 's' });
    assert.deepEqual([gate.failed(), gate.limit()], [false, null]);
    assert.deepEqual([r.options[0]!.cacheRetention, r.options[0]!.sessionId], ['short', 's']);
  }
});

test('a context-window refusal reaches the Pi so it compacts and retries; the session closes on it only when it ends there', () => {
  const r = recording();
  const gate = qualifySession(
    r.value,
    new AbortController().signal,
    () => true,
    () => {},
    builderBudget,
  );
  const refused = { ...failedMessage('error'), errorMessage: 'Your input exceeds the context window of this model. raw provider text' };
  open(r).push({ type: 'error', reason: 'error', error: refused });
  assert.equal(r.pushed[0]!.error!.errorMessage, 'Your input exceeds the context window of this model.', 'fixed text, never the raw one');
  assert.doesNotThrow(() => gate.check(), 'the compaction request is allowed');
  open(r).push({ type: 'done', reason: 'stop', message: answered });
  assert.deepEqual([gate.failed(), gate.limit(), gate.providerFailed()], [false, null, false], 'recovered by the Pi');
  open(r).push({ type: 'error', reason: 'error', error: refused });
  assert.deepEqual([gate.failed(), gate.limit(), gate.providerFailed()], [true, 'context', false], 'the session ended on it');
});

test('tool arguments above toolBytes close the session naming that limit, before the tool runs', async () => {
  const gate = qualifySession(
    runtime().value,
    new AbortController().signal,
    () => true,
    () => {},
    oauthQualification,
  );
  let ran = 0;
  const tool = gate.tool({
    name: 'read',
    execute: async () => {
      ran++;
      return { content: [], details: undefined };
    },
  } as never);
  const result = await tool.execute('call', { path: 'x'.repeat(oauthQualification.toolBytes) }, undefined, undefined, undefined as never).then(
    () => null,
    (error: Error) => error,
  );
  assert.match(String(result), /WORKER_QUALIFICATION_CLOSED/);
  assert.equal(ran, 0);
  assert.deepEqual([gate.failed(), gate.limit(), gate.exhausted()], [true, 'tool-bytes', null]);
});

test('an OAuth prompt fits its bound in UTF-8 bytes, not characters', () => {
  assert.equal(oauthQualification.promptBytes, 4096);
  assert.equal(promptWithinLimits('x'.repeat(4096), oauthQualification), true);
  assert.equal(promptWithinLimits('x'.repeat(4097), oauthQualification), false);
  assert.equal(promptWithinLimits('π'.repeat(2048), oauthQualification), true, '4096 bytes');
  assert.equal(promptWithinLimits('π'.repeat(2049), oauthQualification), false, '2049 characters, 4098 bytes');
});

test('the Builder qualification holds no byte bound on its prompt, even with a repository override, while the Reviewer keeps its own', () => {
  // What closes a qualified session before auth is `promptWithinLimits(invocation.prompt, invocationBudget(invocation))`.
  const builder = invocationBudget({ context: { role: 'builder' }, modelBudget: 'builder-v1' });
  assert.equal(builder.promptBytes, Number.POSITIVE_INFINITY);
  assert.equal(promptWithinLimits('x'.repeat(200_000), builder), true);
  const overridden = invocationBudget({
    context: { role: 'builder' },
    modelBudget: 'builder-v1',
    builderBudget: { requests: 10, tools: 10, deadlineMs: 60_000 },
  });
  assert.equal(overridden.promptBytes, Number.POSITIVE_INFINITY, 'a repository override never carries a prompt bound');
  // The Reviewer keeps the bound of its own prompt, which no longer carries the context of the round.
  assert.equal(promptWithinLimits('x'.repeat(16384), invocationBudget({ context: { role: 'standards' }, modelBudget: 'reviewer-v1' })), true);
  assert.equal(promptWithinLimits('x'.repeat(16385), invocationBudget({ context: { role: 'standards' }, modelBudget: 'reviewer-v1' })), false);
});
