import { randomUUID } from 'node:crypto';
import { appendFileSync, closeSync, constants, mkdirSync, openSync } from 'node:fs';
import { copyFile, mkdir, readdir } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import {
  createSdkMcpServer,
  query,
  tool,
  type HookCallbackMatcher,
  type SDKAssistantMessageError,
  type SDKMessage,
  type SDKUserMessage,
} from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import type { PromptTemplate, ToolDefinition } from '#factory-pi';
import { formatSkillsForPrompt } from '#factory-pi-core/skills.js';
import { createSyntheticSourceInfo } from '#factory-pi-core/source-info.js';
import { expandPromptTemplate } from '#factory-pi-prompt-templates';
import {
  claudeCodeProfileId,
  defaultWorkerThinkingLevel,
  effectDescriptionLimit,
  effectTextWithheld,
  type InterruptionCause,
  type SdkError,
} from '../contracts/index.js';
import { profileSessionsDirectory, profileUsageRecord } from '../platform/host/index.js';
import type { createRecords, OutputReference } from '../records/index.js';
import type { ToolProjection } from '../sandbox/index.js';
import { recordedAskUser, type AskedQuestion, type QuestionChannel } from './ask-user.js';
import { recordedTicketNote } from './builder-note.js';
import { builderBash } from './bash.js';
import { builderHandoff, dueRound, reviewRound, suspendable, type BuilderDirective, type HandoffEvent } from './builder-handoff.js';
import {
  claudeCodeCredentialVariables,
  claudeCodeEnvironment,
  claudeCodeExecutable,
  spawnClaudeCode,
  readClaudeCodeCredential,
  type ClaudeCodeCredential,
} from './claude-code.js';
import { builderMcp, mcpCallsOf, type BuilderMcp } from './builder-mcp.js';
import { builderEdit } from './edit.js';
import { invocationBudget, size, type QualificationLimit, type QualificationLimits } from './oauth-qualification.js';
import { reviewerRead } from './read.js';
import {
  composeOpinion,
  createReadObserver,
  type ReviewerAttempt,
  type SessionMode,
  observedRead,
  recordOpinion,
  reviewerAttempt,
  reviewerBashOffered,
  takeResubmissionTurn,
} from './review.js';
import { reviewerTools } from './reviewer-tools.js';
import { readTicketTool, ticketTools } from './read-ticket.js';
import { builderToolNames } from './session-ref.js';
import type { ClaudeCodeUsageLine } from './harness/claude-code-usage.js';
import { loadSkillPack, skillPackForRole, skillPacks } from './skill-pack.js';
import { bootSwapRefusal, verifyContinuedCopy, type ClaudeCodeProfile, type Invocation } from './worker-start.js';
import { builderWrite } from './write.js';

type Options = {
  profile: ClaudeCodeProfile;
  sandbox: ToolProjection;
  records: Awaited<ReturnType<typeof createRecords>>;
  oauth: { acknowledgeSecrets(values: readonly string[]): Promise<void>; registerSecret(value: string): void; publicInputIsSafe(): boolean };
  questions?: QuestionChannel;
  /** Notifies the suspended handoff and waits for the Host directive (the review results). */
  onHandoff?: (event: HandoffEvent) => Promise<BuilderDirective>;
  /** Aborts when the Host says the boot crossed its rotation margin: the Builder stops at its next tool boundary, its session preserved. */
  bootSwap?: AbortSignal;
};

/** The in-process MCP server that serves the Factory's tools; the Harness announces each one as `mcp__factory__<name>`. */
const server = 'factory';
export const announcedToolName = (name: string) => `mcp__${server}__${name}`;

/** One Pi tool definition behind MCP: the same schema and execution. A thrown error is the tool's error result, the text the Pi shows. */
export function mcpTool(definition: ToolDefinition, signal: AbortSignal) {
  const parameters: Record<string, unknown> = JSON.parse(JSON.stringify(definition.parameters));
  const schema = z.fromJSONSchema(parameters) as z.ZodObject;
  // An open schema (an MCP source that did not answer at the start) keeps the model's arguments: its shape alone would drop them all. The
  // Agent SDK takes a whole object schema at run time, though its type names only a shape.
  const input = parameters.additionalProperties === true ? (schema as unknown as z.ZodRawShape) : schema.shape;
  return tool(definition.name, definition.description, input, async args => {
    try {
      const result = await definition.execute(randomUUID(), args, signal, undefined, undefined as never);
      return {
        content: result.content.map(block =>
          block.type === 'text' ? { type: 'text' as const, text: block.text } : { type: 'image' as const, data: block.data, mimeType: block.mimeType },
        ),
      };
    } catch (error) {
      return { content: [{ type: 'text' as const, text: error instanceof Error ? error.message : String(error) }], isError: true };
    }
  });
}

/** Denies any call to a tool outside the session's set; a failure of the hook itself blocks the call. */
export function toolGuard(allowed: readonly string[]): HookCallbackMatcher {
  return {
    hooks: [
      async input =>
        input.hook_event_name === 'PreToolUse' && allowed.includes(input.tool_name)
          ? {}
          : { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'Not a Factory tool.' } },
    ],
    onFailure: 'block',
  };
}

/** The Factory prompt with the index of the role's skills (their files are read with `read` in the Sandbox), and the pack's prompt templates. */
async function factoryPrompts(invocation: Invocation, systemPrompt: string) {
  if (invocation.skillPack === undefined) return { systemPrompt, prompt: invocation.prompt };
  const selected = skillPacks[invocation.skillPack];
  const loaded = await loadSkillPack(selected.directory, selected.id);
  if (loaded.id !== selected.id) throw new Error('WORKER_SKILL_PACK_DRIFT');
  const pack = skillPackForRole(loaded, invocation.context.role);
  const sourceInfo = createSyntheticSourceInfo(selected.guestDirectory, { source: `factory:${selected.id}`, scope: 'temporary', origin: 'package' });
  const skills = pack.skills.map(skill => ({
    name: skill.name,
    description: skill.description,
    filePath: `${selected.guestDirectory}/${skill.path}`,
    baseDir: `${selected.guestDirectory}/${skill.path.replace(/\/SKILL\.md$/, '')}`,
    sourceInfo,
    disableModelInvocation: !skill.modelInvocation,
  }));
  const templates: PromptTemplate[] = pack.prompts.map(item => ({ ...item, filePath: `${selected.guestDirectory}/${item.path}`, sourceInfo }));
  return { systemPrompt: systemPrompt + formatSkillsForPrompt(skills), prompt: expandPromptTemplate(invocation.prompt, templates) };
}

