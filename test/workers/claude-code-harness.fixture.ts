import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { mock, type TestContext } from 'node:test';
import type { Options, SDKAssistantMessageError, SDKMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { createSandbox, type ToolContext } from '../../src/sandbox/index.js';
import { skillPackGuestFiles } from '../../src/workers/skill-pack.js';
import { nativeOwner } from '../sandbox/native-owner.fixture.js';
import { context, guestDisk, modelId, pack } from './claude-code-guest.fixture.js';
import { attemptShell, triagerAttempt, type TriagerAttemptOptions } from './claude-code-triager.fixture.js';
import { retrospectorAttempt, type RetrospectorAttemptOptions } from './claude-code-retrospector.fixture.js';
import { recordTicketDocument } from '../../src/workers/read-ticket.js';

// The Claude Code Harness doubled in this process: the Agent SDK's `query` streams the messages the pinned binary streams for each scripted
// response, and runs the Factory's MCP tools in this process. The Factory's session code runs as is, by import, against the real owner
// transport and Records. The binary's own behaviour (its inventory, resume, retries, process lifetime) is proved against the binary itself
// in the process tests; the double runs no hook and resumes no session.

type HarnessToolUse = { name: string; input: Record<string, unknown> };
/**
 * One scripted answer of a request: a text answer, one tool call, several in the same response, the subscription's quota rejected (with its
 * reset, or `null` when it gave none), or a request that ends with the final error class of the SDK; `retries` are the error classes the
 * binary retried before that answer; `model` answers as another model than the one asked; `overage`, the answer ran in the subscription's
 * paid overage; `events` are the quota events it emitted before the answer and `says` the text of its own message of a failed request.
 * `retry` is a request the binary retries with this error class until the session ends (ten attempts at most); `waitMs`, a
 * request that takes this long before answering; and as the first turn only, `announce` replaces the inventory the binary announces, or with
 * `null` ends the binary before it announces a session.
 */
export type HarnessTurn =
  | (({ text: string } | { toolUse: HarnessToolUse } | { toolUses: HarnessToolUse[] } | { quota: number | null } | { fail: SDKAssistantMessageError }) & {
      retries?: readonly SDKAssistantMessageError[];
      /** The quota events (`rate_limit_info`) the binary emitted before the answer. */
      events?: readonly Record<string, unknown>[];
      /** The text of the binary's own message for a failed request. */
      says?: string;
      model?: string;
      overage?: true;
    })
  | { retry: SDKAssistantMessageError }
  | { waitMs: number }
  | { announce: string[] | null };
type SdkTool = { name: string; handler(args: unknown, extra: unknown): Promise<{ content: unknown[]; isError?: boolean }> };

/** What the doubled Harness saw: the session options, each request to the model, and each tool call with its result. */
export type HarnessLog = { options: Options[]; requests: number; calls: { name: string; result: { content: unknown[]; isError?: boolean } }[] };

const message = (value: Record<string, unknown>) => value as unknown as SDKMessage;
const event = (value: Record<string, unknown>) => message({ type: 'stream_event', parent_tool_use_id: null, event: value });

function doubledQuery(turns: HarnessTurn[], log: HarnessLog) {
  return ({ prompt, options }: { prompt: AsyncIterable<SDKUserMessage>; options: Options }) => {
    log.options.push(options);
    assert.equal(options.resume, undefined, 'the double resumes no session');
    const signal = options.abortController!.signal;
    const tools = (options.mcpServers!.factory as unknown as { tools: SdkTool[] }).tools;
    const sessionId = randomUUID();
    async function* session(): AsyncGenerator<SDKMessage> {
      const input = prompt[Symbol.asyncIterator]();
      // The prompt is appended without inference: the binary announces its inventory and writes its session file.
      await input.next();
      const announced = turns[0] && 'announce' in turns[0] ? (turns.shift() as { announce: string[] | null }).announce : options.allowedTools;
      if (announced === null) return;
      yield message({ type: 'system', subtype: 'init', tools: announced, model: options.model, session_id: sessionId });
      const native = join(options.env!.CLAUDE_CONFIG_DIR!, 'projects', 'double');
      await mkdir(native, { recursive: true });
      await writeFile(join(native, `${sessionId}.jsonl`), `${JSON.stringify({ sessionId })}\n`);
      yield message({ type: 'result', subtype: 'success', total_cost_usd: 0 });
      // As the binary does: each later user message runs one turn, and the session stays open for the next one until the script ends.
      let cost = 0;
      for (let asked = await input.next(); !asked.done; asked = await input.next()) {
        for (let turn = turns.shift(); turn; turn = turns.shift()) {
          if (signal.aborted) return;
          assert.ok(!('announce' in turn), 'only the first turn announces');
          if ('retry' in turn) {
            for (let attempt = 1; attempt <= 10 && !signal.aborted; attempt++) {
              log.requests++;
              yield message({ type: 'system', subtype: 'api_retry', error: turn.retry, attempt });
            }
            return;
          }
          if ('waitMs' in turn) {
            log.requests++;
            await new Promise(resolve => setTimeout(resolve, turn.waitMs));
            continue;
          }
          for (const [index, error] of (turn.retries ?? []).entries()) {
            if (signal.aborted) return;
            log.requests++;
            yield message({ type: 'system', subtype: 'api_retry', error, attempt: index + 1 });
          }
          log.requests++;
          const id = `msg_${log.requests}`;
          for (const info of turn.events ?? []) yield message({ type: 'rate_limit_event', rate_limit_info: info });
          if ('fail' in turn) {
            const content = turn.says === undefined ? [] : [{ type: 'text', text: turn.says }];
            yield message({ type: 'assistant', error: turn.fail, parent_tool_use_id: null, message: { id, model: '<synthetic>', content } });
            return;
          }
          if ('quota' in turn) {
            const resetsAt = turn.quota === null ? {} : { resetsAt: turn.quota };
            yield message({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', ...resetsAt } });
            yield message({ type: 'assistant', error: 'rate_limit', parent_tool_use_id: null, message: { id, model: '<synthetic>', content: [] } });
            return;
          }
          const model = turn.model ?? options.model;
          yield event({ type: 'message_start', message: { id, model, usage: { input_tokens: 10, output_tokens: 1 } } });
          if (signal.aborted) return;
          const uses = 'toolUse' in turn ? [turn.toolUse] : 'toolUses' in turn ? turn.toolUses : [];
          const content = uses.length ? uses.map(use => ({ type: 'tool_use', ...use })) : [{ type: 'text', text: 'text' in turn ? turn.text : '' }];
          yield message({ type: 'assistant', parent_tool_use_id: null, message: { id, model, content } });
          yield event({ type: 'message_delta', usage: { output_tokens: 5 } });
          yield event({ type: 'message_stop' });
          if (!uses.length) break;
          for (const use of uses) {
            if (signal.aborted) return;
            const tool = tools.find(item => `mcp__factory__${item.name}` === use.name);
            const result = tool
              ? await tool.handler(use.input, {})
              : { content: [{ type: 'text', text: `No such tool available: ${use.name}` }], isError: true };
            log.calls.push({ name: use.name, result });
          }
        }
        yield message({ type: 'result', subtype: 'success', total_cost_usd: (cost += 0.001) });
        if (!turns.length) return;
      }
    }
    return Object.assign(session(), { close() {} });
  };
}

const log: HarnessLog = { options: [], requests: 0, calls: [] };
/** What the doubled Harness saw in the last session, also when that session failed. */
export const lastHarness = (): HarnessLog => ({ ...log });
const script: HarnessTurn[] = [];
const sdk = await import('@anthropic-ai/claude-agent-sdk');
mock.module('@anthropic-ai/claude-agent-sdk', {
  exports: {
    ...sdk,
    query: doubledQuery(script, log),
    // The tools stay in this process for the double to call; the binary would reach them through this server.
    createSdkMcpServer: (server: { name: string; tools: SdkTool[] }) => ({ type: 'sdk', name: server.name, tools: server.tools }),
  },
});
// Loaded only now, so that its import of the Agent SDK is the double.
const harness = await import('../../src/workers/harness/index.js');
const { startWorker } = await import('../../src/workers/worker-start.js');
const { runTriagerAgent } = await import('../../src/workers/triager.js');
const { runRetrospectorAgent } = await import('../../src/workers/retrospector.js');

/** The boot owner's part of an in-process Reviewer session: as in the process fixture's `Owner`, for a Reviewer. */
export type Reviewer = {
  role?: 'standards' | 'spec';
  files?: Record<string, string | Buffer>;
  review: Record<string, unknown>;
  lostBash?: string[];
  onBash?: (command: string) => Promise<void>;
  /** The worker's profile directory, with its sessions directory; absent, one of this run. */
  directory?: string;
  /** The whole Ticket the Host serves with read_ticket; absent, none. */
  ticket?: string;
  /** The repository's adjustment of `reviewer-v1` for this attempt; absent, the release's. */
  reviewerBudget?: { requests: number; tools: number; deadlineMs: number };
};

/** A Reviewer's session on the doubled Harness, by import: its result, the guest disk's calls and what the Harness saw. */
export async function reviewInProcess(t: TestContext, turns: HarnessTurn[], owner: Reviewer) {
  const bound: ToolContext = { ...context, role: owner.role ?? 'spec' };
  const invocation = {
    context: bound,
    prompt: 'Review round 1.',
    modelBudget: 'reviewer-v1' as const,
    review: owner.review as never,
    ...(owner.reviewerBudget && { reviewerBudget: owner.reviewerBudget }),
  };
  const run = await inProcess(t, turns, owner, invocation, {}, owner.ticket === undefined ? {} : { ticket: owner.ticket });
  return { ...run, result: run.result as typeof run.result & { opinion: Record<string, unknown> } };
}

/** The Host policies of a Builder session on the doubled Harness that the tests vary. */
export type SessionPolicies = {
  /** The owner's abort signal of the invocation; absent, one that never aborts. */
  signal?: AbortSignal;
  /** Files the guest disk holds when the worker starts, by guest path (`Buffer` for binary ones). */
  files?: Record<string, string | Buffer>;
  /** The Builder's image budget, as the production policy gives it; absent, the production one. */
  imageSourceMaxBytes?: number;
  /** The invocation's explicit Host deadline: it arms the session's deadline, which `deadline` may be. */
  deadlineMs?: number;
  /** The session's deadline signal, when the test fires the deadline itself instead of waiting for the timer `deadlineMs` arms. */
  deadline?: AbortSignal;
  /** Aborts when the boot is due to be swapped: the Builder yields at its next tool boundary. */
  bootSwap?: AbortSignal;
  /** Runs while each Bash call runs in the guest. */
  onBash?: (command: string) => Promise<void>;
  /** The whole Ticket the Host serves with read_ticket; absent, none. */
  ticket?: string;
};

/** A Builder's session on the doubled Harness, by import, with the pack and an edit bound as the process fixture's `launch` starts it. */
export async function buildInProcess(t: TestContext, turns: HarnessTurn[], policies: SessionPolicies = {}) {
  const invocation: Started = {
    context,
    prompt: `/implement https://example.invalid/issues/1 phase=${context.phaseId}`,
    modelBudget: 'builder-v1',
    skillPack: pack,
    editSourceMaxBytes: 8192,
    imageSourceMaxBytes: policies.imageSourceMaxBytes ?? 5 * 1024 * 1024,
    ...(policies.deadlineMs === undefined ? {} : { deadlineMs: policies.deadlineMs }),
  };
  return inProcess(
    t,
    turns,
    { ...(policies.onBash === undefined ? {} : { onBash: policies.onBash }), ...(policies.files === undefined ? {} : { files: policies.files }) },
    invocation,
    { skillPackFiles: await skillPackGuestFiles(pack), editSourceMaxBytes: 8192, imageSourceMaxBytes: policies.imageSourceMaxBytes ?? 5 * 1024 * 1024 },
    policies,
  );
}

/** What a doubled attempt reports when it ends; the Triager's and the Retrospector's share this shape. */
type InvestigationCompletion = Awaited<Awaited<ReturnType<typeof triagerAttempt>>['activation']['completed']>;
type DoubledAttempt = { bootstrap: string; temporary: string; activation: { completed: Promise<InvestigationCompletion> } };
const doubledCredential = { credential: { type: 'api-key' as const, value: 'sk-ant-api03-' + 'harness-double' } };

/** One investigation attempt on the doubled Harness: its agent run by import, its completion and what the Harness saw. */
async function investigationInProcess<Attempt extends DoubledAttempt, Options>(
  t: TestContext,
  turns: HarnessTurn[] | ((attempt: Attempt) => HarnessTurn[]),
  options: Options,
  make: (t: TestContext, options: Options) => Promise<Attempt>,
  run: (bootstrap: string, temporary: string) => Promise<void>,
) {
  const attempt = await make(t, options);
  Object.assign(log, { options: [], requests: 0, calls: [] });
  script.splice(0, script.length, ...(typeof turns === 'function' ? turns(attempt) : turns));
  await run(attempt.bootstrap, attempt.temporary);
  return { ...attempt, completion: await attempt.activation.completed, harness: { ...log } };
}

/** One Triager attempt on the doubled Harness: its agent run by import, its completion and what the Harness saw. */
export async function triageInProcess(
  t: TestContext,
  turns: HarnessTurn[] | ((attempt: Awaited<ReturnType<typeof triagerAttempt>>) => HarnessTurn[]),
  options: Partial<TriagerAttemptOptions> = {},
) {
  return investigationInProcess<Awaited<ReturnType<typeof triagerAttempt>>, TriagerAttemptOptions>(
    t,
    turns,
    { ...doubledCredential, ...options },
    triagerAttempt,
    (bootstrap, temporary) => runTriagerAgent(bootstrap, { signal: new AbortController().signal, shell: async () => attemptShell(temporary) }),
  );
}

/** One Retrospector attempt on the doubled Harness: its agent run by import, its completion and what the Harness saw. */
export async function retrospectorInProcess(
  t: TestContext,
  turns: HarnessTurn[] | ((attempt: Awaited<ReturnType<typeof retrospectorAttempt>>) => HarnessTurn[]),
  options: Partial<RetrospectorAttemptOptions> = {},
) {
  return investigationInProcess<Awaited<ReturnType<typeof retrospectorAttempt>>, RetrospectorAttemptOptions>(
    t,
    turns,
    { ...doubledCredential, ...options },
    retrospectorAttempt,
    (bootstrap, temporary) => runRetrospectorAgent(bootstrap, { signal: new AbortController().signal, shell: async () => attemptShell(temporary) }),
  );
}

type Started = Omit<Parameters<typeof startWorker>[2], 'signal'>;
/**
 * The session of `started` on the doubled Harness, started and run as the worker composition does, with the guest disk bound by `binding`,
 * and the worker's Records, where the fact a tool preserved is read back.
 */
async function inProcess(
  t: TestContext,
  turns: HarnessTurn[],
  owner: Pick<Reviewer, 'files' | 'lostBash' | 'onBash' | 'directory'>,
  started: Started,
  binding: Parameters<typeof nativeOwner>[2],
  policies: Omit<SessionPolicies, 'deadlineMs' | 'onBash'> = {},
) {
  Object.assign(log, { options: [], requests: 0, calls: [] });
  script.splice(0, script.length, ...turns);
  const disk = guestDisk(owner.onBash ?? (async () => {}), async () => {}, owner.lostBash ?? []);
  for (const [path, content] of Object.entries(owner.files ?? {})) disk.files.set(path, typeof content === 'string' ? Buffer.from(content) : content);
  const f = await nativeOwner(started.context, disk.vm, binding);
  t.after(() => f.close());
  const directory = owner.directory ?? join(f.root, 'profile');
  if (!owner.directory) await mkdir(join(directory, 'sessions'), { recursive: true, mode: 0o700 });
  const credentialFile = join(f.root, 'claude-code.json');
  await writeFile(credentialFile, JSON.stringify({ type: 'api-key', value: 'sk-ant-api03-' + 'harness-double', createdAt: new Date().toISOString() }), {
    mode: 0o600,
  });
  const profile = {
    harness: 'claude-code' as const,
    directory,
    systemPrompt: `You are the Factory ${started.context.role === 'builder' ? 'Builder' : 'Reviewer'} of this test.`,
    providerId: 'anthropic' as const,
    modelId,
    credentialFile,
  };
  // The Workers facade records the Ticket in the protected Records before the launch; the session serves it from there.
  const ticket = policies.ticket === undefined ? undefined : await recordTicketDocument(f.records, started.context, policies.ticket);
  const invocation = { ...started, ...(ticket && { ticket }), signal: policies.signal ?? new AbortController().signal };
  const receipt = await startWorker(profile, f.records, invocation, harness);
  const oauth = {
    factoryRoot: f.root,
    acknowledgeSecrets: async () => {},
    registerSecret: (value: string) => f.records.registerSecret(value),
    publicInputIsSafe: () => true,
  };
  const sandbox = createSandbox({ adapter: 'lambda', root: f.root, toolEndpoint: f.owner.endpoint });
  const sessionOptions = {
    profile,
    records: f.records,
    sandbox,
    oauth,
    // As the worker composition does for a Builder: the question channel is what gives its session `ask_user`.
    ...(started.context.role === 'builder' ? { questions: { send: async () => ({ status: 'recorded' as const }), containsSecret: () => false } } : {}),
    ...(policies.bootSwap === undefined ? {} : { bootSwap: policies.bootSwap }),
  };
  // The deadline is the injected time when the test gives it: the platform's timer is the signal the test holds for this session, so the test
  // fires the end of the session itself rather than racing a duration. Only that mock is given back, and only because of it.
  const timer = policies.deadline ? t.mock.method(AbortSignal, 'timeout', () => policies.deadline!) : undefined;
  const result = (await harness.workerSession(sessionOptions, invocation, receipt)) as Record<string, unknown>;
  timer?.mock.restore();
  return { result, disk, records: f.records, harness: { ...log } };
}

/** What a failed request of the model does to an attempt: the failure the Harness gives it, with the code the Builder and the Reviewers give the same cause. */
const failureResetsAt = Math.floor(Date.now() / 1000) + 7200;
export const investigationFailures: { what: string; turns: HarnessTurn[]; completion: Record<string, unknown> }[] = [
  {
    what: 'a balance too low',
    turns: [{ fail: 'billing_error', says: 'Credit balance is too low' }],
    completion: { status: 'failure', code: 'WORKER_HARNESS_CREDITS_EXHAUSTED' },
  },
  {
    what: 'a request rejected for credits',
    turns: [{ events: [{ status: 'rejected', errorCode: 'credits_required', resetsAt: failureResetsAt }], fail: 'rate_limit' }],
    completion: { status: 'failure', code: 'WORKER_HARNESS_CREDITS_EXHAUSTED' },
  },
  { what: 'a quota the subscription rejected', turns: [{ quota: failureResetsAt }], completion: { status: 'failure', code: 'WORKER_HARNESS_QUOTA_LIMIT' } },
  {
    what: 'a final rate_limit the binary did not retry',
    turns: [{ fail: 'rate_limit' }],
    completion: { status: 'failure', code: 'WORKER_HARNESS_QUOTA_LIMIT' },
  },
  {
    what: 'a rate_limit the binary retried and gave up on',
    turns: [{ retries: ['rate_limit'], fail: 'rate_limit' }],
    completion: { status: 'failure', code: 'WORKER_HARNESS_RATE_LIMIT' },
  },
  { what: 'an overloaded provider', turns: [{ fail: 'overloaded' }], completion: { status: 'failure', code: 'WORKER_HARNESS_RATE_LIMIT' } },
  { what: 'a generic billing_error', turns: [{ fail: 'billing_error' }], completion: { status: 'failure', code: 'WORKER_CREDENTIAL_REFUSED' } },
  {
    what: 'an account on hold',
    turns: [{ fail: 'account_on_hold', says: 'Credit balance is too low' }],
    completion: { status: 'failure', code: 'WORKER_CREDENTIAL_REFUSED' },
  },
  { what: 'a refused credential', turns: [{ retry: 'authentication_failed' }], completion: { status: 'failure', code: 'WORKER_CREDENTIAL_REFUSED' } },
  { what: 'a model the provider does not know', turns: [{ retry: 'model_not_found' }], completion: { status: 'failure', code: 'WORKER_MODEL_NOT_FOUND' } },
  { what: 'a final server_error', turns: [{ fail: 'server_error' }], completion: { status: 'interrupted', concluded: false, closedBy: 'provider' } },
  {
    what: 'a request the provider refused as invalid',
    turns: [{ fail: 'invalid_request', says: 'Credit balance is too low' }],
    completion: { status: 'interrupted', concluded: false, closedBy: null },
  },
  {
    what: 'a paid overage disabled for lack of credits on a request that went through',
    turns: [{ events: [{ status: 'allowed', overageStatus: 'rejected', overageDisabledReason: 'out_of_credits' }], text: 'No result.' }],
    completion: { status: 'completed', concluded: false, closedBy: null },
  },
];
/** The completion of an attempt without its transcript and tool tallies. */
export const reportedCompletion = (completion: Record<string, unknown>) => ({
  ...completion,
  transcript: undefined,
  toolCalls: undefined,
  sessionTools: undefined,
});
