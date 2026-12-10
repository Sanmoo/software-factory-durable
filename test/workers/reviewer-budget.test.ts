import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ModelRuntime, ToolDefinition } from '#factory-pi';
import { budgetFor, invocationBudget, qualifySession, reviewerBudget } from '../../src/workers/oauth-qualification.js';

// Ticket 51 (pilot 35, #126): the Spec reviewer of a medium change exhausted `reviewer-v1` (24 requests) three times and the Execution was held
// REVIEWER_RETRY_LIMIT. Operator decision 2026-11-19: 48 requests, 160 tool calls and 30 minutes, fixed, recorded in the release.

test('ticket 51: reviewer-v1 is 48 requests, 160 tool calls and a 30-minute request bound; only Standards/Spec get it', () => {
  assert.deepEqual([reviewerBudget.requests, reviewerBudget.tools, reviewerBudget.deadlineMs], [48, 160, 30 * 60 * 1000]);
  for (const role of ['standards', 'spec']) assert.equal(budgetFor(role, 'reviewer-v1'), reviewerBudget);
  assert.notEqual(budgetFor('builder', 'reviewer-v1'), reviewerBudget, 'never applied to a role it was not made for');
  assert.ok(Object.isFrozen(reviewerBudget), 'the release values never change; a repository override is a new limits object');
});

test('ticket 51: the 48th request and the 160th tool call run; the next one closes the qualification', async () => {
  const model = { provider: 'openai', id: 'gpt-6-luna', api: 'openai-responses' };
  const runtime = { streamSimple: () => ({ push() {}, end() {} }) } as unknown as ModelRuntime;
  let aborted = 0;
  qualifySession(
    runtime,
    new AbortController().signal,
    () => true,
    () => {
      aborted++;
    },
    reviewerBudget,
  );
  const request = () => runtime.streamSimple(model as never, { messages: [] } as never, {});
  for (let i = 0; i < 48; i++) request();
  assert.throws(request, /WORKER_QUALIFICATION_CLOSED/);
  assert.equal(aborted, 1);

  const tools = qualifySession(
    { streamSimple: () => ({ push() {}, end() {} }) } as unknown as ModelRuntime,
    new AbortController().signal,
    () => true,
    () => {},
    reviewerBudget,
  );
  const read = tools.tool({ name: 'read', execute: async () => ({ content: [], details: undefined }) } as unknown as ToolDefinition);
  for (let i = 0; i < 160; i++) await read.execute(`c${i}`, { path: '/workspace/a' } as never, undefined, undefined, undefined as never);
  await assert.rejects(read.execute('c160', { path: '/workspace/a' } as never, undefined, undefined, undefined as never), /WORKER_QUALIFICATION_CLOSED/);
});

test('the reviewer bash counts in the same tool-call budget as its read', async () => {
  const tools = qualifySession(
    { streamSimple: () => ({ push() {}, end() {} }) } as unknown as ModelRuntime,
    new AbortController().signal,
    () => true,
    () => {},
    reviewerBudget,
  );
  const read = tools.tool({ name: 'read', execute: async () => ({ content: [], details: undefined }) } as unknown as ToolDefinition);
  const bash = tools.tool({ name: 'bash', execute: async () => ({ content: [], details: undefined }) } as unknown as ToolDefinition);
  for (let i = 0; i < 80; i++) await read.execute(`r${i}`, { path: '/workspace/a' } as never, undefined, undefined, undefined as never);
  for (let i = 0; i < 80; i++) await bash.execute(`b${i}`, { command: 'rg a' } as never, undefined, undefined, undefined as never);
  await assert.rejects(bash.execute('b80', { command: 'rg a' } as never, undefined, undefined, undefined as never), /WORKER_QUALIFICATION_CLOSED/);
});

test('a repository override of reviewer-v1 replaces requests, tool calls and request timeout of Standards/Spec, up to 8x', () => {
  const limits = budgetFor('spec', 'reviewer-v1', { requests: 384, tools: 1280, deadlineMs: 240 * 60_000 });
  assert.deepEqual([limits.requests, limits.tools, limits.deadlineMs, limits.toolBytes], [384, 1280, 240 * 60_000, reviewerBudget.toolBytes]);
  assert.equal(budgetFor('standards', 'reviewer-v1', { requests: 1, tools: 1, deadlineMs: 60_000 }).requests, 1, 'lowering is allowed');
  for (const bad of [
    { requests: 385, tools: 160, deadlineMs: 1_800_000 },
    { requests: 48, tools: 1281, deadlineMs: 1_800_000 },
    { requests: 48, tools: 160, deadlineMs: 241 * 60_000 },
    { requests: 0, tools: 160, deadlineMs: 1_800_000 },
  ])
    assert.throws(() => budgetFor('spec', 'reviewer-v1', bad), /WORKER_BUDGET_INVALID/, JSON.stringify(bad));
  assert.throws(() => budgetFor('builder', 'reviewer-v1', { requests: 10, tools: 10, deadlineMs: 60_000 }), /WORKER_BUDGET_INVALID/, 'reviewers only');
  assert.throws(() => budgetFor('spec', undefined, { requests: 10, tools: 10, deadlineMs: 60_000 }), /WORKER_BUDGET_INVALID/, 'reviewer-v1 only');
});

test('a reviewer with an adjusted budget runs to its adjusted request and tool-call counts, and the next one closes it', async () => {
  const model = { provider: 'openai', id: 'gpt-6-luna', api: 'openai-responses' };
  const limits = budgetFor('standards', 'reviewer-v1', { requests: 60, tools: 200, deadlineMs: 30 * 60_000 });
  const runtime = { streamSimple: () => ({ push() {}, end() {} }) } as unknown as ModelRuntime;
  const requests = qualifySession(
    runtime,
    new AbortController().signal,
    () => true,
    () => {},
    limits,
  );
  const request = () => runtime.streamSimple(model as never, { messages: [] } as never, {});
  for (let i = 0; i < 60; i++) request();
  assert.throws(request, /WORKER_QUALIFICATION_CLOSED/);
  assert.equal(requests.exhausted(), 'requests');

  const tools = qualifySession(
    { streamSimple: () => ({ push() {}, end() {} }) } as unknown as ModelRuntime,
    new AbortController().signal,
    () => true,
    () => {},
    limits,
  );
  const read = tools.tool({ name: 'read', execute: async () => ({ content: [], details: undefined }) } as unknown as ToolDefinition);
  for (let i = 0; i < 200; i++) await read.execute(`c${i}`, { path: '/workspace/a' } as never, undefined, undefined, undefined as never);
  await assert.rejects(read.execute('c200', { path: '/workspace/a' } as never, undefined, undefined, undefined as never), /WORKER_QUALIFICATION_CLOSED/);
  assert.equal(tools.exhausted(), 'tools');
});

test('an activation gets the override of its own role, and an override of the other role refuses it', () => {
  const override = { requests: 60, tools: 200, deadlineMs: 30 * 60_000 };
  const spec = { context: { role: 'spec' }, modelBudget: 'reviewer-v1' };
  assert.equal(invocationBudget({ ...spec, reviewerBudget: override }).requests, 60);
  assert.equal(invocationBudget(spec), reviewerBudget, 'none recorded: the release reviewer-v1');
  assert.throws(() => invocationBudget({ ...spec, builderBudget: override }), /WORKER_BUDGET_INVALID/);
  assert.throws(() => invocationBudget({ context: { role: 'builder' }, modelBudget: 'builder-v1', reviewerBudget: override }), /WORKER_BUDGET_INVALID/);
});