/** The role's own, new and empty Claude Code configuration and working directories, inside the worker's private profile directory. */
export async function privateDirectories(profileDirectory: string) {
  const config = join(profileDirectory, 'claude-code-config');
  const work = join(profileDirectory, 'claude-code-work');
  for (const path of [config, work]) await mkdir(path, { mode: 0o700 });
  return { config, work };
}

/** The native session file the binary wrote for `sessionId`, found by name only: its content is never read. */
async function nativeSessionFile(config: string, sessionId: string | undefined) {
  if (!sessionId) return null;
  const entries = await readdir(join(config, 'projects'), { recursive: true, withFileTypes: true }).catch(() => []);
  const entry = entries.find(item => item.isFile() && item.name === `${sessionId}.jsonl`);
  return entry ? join(entry.parentPath, entry.name) : null;
}

/**
 * The owner's copy of a preserved session this activation continues, verified, or none. The binary resumes it by its path and continues
 * it in `<directory>/<session id>.jsonl`, the copy itself, so the copy must carry that name.
 */
async function continuedCopy(profile: ClaudeCodeProfile, invocation: Invocation) {
  const copy = invocation.continuedSession;
  if (!copy) return undefined;
  await verifyContinuedCopy(profileSessionsDirectory(profile.directory), copy);
  if (basename(copy.file) !== `${copy.sessionId}.jsonl`) throw new Error('WORKER_SESSION_INVALID');
  return copy;
}

/**
 * The session a Reviewer's round opens, as on the Pi: the owner's copy of the earlier round's session, resumed by its path, or a new one,
 * with the mode its opinion records. A copy outside this worker's sessions directory, or not named by its id, is never resumed.
 */
function reviewerSession(profile: ClaudeCodeProfile, invocation: Invocation): { copy?: { file: string; sessionId: string }; mode: SessionMode } {
  const requested = invocation.context.role === 'builder' ? undefined : invocation.review?.session;
  if (!requested) return { mode: { mode: 'new', from: null, code: null } };
  if (requested.mode === 'replaced') return { mode: { ...requested } };
  const sessionId = basename(requested.file, '.jsonl');
  if (dirname(requested.file) !== profileSessionsDirectory(profile.directory) || !/^[A-Za-z0-9-]{1,128}\.jsonl$/.test(basename(requested.file)))
    return { mode: { mode: 'replaced', from: requested.from, code: 'SESSION_OPEN_FAILED' } };
  return { copy: { file: requested.file, sessionId }, mode: { mode: 'continued', from: requested.from, code: null } };
}

/** The session this activation resumes, a Builder's or a Reviewer's copy, and the mode a Reviewer's opinion records. */
async function sessionToResume(profile: ClaudeCodeProfile, invocation: Invocation) {
  const reviewer = reviewerSession(profile, invocation);
  const continued: { file: string; sessionId: string } | undefined = (await continuedCopy(profile, invocation)) ?? reviewer.copy;
  return { continued, reviewerCopy: reviewer.copy, mode: reviewer.mode };
}

/**
 * The session the worker leaves to its owner, in its sessions directory and named by its id: the continued copy, or a copy of the new
 * native session (never read). None when the binary wrote none, or continued another session than the copy.
 */
export async function preservedSession(
  profileDirectory: string,
  config: string,
  sessionId: string | undefined,
  continued: { file: string; sessionId: string } | undefined,
) {
  if (continued) return sessionId === continued.sessionId ? continued.file : null;
  const native = await nativeSessionFile(config, sessionId);
  if (!native) return null;
  const file = join(profileSessionsDirectory(profileDirectory), `${sessionId}.jsonl`);
  await copyFile(native, file, constants.COPYFILE_EXCL);
  return file;
}

const userMessage = (content: string, shouldQuery: boolean): SDKUserMessage => ({
  type: 'user',
  message: { role: 'user', content },
  parent_tool_use_id: null,
  shouldQuery,
});

/** Why the session must stop at this message: the announced inventory is not the session's set, or a model other than the profile's answered. */
export function refusalOf(message: SDKMessage, expected: readonly string[], modelId: string) {
  if (message.type === 'system' && message.subtype === 'init') {
    if ([...message.tools].sort().join() !== [...expected].sort().join()) return 'WORKER_TOOLS_DRIFT';
    if (message.model !== modelId) return 'WORKER_MODEL_MISMATCH';
  }
  // The binary's own message for a failed request names no model that answered.
  if (message.type === 'assistant' && message.message.model !== modelId && message.message.model !== '<synthetic>') return 'WORKER_MODEL_MISMATCH';
  return undefined;
}

export type HarnessFailure = 'credential-refused' | 'model-not-found' | 'quota-limit' | 'credits-exhausted' | 'rate-limit' | 'provider-unavailable';
/** How a request to the model failed: its Harness failure and, for a rate limit of its provider, the SDK error class that ended it. */
export type HarnessRequestFailure = { failure: HarnessFailure; sdkError?: SdkError };
const harnessFailures: Partial<Record<SDKAssistantMessageError, HarnessFailure>> = {
  authentication_failed: 'credential-refused',
  oauth_org_not_allowed: 'credential-refused',
  account_on_hold: 'credential-refused',
  verification_required: 'credential-refused',
  billing_error: 'credential-refused',
  cloud_credential_error: 'credential-refused',
  model_not_found: 'model-not-found',
  server_error: 'provider-unavailable',
};

/**
 * What the binary itself says when the balance of an API key cannot pay a request: the text of its own message (a synthetic one, never the
 * provider's raw error) for a `billing_error`. Any other billing refusal reads otherwise, and stays the generic one.
 */
const insufficientBalanceText = /^credit balance is too low\b/i;
/** The first text of a message the binary wrote itself: the model that answers a failed request is `<synthetic>`, never another one's words. */
const binaryText = (message: Extract<SDKMessage, { type: 'assistant' }>) => {
  if (message.message.model !== '<synthetic>') return '';
  const block = message.message.content?.find(item => item.type === 'text');
  return block?.type === 'text' ? block.text.trim() : '';
};

/**
 * The failures of a session's requests to the model, by the class the binary gives each message. A refused credential or an unknown model
 * ends the session at its first retry, since repeating cannot fix it; a transient provider failure only once the binary gave up retrying. A
 * `rate_limit` that ends the session is the credential's quota when the subscription rejected it (a `rate_limit_event` `rejected`) or when
 * the binary did not retry it (a quota or spend cap, which brings no event); a `rate_limit` the binary retried and gave up on, and an
 * `overloaded` (the provider with no capacity), are the provider's rate limit, keeping the SDK error class that ended the session.
 *
 * A lack of credits is told only by the refusal that ends the session: a `billing_error` whose own message says the balance is too low, or
 * the final `rate_limit` after an event that rejected the request for credits (`errorCode` `credits_required`). An event that only says the
 * paid overage is disabled for lack of credits (`overageDisabledReason`) describes a request that may well have been accepted, so it says
 * nothing by itself; a response that went through after such an event clears it. Every other `billing_error`, an account on hold and a
 * refused credential stay a refused credential: none of them says the balance is gone.
 */
export function harnessClassifier() {
  let rejected = false;
  let creditsRequired = false;
  let retriedRateLimit = false;
  const retry = (error: SDKAssistantMessageError): HarnessRequestFailure | undefined => {
    if (error === 'rate_limit') retriedRateLimit = true;
    if (error === 'rate_limit' || error === 'overloaded') return undefined;
    const failure = harnessFailures[error];
    return failure === undefined || failure === 'provider-unavailable' ? undefined : { failure };
  };
  const answer = (error: SDKAssistantMessageError, text: string): HarnessRequestFailure | undefined => {
    if (error === 'billing_error' && insufficientBalanceText.test(text)) return { failure: 'credits-exhausted' };
    if (error === 'rate_limit' && creditsRequired) return { failure: 'credits-exhausted' };
    if (error === 'rate_limit') return rejected || !retriedRateLimit ? { failure: 'quota-limit' } : { failure: 'rate-limit', sdkError: 'rate_limit' };
    if (error === 'overloaded') return { failure: 'rate-limit', sdkError: 'overloaded' };
    const failure = harnessFailures[error];
    return failure === undefined ? undefined : { failure };
  };
  return (message: SDKMessage): HarnessRequestFailure | undefined => {
    if (message.type === 'rate_limit_event') {
      const { status, errorCode } = message.rate_limit_info;
      if (status === 'rejected') rejected = true;
      creditsRequired = status === 'rejected' && errorCode === 'credits_required';
      return undefined;
    }
    if (message.type === 'system' && message.subtype === 'api_retry') return retry(message.error);
    if (message.type !== 'assistant') return undefined;
    if (message.error) return answer(message.error, binaryText(message));
    retriedRateLimit = false;
    creditsRequired = false;
    return undefined;
  };
}

/**
 * What a quota event of the subscription says: the reset of a request the quota rejected, or that the request ran in paid overage. The
 * binary emits it only for a subscription; with an API key a quota limit carries no reset.
 */
export function quotaOf(message: SDKMessage): { resetsAt?: string; overage?: true } {
  if (message.type !== 'rate_limit_event') return {};
  const info = message.rate_limit_info;
  if (info.isUsingOverage) return { overage: true };
  if (info.status !== 'rejected' || !Number.isFinite(info.resetsAt)) return {};
  return { resetsAt: new Date(info.resetsAt! * 1000).toISOString() };
}

/** The credential of the role, read from its file and registered as a secret here and with the boot owner before any use. */
async function registeredCredential(options: Options, invocation: Invocation) {
  if (invocation.handoff !== undefined && !options.onHandoff) throw new Error('WORKER_HANDOFF_UNAVAILABLE');
  const credential = await readClaudeCodeCredential(options.profile.credentialFile);
  options.records.registerSecret(credential.value);
  options.oauth.registerSecret(credential.value);
  await options.oauth.acknowledgeSecrets([credential.value]);
  if (!options.oauth.publicInputIsSafe()) throw new Error('WORKER_BOOTSTRAP_INVALID');
  return credential;
}

/**
 * One abort ends the subprocess, and the first path that fires is the cause kept: the owner's signal, the explicit Host deadline, a model
 * request after the turns halted, a critical tool failure (or the timeout a tool knew). A budget or Harness closure ends the session
 * without a cause: its own code says why. The command of a known cause leaves this worker only through the Records secret filter, bounded;
 * the call in flight is named with its elapsed time, never its text.
 */
function interruption(invocation: Invocation, records: Options['records']) {
  const abort = new AbortController();
  let cause: InterruptionCause | undefined;
  // The calls running now, oldest first: a session may have more than one in flight, and the latest names the interruption.
  const running: { tool: string; startedAt: number }[] = [];
  const observed = () => {
    const call = running.at(-1);
    return call === undefined ? {} : { inFlight: { tool: call.tool, elapsedMs: Math.round(performance.now() - call.startedAt) } };
  };
  const record = (next: InterruptionCause) => {
    cause ??= { ...next, ...observed() };
    abort.abort();
  };
  const owner = () => record({ kind: 'owner-abort' });
  const deadline = () => record({ kind: 'deadline' });
  invocation.signal.addEventListener('abort', owner, { once: true });
  const timer = invocation.deadlineMs === undefined ? undefined : AbortSignal.timeout(invocation.deadlineMs);
  timer?.addEventListener('abort', deadline, { once: true });
  if (invocation.signal.aborted) owner();
  else if (timer?.aborted === true) deadline();
  return {
    abort,
    cause: () => cause,
    release: () => {
      invocation.signal.removeEventListener('abort', owner);
      timer?.removeEventListener('abort', deadline);
    },
    /** A budget or Harness closure: the session ends and its own code says why, so no cause is invented. */
    close: () => abort.abort(),
    /** A tool failure ended the session; a timeout it knew is filtered and bounded before it leaves this worker. */
    critical(known?: InterruptionCause) {
      if (known?.kind === 'command-timeout') {
        let command = effectTextWithheld;
        try {
          command = records.filterText(known.command).slice(0, effectDescriptionLimit);
        } catch {
          /* withheld, never the raw text */
        }
        record({ ...known, command });
        return;
      }
      record(known ?? { kind: 'tool-failure' });
    },
    /** A model request arrived while the turns were halted (after the Question, or after the handoff). */
    halt: () => record({ kind: 'halt' }),
    /** Wraps a tool so the cause of an interruption names the call in flight and how long it had been running. */
    track<T extends ToolDefinition>(definition: T): T {
      return {
        ...definition,
        async execute(...args: Parameters<ToolDefinition['execute']>) {
          const call = { tool: definition.name, startedAt: performance.now() };
          running.push(call);
          try {
            return await definition.execute(...args);
          } finally {
            running.splice(running.indexOf(call), 1);
          }
        },
      };
    },
  };
}

/**
 * The Builder's tools for its Host policies, by logical name: the Pi's definitions, executed in the Sandbox, with the Pi's Host rules, and
 * the selected tools of the repository's active MCP Profiles.
 * Once a Question is asked every other call is refused, and once the Builder hands off every call is refused until the results arrive.
 */
function builderTools(
  options: Options,
  invocation: Invocation,
  signal: AbortSignal,
  critical: (cause?: InterruptionCause) => void,
  mcp: readonly ToolDefinition[],
) {
  // Set once the Builder stopped at a tool boundary for a boot swap; a call that had not started then is refused without effect. A
  // Builder suspended for review is left alone until its results arrive.
  let yielded = false;
  const swap = () => (yielded ||= options.bootSwap?.aborted === true && gate?.suspended() !== true);
  const { context, handoff } = invocation;
  const { sandbox } = options;
  let asked: AskedQuestion | undefined;
  const definitions: Record<string, () => ToolDefinition> = {
    write: () => builderWrite(context, sandbox, critical),
    bash: () => builderBash(context, sandbox, critical, invocation.copyOutput === true, invocation.pushPolicy),
    read: () => reviewerRead(context, sandbox, critical, invocation.imageSourceMaxBytes),
    edit: () => builderEdit(context, sandbox, critical, invocation.editSourceMaxBytes),
    ...(invocation.ticket && { read_ticket: () => readTicketTool(options.records, invocation.ticket!) }),
    ...(options.questions && { ask_user: () => recordedAskUser(context, options.records, options.questions!, question => (asked = question), critical) }),
    ticket_note: () => recordedTicketNote(context, options.records, critical),
  };
  const gate = handoff && builderHandoff(handoff.rounds);
  // The binary runs a batch's calls in order and every call after an accepted handoff is refused, so the capture sees exactly the effects
  // before it: here the handoff need not be alone in its batch.
  gate?.batch(1);
  const names = builderToolNames({ ...invocation, handoff: false, ticket: invocation.ticket !== undefined }).filter(name => name in definitions);
  // The tools of the active MCP Profiles follow the same rules as the Builder's own: refused after a Question, at a boot swap and while
  // suspended for review.
  const tools = [...names.map(name => definitions[name]!()), ...mcp].map(tool => afterQuestion(tool, () => asked, swap));
  return { tools: gate ? [...tools.map(tool => suspendable(tool, gate)), gate.tool] : tools, gate, asked: () => asked, swap, yielded: () => yielded };
}

/**
 * A Reviewer's tools: the Factory `read`, executed in the Sandbox and observed by the Host for the opinion, the adapter's read-only
 * `bash` when the Host launched it with one, and `read_ticket` when the Host serves the Ticket, as on the Pi. A Reviewer asks no Question, hands off nothing and is not swapped, so its
 * session is never halted.
 */
function reviewerSessionTools(options: Options, invocation: Invocation, observer: ReturnType<typeof createReadObserver>, critical: () => void) {
  if (!invocation.review) throw new Error('WORKER_POLICY_ROLE_DENIED');
  const [read, ...bash] = reviewerTools(invocation.context, options.sandbox, critical, observer, reviewerBashOffered(invocation));
  return {
    tools: [observedRead(read!, observer), ...bash, ...ticketTools(options.records, invocation.ticket)],
    gate: undefined,
    asked: () => undefined,
    swap: () => false,
    yielded: () => false,
  };
}

/** The text blocks of the last assistant message the session streamed, joined: a Reviewer's whole verdict. */
function lastAssistantText() {
  let id: string | undefined;
  let blocks: string[] = [];
  return {
    observe(message: SDKMessage) {
      if (message.type !== 'assistant' || message.parent_tool_use_id !== null) return;
      // The binary emits one message per content block of a response, under the response's id.
      if (message.message.id !== id) [id, blocks] = [message.message.id, []];
      for (const block of message.message.content) if (block.type === 'text') blocks.push(block.text);
    },
    text: () => (id === undefined ? null : blocks.join('\n')),
  };
}

/** Refuses a call once a Question is asked, or once a boot swap is due. */
function afterQuestion(tool: ToolDefinition, asked: () => AskedQuestion | undefined, swap: () => boolean): ToolDefinition {
  if (tool.name === 'ask_user') return tool;
  return {
    ...tool,
    async execute(...args: Parameters<ToolDefinition['execute']>) {
      if (asked()) throw new Error('ACTIVATION_ENDED_AFTER_QUESTION');
      // A result, not an error: only after a call that did not fail does the binary let a hook end the turn.
      if (swap()) return { content: [{ type: 'text', text: bootSwapRefusal }], details: undefined };
      return tool.execute(...args);
    },
  };
}

export type BudgetClosure = { budgetExhausted: 'requests' | 'tools' } | { limitExceeded: QualificationLimit };
/**
 * The session budget on this Harness, a Builder's, a Reviewer's or a Triager's, with the Pi's limits (`builder-v1`, `reviewer-v1`,
 * `triager-v1`). A tool call and its bytes are counted and refused before the tool runs. A request to the model is counted once its response
 * is observed: the limit closes the session then, so it passes the limit by at most one request. The context and provider stream bytes, and
 * the binary's own retries, are not measured here, for any role. A Reviewer it closes cancels its opinion with the Pi's code.
 */
export function sessionBudget(limits: QualificationLimits, close: () => void) {
  let requests = 0;
  let tools = 0;
  let closure: BudgetClosure | undefined;
  const exceed = (reason: BudgetClosure) => {
    closure ??= reason;
    close();
    return new Error('WORKER_QUALIFICATION_CLOSED');
  };
  return {
    closure: () => closure,
    /** Counts the request whose response starts streaming. */
    observe(message: SDKMessage) {
      if (sessionEvent(message)?.type === 'message_start' && ++requests > limits.requests) exceed({ budgetExhausted: 'requests' });
    },
    tool(definition: ToolDefinition): ToolDefinition {
      return {
        ...definition,
        async execute(...args: Parameters<ToolDefinition['execute']>) {
          if (++tools > limits.tools) throw exceed({ budgetExhausted: 'tools' });
          if (size(args[1]) > limits.toolBytes) throw exceed({ limitExceeded: 'tool-bytes' });
          // As on the Pi: the full output a tool keeps apart never reaches the model, so only what does is measured.
          const { structuredContent: _full, ...result } = await definition.execute(...args);
          if (size(result) > limits.toolBytes) throw exceed({ limitExceeded: 'tool-bytes' });
          return result;
        },
      };
    },
  };
}

/**
 * The worker's own usage record (a Builder's, a Reviewer's or a Triager attempt's), in its private profile directory: the session's id, each response the model streamed with its tokens, and
 * each ended turn with the Harness's cost estimate of it. Each line is written as it happens, so it outlives the worker. The first result
 * runs no inference (the prompt is appended without it) and carries what a continued session cost before: only later turns are priced.
 */
export function usageRecord(profileDirectory: string) {
  const file = profileUsageRecord(profileDirectory);
  mkdirSync(dirname(file), { mode: 0o700 });
  const fd = openSync(file, 'ax', 0o600);
  const write = (line: ClaudeCodeUsageLine) => appendFileSync(fd, `${JSON.stringify(line)}\n`);
  let session = false;
  let priced: number | undefined;
  const responses = responseUsage(write);
  return {
    observe(message: SDKMessage) {
      if (message.type === 'system' && message.subtype === 'init' && !session) {
        session = true;
        write({ type: 'session', id: message.session_id });
      }
      if (message.type === 'result') {
        if (priced !== undefined) write({ type: 'turn', id: randomUUID(), cost: Math.max(0, message.total_cost_usd - priced) });
        priced = message.total_cost_usd;
      }
      const event = sessionEvent(message);
      if (event) responses(event);
    },
    close: () => closeSync(fd),
  };
}

/** A stream event of the session's own model responses; never one of a subagent's. */
const sessionEvent = (message: SDKMessage) => (message.type === 'stream_event' && message.parent_tool_use_id === null ? message.event : undefined);
type UsageCounts = {
  input_tokens?: number | null;
  output_tokens?: number | null;
  cache_read_input_tokens?: number | null;
  cache_creation_input_tokens?: number | null;
};
/** The token counts a usage object carries; a count it does not carry is the `known` one. */
const tokensOf = (usage: UsageCounts, known = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }) => ({
  input: usage.input_tokens ?? known.input,
  output: usage.output_tokens ?? known.output,
  cacheRead: usage.cache_read_input_tokens ?? known.cacheRead,
  cacheWrite: usage.cache_creation_input_tokens ?? known.cacheWrite,
});
/** Writes each response the model streamed once it stopped, with its final counts: the start's, updated by its delta. */
function responseUsage(write: (line: ClaudeCodeUsageLine) => void) {
  let response: Extract<ClaudeCodeUsageLine, { type: 'response' }> | undefined;
  return (event: NonNullable<ReturnType<typeof sessionEvent>>) => {
    if (event.type === 'message_start')
      response = { type: 'response', id: event.message.id, model: event.message.model, tokens: tokensOf(event.message.usage) };
    else if (event.type === 'message_delta' && response) response.tokens = tokensOf(event.usage, response.tokens);
    else if (event.type === 'message_stop' && response) {
      write(response);
      response = undefined;
    }
  };
}

/** Ends the turn after the call that stops the session (a Builder's Question or handoff, a Triager's Verdict): the binary makes no further request in it. */
export const turnEnd = (stop: () => boolean): HookCallbackMatcher => ({ hooks: [async () => (stop() ? { continue: false } : {})] });

/** The environment of the subprocess, whole: nothing of the operator's is inherited, and exactly one credential, of the declared type. */
function subprocessEnvironment(profile: ClaudeCodeProfile, credential: ClaudeCodeCredential, config: string) {
  return {
    ...claudeCodeEnvironment,
    PATH: process.env.PATH ?? '',
    LANG: 'C',
    LC_ALL: 'C',
    TMPDIR: process.env.TMPDIR ?? '',
    XDG_CACHE_HOME: process.env.XDG_CACHE_HOME ?? '',
    HOME: config,
    CLAUDE_CONFIG_DIR: config,
    [claudeCodeCredentialVariables[credential.type]]: credential.value,
    ...(profile.baseUrl === undefined ? {} : { ANTHROPIC_BASE_URL: profile.baseUrl }),
  };
}

/**
 * The text that starts a session's first turn, the same for every role and every session, with no instruction of its own: the prompt
 * already says what to do.
 *
 * Never an empty message: the binary does not write an empty user message to the native session, yet hangs on it the environment
 * section and the model and date notes, so the written chain breaks there. A resumed session then drops that branch and appends the
 * environment at the end, and its first request diverges from the original's right after the prompt: only the tools and the system prompt
 * are read from the prompt cache. With a text the chain is whole, and a resumed request repeats the original one, whatever the new
 * worker's working directory.
 */
const sessionStartText = 'Begin.';

/**
 * The session's input, open until closed. The prompt is first appended without inference: the binary announces its inventory before any
 * request to the model. Each later message asks for a turn: `start` the first one, then the results of each review round.
 */
export function sessionInput(prompt: string) {
  const queue = [userMessage(prompt, false)];
  let closed = false;
  let wake: (() => void) | undefined;
  async function* input() {
    for (;;) {
      const next = queue.shift();
      if (next) yield next;
      else if (closed) return;
      else await new Promise<void>(resolve => (wake = resolve));
    }
  }
  const notify = () => {
    wake?.();
    wake = undefined;
  };
  const turn = (content: string) => {
    if (content === '') throw new Error('an empty message never starts a turn');
    queue.push(userMessage(content, true));
    notify();
  };
  return {
    input: input(),
    start: () => turn(sessionStartText),
    turn,
    close() {
      closed = true;
      notify();
    },
  };
}

/**
 * Reads the session turn by turn, to each result (none once the session ended), refusing the first message the session must stop at.
 * A new response from the model while the Builder is halted (suspended for review, or after its Question) calls `halt`.
 */
export function sessionTurns(
  session: AsyncIterable<SDKMessage>,
  announced: readonly string[],
  modelId: string,
  halted: () => boolean,
  halt: () => void,
  fail: (failure: HarnessRequestFailure) => void,
  observed: (message: SDKMessage) => void,
) {
  const messages = session[Symbol.asyncIterator]();
  let sessionId: string | undefined;
  let response: string | undefined;
  const quota: { resetsAt?: string; overage?: true } = {};
  const classify = harnessClassifier();
  const observe = (message: SDKMessage) => {
    observed(message);
    Object.assign(quota, quotaOf(message));
    const failure = classify(message);
    if (failure) return fail(failure);
    const refusal = refusalOf(message, announced, modelId);
    if (refusal) throw new Error(refusal);
    if (message.type === 'system' && message.subtype === 'init') sessionId ??= message.session_id;
    if (message.type !== 'assistant') return;
    // The response that ran the halting call still streams its other calls; only a later one is a request made while halted.
    if (halted() && message.message.id !== response) halt();
    response = message.message.id;
  };
  return {
    sessionId: () => sessionId,
    quota: () => quota,
    async next() {
      for (;;) {
        const { value, done } = await messages.next();
        if (done) return undefined;
        observe(value);
        if (value.type === 'result') return value;
      }
    },
  };
}

/**
 * The Builder's turns. Once the binary announced a verified inventory, the first turn; then, after each handoff (and once more after the
 * final answer, for the closing capture), the Host's review round and its results as the next turn of the same session. The session makes
 * no request between a handoff and its results.
 */
async function builderTurns(
  turns: ReturnType<typeof sessionTurns>,
  input: ReturnType<typeof sessionInput>,
  builder: ReturnType<typeof builderTools>,
  options: Options,
  invocation: Invocation,
  signal: AbortSignal,
) {
  if (turns.sessionId() === undefined) throw new Error('WORKER_TOOLS_DRIFT');
  input.start();
  let result = await turns.next();
  const { gate } = builder;
  // A round is due only after a turn that ended normally, without a Question.
  const dueAfter = (ended: typeof result) => (gate && !builder.asked() && !builder.yielded() && ended?.subtype === 'success' ? dueRound(gate) : undefined);
  for (let due = dueAfter(result); gate && due; due = dueAfter(result)) {
    const directive = await reviewRound({
      gate,
      closing: due.closing,
      context: invocation.context,
      sandbox: options.sandbox,
      handoff: invocation.handoff!,
      signal,
      onHandoff: options.onHandoff!,
    });
    if (!directive) return { result, interrupted: true };
    if (directive.end) break;
    gate.listed(directive.round, directive.findings);
    gate.resume();
    input.turn(directive.prompt);
    result = await turns.next();
  }
  return { result, interrupted: false };
}

/**
 * A Reviewer's turns. Once the inventory is verified the first turn runs; a turn that ends normally with a final message that is not an
 * Opinion asks for the whole Opinion again as the next turn of the SAME open session, exactly as on the Pi and within the attempt's bounded
 * resubmission requests, and that turn charges the attempt's own budget. A message that is an Opinion, an attempt whose requests are used up,
 * or a session that closed for any other reason ends it; a session that ended while the next turn was awaited ended interrupted.
 */
async function reviewerTurns(
  turns: ReturnType<typeof sessionTurns>,
  input: ReturnType<typeof sessionInput>,
  attempt: ReviewerAttempt,
  finalText: () => string | null,
  closed: () => boolean,
) {
  if (turns.sessionId() === undefined) throw new Error('WORKER_TOOLS_DRIFT');
  input.start();
  let result = await turns.next();
  for (;;) {
    const again = takeResubmissionTurn(attempt, finalText(), closed() || result?.subtype !== 'success');
    if (again === null) break;
    input.turn(again);
    const next = await turns.next();
    // The binary ended the session while the resubmission turn was awaited: the attempt is interrupted, never an Opinion of silence.
    if (next === undefined) return { result: undefined, interrupted: true };
    result = next;
  }
  return { result, interrupted: false };
}

/**
 * One session of a role on this Harness, run by the Agent SDK with the pinned binary as a subprocess: `tools` (Pi definitions) served by the
 * in-process MCP server and announced as its own, none of the binary's tools, no other MCP server and none of the operator's configuration.
 * Any other tool call is denied, and the turn ends after a call once `stop` says so. `exits` receives the end of each binary started.
 */
export function harnessQuery(session: {
  input: AsyncIterable<SDKUserMessage>;
  profile: ClaudeCodeProfile;
  credential: ClaudeCodeCredential;
  directories: { config: string; work: string };
  abort: AbortController;
  /** Bounds each request to the model, as the budget's request timeout does on the Pi. */
  deadlineMs: number;
  systemPrompt: string;
  tools: readonly ToolDefinition[];
  stop: () => boolean;
  exits: Promise<unknown>[];
  resume?: { file: string };
}) {
  const { profile, abort } = session;
  const announced = session.tools.map(definition => announcedToolName(definition.name));
  return query({
    prompt: session.input,
    options: {
      pathToClaudeCodeExecutable: claudeCodeExecutable(),
      spawnClaudeCodeProcess: spawned => {
        const child = spawnClaudeCode(spawned, abort.signal);
        session.exits.push(new Promise(resolve => child.once('exit', resolve).once('error', resolve)));
        return child;
      },
      abortController: abort,
      cwd: session.directories.work,
      env: { ...subprocessEnvironment(profile, session.credential, session.directories.config), API_TIMEOUT_MS: String(session.deadlineMs) },
      includePartialMessages: true,
      tools: [],
      mcpServers: {
        [server]: createSdkMcpServer({ name: server, version: '1.0.0', tools: session.tools.map(definition => mcpTool(definition, abort.signal)) }),
      },
      strictMcpConfig: true,
      settingSources: [],
      systemPrompt: session.systemPrompt,
      model: profile.modelId,
      effort: profile.thinkingLevel ?? defaultWorkerThinkingLevel,
      permissionMode: 'dontAsk',
      allowedTools: announced,
      hooks: { PreToolUse: [toolGuard(announced)], PostToolUse: [turnEnd(session.stop)] },
      ...(session.resume && { resume: session.resume.file }),
    },
  });
}

/**
 * A Builder's or a Reviewer's session on the Claude Code Harness, run by the Agent SDK with the pinned binary as a subprocess: the
 * Factory's prompt and tools (the Pi's definitions, served by MCP in this process, executed in the Sandbox), none of the binary's own
 * tools, and none of the operator's own Claude Code configuration. A Reviewer's opinion is composed and preserved as on the Pi, its verdict
 * from the last assistant message streamed. Called only after the worker composition synced its start evidence.
 */
export async function executeSession(options: Options, invocation: Invocation, receipt: OutputReference) {
  const credential = await registeredCredential(options, invocation);
  // The client of the active MCP Profiles, opened for this activation and closed at its end: a resumed session never keeps it.
  const mcp = await builderMcp(options, invocation, invocation.signal);
  try {
    return await activation(options, invocation, receipt, credential, mcp);
  } finally {
    await mcp.close();
  }
}

/** The activation of a session whose credential is registered, with the tools of its active MCP Profiles (a Builder's only). */
async function activation(options: Options, invocation: Invocation, receipt: OutputReference, credential: ClaudeCodeCredential, mcp: BuilderMcp) {
  const { profile } = options;
  const { systemPrompt, prompt } = await factoryPrompts(invocation, profile.systemPrompt);
  const resumed = await sessionToResume(profile, invocation);
  const directories = await privateDirectories(profile.directory);
  const limits = invocationBudget(invocation);
  const ending = interruption(invocation, options.records);
  const { signal } = ending.abort;
  const budget = sessionBudget(limits, () => ending.close());
  const usage = usageRecord(profile.directory);
  const observer = createReadObserver({ bash: reviewerBashOffered(invocation) });
  const verdict = lastAssistantText();
  const allowed = toolsOf(options, invocation, signal, observer, ending.critical, mcp.tools);
  const roleTools = { ...allowed, tools: allowed.tools.map(definition => ending.track(definition)) };
  const announced = roleTools.tools.map(definition => announcedToolName(definition.name));
  const halted = () => roleTools.gate?.suspended() === true || roleTools.asked() !== undefined || roleTools.yielded();
  const stop = () => roleTools.swap() || halted();
  let failure: HarnessRequestFailure | undefined;
  // The binary writes a continued session in place until it exits: the session is reported only after every binary ended.
  const exits: Promise<unknown>[] = [];
  // The session, resuming `resume` when given; opened again, new, when the binary could not resume a Reviewer's copy.
  const open = (resume: { file: string } | undefined) => {
    const input = sessionInput(prompt);
    const session = harnessQuery({
      input: input.input,
      profile,
      credential,
      directories,
      abort: ending.abort,
      deadlineMs: limits.deadlineMs,
      systemPrompt,
      tools: roleTools.tools.map(definition => budget.tool(definition)),
      stop,
      exits,
      ...(resume && { resume }),
    });
    const turns = sessionTurns(
      session,
      announced,
      profile.modelId,
      halted,
      () => ending.halt(),
      found => {
        failure ??= found;
        ending.close();
      },
      message => {
        budget.observe(message);
        usage.observe(message);
        verdict.observe(message);
      },
    );
    return { input, session, turns };
  };
  const opened: ReturnType<typeof open>[] = [];
  let ended: Awaited<ReturnType<typeof builderTurns>> | undefined;
  // A Reviewer's attempt keeps its own resubmission requests, as its opinion records them.
  const attempt = reviewerAttempt();
  try {
    const first = await firstTurn(item => {
      const session = open(item);
      opened.push(session);
      return session;
    }, resumed);
    Object.assign(resumed, first.resumed);
    ended =
      invocation.context.role === 'builder'
        ? await builderTurns(first.turns, first.input, roleTools, options, invocation, signal)
        : await reviewerTurns(
            first.turns,
            first.input,
            attempt,
            () => verdict.text(),
            () => signal.aborted || failure !== undefined || budget.closure() !== undefined,
          );
  } catch (error) {
    if (!signal.aborted && !roleTools.asked()) throw error;
  } finally {
    ending.release();
    for (const { input, session } of opened) {
      input.close();
      session.close();
    }
    usage.close();
  }
  await Promise.all(exits);
  const { turns } = opened.at(-1)!;
  const ends = outcome(roleTools.asked(), roleTools.yielded(), completedNormally(signal, ended), ending.cause(), failure, turns.quota(), budget.closure());
  const sessionFile = await preservedSession(profile.directory, directories.config, turns.sessionId(), resumed.continued);
  if (invocation.context.role === 'builder') return { ...ends, receipt, sessionFile, ...builderFacts(roleTools.tools, mcp) };
  return {
    ...(await reviewerOpinion(options, invocation, ends, verdict.text(), { file: sessionFile, ...resumed.mode }, observer, attempt.requests)),
    receipt,
  };
}

/**
 * The session after its first turn, in which the binary announces its inventory. A Reviewer's copy the binary did not resume, announcing
 * none or another session, gives way to a new session, as on the Pi: `resumed` then says the earlier one was replaced.
 */
async function firstTurn<T extends { turns: { next(): Promise<unknown>; sessionId(): string | undefined } }>(
  open: (resume: { file: string } | undefined) => T,
  resumed: Awaited<ReturnType<typeof sessionToResume>>,
) {
  const first = open(resumed.continued);
  await first.turns.next();
  const copy = resumed.reviewerCopy;
  if (copy === undefined || first.turns.sessionId() === copy.sessionId) return { ...first, resumed };
  const opened = open(undefined);
  await opened.turns.next();
  const mode: SessionMode = { mode: 'replaced', from: resumed.mode.from, code: 'SESSION_OPEN_FAILED' };
  return { ...opened, resumed: { ...resumed, continued: undefined, mode } };
}

/** The tools of the session's role: the Builder's with those of its MCP Profiles, or a Reviewer's observed read and its `bash` when offered. */
function toolsOf(
  options: Options,
  invocation: Invocation,
  signal: AbortSignal,
  observer: ReturnType<typeof createReadObserver>,
  critical: (cause?: InterruptionCause) => void,
  mcp: readonly ToolDefinition[],
) {
  if (invocation.context.role === 'builder') return builderTools(options, invocation, signal, critical, mcp);
  return reviewerSessionTools(options, invocation, observer, () => critical());
}

/**
 * What a Builder's result tells beside its end, as on the Pi: the tools a continuation is matched against, which leave out those of the MCP
 * Profiles (activating a Profile does not void a preserved session), and the calls made to each MCP server, whatever the end.
 */
function builderFacts(tools: readonly ToolDefinition[], mcp: BuilderMcp) {
  const mcpCalls = mcpCallsOf(mcp);
  const sessionTools = tools.map(definition => definition.name).filter(name => !mcp.names.includes(name));
  return { sessionTools: sessionTools.sort(), ...(mcpCalls && { mcpCalls }) };
}

/** The session ended by itself, after a turn that succeeded, and no review round interrupted it. */
const completedNormally = (signal: AbortSignal, ended: Awaited<ReturnType<typeof builderTurns>> | undefined) =>
  !signal.aborted && ended?.interrupted === false && ended.result?.subtype === 'success';

/** The Harness failures that close a Reviewer's session with their own opinion code; any other one is a plain interruption. */
const reviewerClosures: Partial<Record<HarnessFailure, 'credential' | 'model' | 'quota' | 'credits' | 'rate'>> = {
  'credential-refused': 'credential',
  'model-not-found': 'model',
  'quota-limit': 'quota',
  'credits-exhausted': 'credits',
  'rate-limit': 'rate',
};

/** The Reviewer's opinion, composed and preserved as on the Pi, from how its session ended, its last message and the reads the Host observed. */
async function reviewerOpinion(
  options: Options,
  invocation: Invocation,
  ends: ReturnType<typeof outcome>,
  finalText: string | null,
  session: SessionMode & { file: string | null },
  observer: ReturnType<typeof createReadObserver>,
  resubmissions: ReviewerAttempt['requests'],
) {
  const { profile } = options;
  // A Reviewer's tools exist only with its review input.
  const review = invocation.review!;
  const status = ends.status === 'completed' ? ('completed' as const) : ('interrupted' as const);
  const closedBy =
    'budgetExhausted' in ends
      ? ends.budgetExhausted
      : 'providerUnavailable' in ends
        ? ('provider' as const)
        : 'harnessFailure' in ends
          ? reviewerClosures[ends.harnessFailure]
          : undefined;
  const composed = composeOpinion({
    role: invocation.context.role as Exclude<typeof invocation.context.role, 'builder'>,
    invocationId: invocation.context.invocationId,
    review,
    status,
    finalText,
    sessionFile: session.file,
    sessionMode: { mode: session.mode, from: session.from, code: session.code },
    model: { providerId: profile.providerId, modelId: profile.modelId },
    profile: { id: claudeCodeProfileId, modelBudget: invocation.modelBudget ?? null },
    host: observer.summary(review.required),
    resubmissions,
    ...(closedBy && { closedBy }),
    quotaResetsAt: 'quotaResetsAt' in ends ? ends.quotaResetsAt : undefined,
    ...('sdkError' in ends ? { sdkError: ends.sdkError } : {}),
  });
  return { status, sessionFile: session.file, opinion: await recordOpinion(options.records, invocation.context, composed) };
}

/**
 * How the activation ended: a Question wins, as on the Pi; then a stop at a tool boundary for a boot swap, unless something else ended the
 * session; otherwise completed, or interrupted with the cause a tool knew and the failure of a request to the model (with the quota's reset
 * when the subscription gave it). Whatever the end, whether a request ran in paid overage.
 */
function outcome(
  question: AskedQuestion | undefined,
  yielded: boolean,
  completed: boolean,
  cause: InterruptionCause | undefined,
  failure: HarnessRequestFailure | undefined,
  quota: { resetsAt?: string; overage?: true },
  closure: BudgetClosure | undefined,
) {
  const overage = quota.overage ? { overage: true as const } : {};
  if (question) return { status: 'question' as const, question, ...overage };
  if (yielded && completed) return { status: 'boot-swap' as const, ...overage };
  if (completed) return { status: 'completed' as const, ...overage };
  return { status: 'interrupted' as const, ...closure, ...(cause ? { cause } : {}), ...failed(failure, quota.resetsAt), ...overage };
}

/**
 * The failure of a request to the model as the result says it: a transient provider failure, or the Harness's own with the quota's reset or
 * the SDK error class of a rate limit.
 */
function failed(failure: HarnessRequestFailure | undefined, resetsAt: string | undefined) {
  if (!failure) return {};
  if (failure.failure === 'provider-unavailable') return { providerUnavailable: true as const };
  return {
    harnessFailure: failure.failure,
    ...(failure.failure === 'quota-limit' && resetsAt ? { quotaResetsAt: resetsAt } : {}),
    ...(failure.failure === 'rate-limit' && failure.sdkError ? { sdkError: failure.sdkError } : {}),
  };
}
