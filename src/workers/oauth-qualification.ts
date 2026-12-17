import type { ModelRuntime, ToolDefinition } from '#factory-pi';
import {
  builderBudgetMaximumFactor,
  builderBudgetV1,
  reviewerBudgetMaximumFactor,
  qualificationRequestsV1,
  reviewerBudgetV1,
  triagerBudgetV1,
  defaultWorkerThinkingLevel,
  type WorkerThinkingLevel,
} from '../contracts/index.js';

/**
 * Context window of the OAuth profile's gpt-6-luna sessions: the provider's input maximum
 * (https://developers.openai.com/api/docs/models/gpt-6-luna: 1,050,000 window, 922,000 input), replacing the Pi catalog's 272,000 for
 * `openai-responses`. The Pi compacts when the next request passes `contextWindow − reserveTokens`, so the window it is given is the
 * input maximum, not the total. Above 272,000 tokens the provider prices the whole request higher; accepted.
 */
export const oauthContextWindow = 922_000;

/** Invocation-local qualification limits, NOT an admission/billing scheduler.
 * Observed parsed bytes/deadline do not bound remote output, billing, RSS or
 * physical cessation. The built-in ChatGPT route omits max_output_tokens. */
export const oauthQualification = Object.freeze({
  requests: qualificationRequestsV1,
  tools: 1,
  promptBytes: 4096,
  contextBytes: 32768,
  toolBytes: 8192,
  providerBytes: 65536,
  deadlineMs: 30000,
});
/** Host-selected Builder start budget (ticket 09): a bounded, explicit envelope for one real Builder Execution with the skill pack.
 * Same native SDK/no-retry path; these are observation limits, NOT a billing cap, RSS bound or physical cessation.
 * Ticket 48 (operator decision 2026-11-19, pilot 35): 150 requests, 300 tool calls and 60 minutes, recorded in the release
 * (`productionProfile.limits.modelBudget.builderV1`); the old 60/120/30 was exhausted by every Builder of a Java code Ticket. The 60 minutes
 * are the budget's only time field, the SDK request timeout of EACH model request (spec §4.4/ticket 19: no worker clock in production). */
export const builderBudget = Object.freeze({
  requests: builderBudgetV1.requests,
  tools: builderBudgetV1.toolCalls,
  // The Factory adds its whole context to the Builder's prompt; its parts have the bounds they have, and the prompt has none of its own. The
  // 65.536 bytes of the bootstrap file are the only size the launch refuses, as WORKER_BOOTSTRAP_INVALID.
  promptBytes: Number.POSITIVE_INFINITY,
  // The Pi compacts the session itself; the model's context window, not a Host byte count, bounds the context.
  contextBytes: Number.POSITIVE_INFINITY,
  toolBytes: 262144,
  providerBytes: 16 * 1024 * 1024,
  deadlineMs: builderBudgetV1.requestTimeoutMinutes * 60 * 1000,
});
/** Ticket 48: a repository may adjust the Builder budget up to this factor of `builderBudget`; above it the configuration is refused. */
export { builderBudgetMaximumFactor };
/** Ticket 48: the per-repository Builder budget override (requests, tool calls, per-request timeout), as the Host passes it to the worker. */
export type BuilderBudgetOverride = { requests: number; tools: number; deadlineMs: number };
/** The per-repository override of `reviewer-v1`, in the same form. */
export type ReviewerBudgetOverride = BuilderBudgetOverride;
/** Whether an override stays inside [1, factor] of the release limits (whole numbers; the timeout in whole minutes). */
function overrideValid(value: BuilderBudgetOverride, release: QualificationLimits, factor: number): boolean {
  const within = (n: number, max: number) => Number.isSafeInteger(n) && n >= 1 && n <= max;
  return (
    within(value.requests, release.requests * factor) &&
    within(value.tools, release.tools * factor) &&
    within(value.deadlineMs, release.deadlineMs * factor) &&
    value.deadlineMs % 60000 === 0
  );
}
/** Whether a Builder override stays inside [1, 8x] of the release values. */
export const builderBudgetOverrideValid = (value: BuilderBudgetOverride) => overrideValid(value, builderBudget, builderBudgetMaximumFactor);
/** Host-selected reviewer budget: one bounded Standards or Spec opinion over a handed-off proposal, read-only tools. Same native
 * SDK/no-retry path; observation limits, NOT a billing cap. The reviewers share the Execution and its Slot (no own budget/Slot).
 * 48 requests, 160 tool calls and 30 minutes, fixed by the operator and recorded in the release
 * (`productionProfile.limits.modelBudget.reviewerV1`); the old 24/80/15 was exhausted by the Spec review of a medium change. A Reviewer
 * on Claude Code has the same numbers, with what that Harness does not measure (`reviewerBudgetV1`). */
export const reviewerBudget = Object.freeze({
  requests: reviewerBudgetV1.requests,
  tools: reviewerBudgetV1.toolCalls,
  promptBytes: 16384,
  // The Pi compacts the session itself; the model's context window, not a Host byte count, bounds the context.
  contextBytes: Number.POSITIVE_INFINITY,
  toolBytes: 262144,
  providerBytes: 16 * 1024 * 1024,
  deadlineMs: reviewerBudgetV1.requestTimeoutMinutes * 60 * 1000,
});
/** The budget of one attempt of a Triager (`triager-v1`). Its first prompt carries the `triage` skill and the whole Ticket
 * with every comment, hence the larger prompt bound; same observation limits otherwise, never a billing cap. */
export const triagerBudget = Object.freeze({
  requests: triagerBudgetV1.requests,
  tools: triagerBudgetV1.toolCalls,
  promptBytes: 1024 * 1024,
  contextBytes: 4 * 1024 * 1024,
  toolBytes: 262144,
  providerBytes: 16 * 1024 * 1024,
  deadlineMs: triagerBudgetV1.requestTimeoutMinutes * 60 * 1000,
});
/** The budget of ONE Retrospector session (`retro-v1`): the first prompt carries the `retro` skill and the listing of the handed Works, and
 * the index of each Work is read with the tools, so the prompt bound is the Triager's; same observation limits, never a billing cap. */
export const retroBudget = Object.freeze({ ...triagerBudget });
export type QualificationLimits = {
  readonly requests: number;
  readonly tools: number;
  readonly promptBytes: number;
  readonly contextBytes: number;
  readonly toolBytes: number;
  /** The bytes of the provider's stream events of ONE response (one model request), never their sum over the session. */
  readonly providerBytes: number;
  readonly deadlineMs: number;
};
/** An OAuth session's first prompt fits the prompt bound of its limits (UTF-8 bytes); above it the worker closes before auth. The Builder
 * holds no bound of its own: its prompt arrives whole, however large (the repository's environment and its own parts bound it). */
export const promptWithinLimits = (prompt: string, limits: QualificationLimits) => Buffer.byteLength(prompt) <= limits.promptBytes;
/** Budgets of the roles added after the Builder and the Reviewers, by `role:budget`. */
const roleBudgets: Readonly<Record<string, QualificationLimits>> = { 'triager:triager-v1': triagerBudget, 'retro:retro-v1': retroBudget };
const laterRoleBudget = (role: string, modelBudget: string | undefined) => roleBudgets[`${role}:${modelBudget}`] ?? oauthQualification;
/** Host policy -> limits; a budget never applies to a role it was not made for. A repository override (validated again here: never above
 * 8x) replaces only requests/tools/request timeout of `builder-v1` for the Builder or of `reviewer-v1` for Standards/Spec; an override
 * anywhere else, or an invalid one, refuses the activation. */
export function budgetFor(role: string, modelBudget: string | undefined, override?: BuilderBudgetOverride): QualificationLimits {
  const release =
    modelBudget === 'builder-v1' && role === 'builder'
      ? { limits: builderBudget, factor: builderBudgetMaximumFactor }
      : modelBudget === 'reviewer-v1' && (role === 'standards' || role === 'spec')
        ? { limits: reviewerBudget, factor: reviewerBudgetMaximumFactor }
        : null;
  if (override !== undefined && (!release || !overrideValid(override, release.limits, release.factor))) throw new Error('WORKER_BUDGET_INVALID');
  if (!release) return laterRoleBudget(role, modelBudget);
  return override ? Object.freeze({ ...release.limits, ...override }) : release.limits;
}
/** The limits of one activation: its Host policy with the repository override of its own role; an override of the other role refuses it. */
export function invocationBudget(invocation: {
  context: { role: string };
  modelBudget?: string | undefined;
  builderBudget?: BuilderBudgetOverride | undefined;
  reviewerBudget?: ReviewerBudgetOverride | undefined;
}): QualificationLimits {
  const builder = invocation.context.role === 'builder';
  if ((builder ? invocation.reviewerBudget : invocation.builderBudget) !== undefined) throw new Error('WORKER_BUDGET_INVALID');
  return budgetFor(invocation.context.role, invocation.modelBudget, builder ? invocation.builderBudget : invocation.reviewerBudget);
}
/** #109: the byte limit that closed a qualified session. */
export type QualificationLimit = 'tool-bytes' | 'context' | 'provider-bytes';
/** The provider's own refusal of a request above the model's context window (OpenAI Responses wording). */
const contextOverflow = /context[_ ]length[_ ]exceeded|exceeds the context window|maximum context length/i;
/** What the Pi sees instead of the raw provider text: fixed, and matched by its own overflow detection. */
const overflowMessage = 'Your input exceeds the context window of this model.';
/** The bytes of a value as JSON, as every byte bound of a session measures it. */
export const size = (value: unknown) => Buffer.byteLength(JSON.stringify(value) ?? '');
const unavailable = () => new Error('WORKER_QUALIFICATION_CLOSED');
type Stream = ReturnType<ModelRuntime['streamSimple']>;
type Message = Awaited<ReturnType<Stream['result']>>;
const isFailure = (message: Message) => message.stopReason === 'error' || message.stopReason === 'aborted' || message.errorMessage !== undefined;
const refusedAsTooLarge = (message: Message) => message.stopReason === 'error' && contextOverflow.test(message.errorMessage ?? '');
/** The one model a qualified session may ask: the OAuth profile's, or the opencode-go model of an API-key profile. */
export type QualifiedModel = { provider: string; id: string; api: string };
const oauthModel: QualifiedModel = { provider: 'openai', id: 'gpt-6-luna', api: 'openai-responses' };
/** A failed response without any provider text: only its usage and time survive. */
const closedMessage = (message: Message, model: QualifiedModel): Message => ({
  role: 'assistant',
  content: [],
  api: model.api as Message['api'],
  provider: model.provider,
  model: model.id,
  usage: structuredClone(message.usage),
  stopReason: 'error',
  errorMessage: 'WORKER_SESSION_CLOSED_BY_HOST',
  timestamp: message.timestamp,
});

/** Qualifies a production session (OAuth or API key) of the `qualified` model. Native agent/accumulator/stream retained. Only this
 * runtime instance's public request/stream boundaries are narrowed before auth and persistence. */
export function qualifySession(
  runtime: ModelRuntime,
  signal: AbortSignal,
  publicInputIsSafe: () => boolean,
  abort: () => void,
  limits: QualificationLimits = oauthQualification,
  thinkingLevel: WorkerThinkingLevel = defaultWorkerThinkingLevel,
  qualified: QualifiedModel = oauthModel,
  /** An API-key session's own `fetch` for its provider requests and the wait its last error response asked for (absent: the provider's
   * default `fetch`). */
  provider?: { fetch: typeof fetch; retryAfterSeconds: () => number | undefined },
) {
  const providerFetch = provider?.fetch;
  const providerRetryAfter = provider?.retryAfterSeconds;
  let requests = 0,
    tools = 0,
    failed = false;
  // Ticket 48: which count of the budget closed the session (Host fact, never a model claim); null = closed for another reason or open.
  let exhausted: 'requests' | 'tools' | null = null;
  // Ticket 57: a model request ended in error while the Host had NOT aborted this session (provider, transport or credential failure inside
  // the request). Host fact for the result's cause; the native SDK never retries it (maxRetries 0, SDK retry disabled).
  let providerFailed = false;
  // The provider's own text of that failure, kept in this process only to classify it (never in the session, a record or a result).
  let providerError: string | undefined;
  // #109: which byte limit closed the session (Host fact); null = closed for another reason or open.
  let limit: QualificationLimit | null = null;
  // The last model response was the provider's context-window refusal: the Pi compacts and retries once; if the session ends on it, the
  // context closed the session.
  let overflowed = false;
  const over = (bytes: number, max: number, name: QualificationLimit) => {
    if (bytes <= max) return false;
    if (!failed) limit = name;
    return true;
  };
  const close = () => {
    failed = true;
    abort();
    return unavailable();
  };
  const check = () => {
    if (failed || signal.aborted || !publicInputIsSafe()) throw close();
  };
  const safeMessage = (message: Message): Message => {
    if (!isFailure(message)) {
      overflowed = false;
      return structuredClone(message);
    }
    if (!failed && !signal.aborted && refusedAsTooLarge(message)) {
      overflowed = true;
      return { ...closedMessage(message, qualified), errorMessage: overflowMessage };
    }
    if (!failed && message.stopReason !== 'aborted' && !signal.aborted) {
      providerFailed = true;
      providerError = message.errorMessage;
    }
    failed = true;
    // Ticket 60: a closed label either way; a Host abort or Host close (budget, owner, critical tool) is never labelled the provider's.
    return { ...closedMessage(message, qualified), errorMessage: providerFailed ? 'WORKER_PROVIDER_UNAVAILABLE' : 'WORKER_SESSION_CLOSED_BY_HOST' };
  };

  const native = runtime.streamSimple.bind(runtime);
  runtime.streamSimple = (model, context, options) => {
    // Freeze/count BEFORE calling native (whose lazy setup begins auth immediately).
    const count = ++requests;
    check();
    if (count > limits.requests && !failed) exhausted = 'requests';
    if (
      count > limits.requests ||
      model.provider !== qualified.provider ||
      model.id !== qualified.id ||
      model.api !== qualified.api ||
      over(size(context), limits.contextBytes, 'context')
    )
      throw close();
    // The provider byte limit measures ONE response: each request counts its own stream events from zero, and the session has no limit on
    // their sum (its requests, tool calls and request timeout bound it).
    let providerBytes = 0;
    const stream = native(model, context, {
      signal: options?.signal ? AbortSignal.any([signal, options.signal]) : signal,
      ...(options?.sessionId === undefined ? {} : { sessionId: options.sessionId }),
      maxRetries: 0,
      timeoutMs: limits.deadlineMs,
      // The provider's short prompt cache keyed by the session: each request resends the whole conversation.
      cacheRetention: 'short',
      // #48: the role's reasoning level is a Host fact of every request, never whatever the session happened to pass.
      reasoning: thinkingLevel,
      ...(providerFetch ? { fetch: providerFetch } : {}),
      async onProviderStreamEvent(data) {
        providerBytes += size(data); // awaited by native Responses BEFORE normalization
        check();
        if (over(providerBytes, limits.providerBytes, 'provider-bytes')) throw close();
      },
    });
    const push = stream.push.bind(stream),
      end = stream.end.bind(stream);
    stream.push = event => {
      // Snapshot every partial: native output is a mutable reference later
      // decorated with raw HTTP errors. Never expose it to session listeners.
      if (event.type === 'error') push({ type: 'error', reason: 'error', error: safeMessage(event.error) });
      else if (event.type === 'done') push({ ...event, message: safeMessage(event.message) });
      else {
        const snapshot = structuredClone(event);
        if ('partial' in snapshot) snapshot.partial = safeMessage(snapshot.partial);
        push(snapshot);
      }
    };
    stream.end = result => end(result === undefined ? undefined : safeMessage(result));
    return stream;
  };
  return {
    check,
    failed: () => failed || overflowed,
    exhausted: () => exhausted,
    providerFailed: () => providerFailed,
    providerError: () => providerError,
    /** The wait the provider's last error response asked for, when the session has its own `fetch` and the response gave one. */
    providerRetryAfter: () => providerRetryAfter?.(),
    limit: () => limit ?? (overflowed ? ('context' as const) : null),
    tool(tool: ToolDefinition): ToolDefinition {
      return {
        ...tool,
        async execute(...args) {
          const count = ++tools; // before delegate/adapter, including concurrent calls
          check();
          if (count > limits.tools && !failed) exhausted = 'tools';
          if (count > limits.tools || over(size(args[1]), limits.toolBytes, 'tool-bytes')) throw close();
          const [callId, input, callerSignal, onUpdate, context] = args;
          const toolSignal = callerSignal ? AbortSignal.any([signal, callerSignal]) : signal;
          const checkTool = () => {
            check();
            if (toolSignal.aborted) throw close();
          };
          const update: typeof onUpdate = onUpdate
            ? result => {
                checkTool();
                if (over(size(result), limits.toolBytes, 'tool-bytes')) throw close();
                onUpdate(result);
              }
            : undefined;
          checkTool();
          // #109: `structuredContent` (the SDK bash's full output, up to 1 MiB) never enters the session or the model context; it is
          // dropped (the full output stays in the Host spill file) and only what the model receives is measured.
          const { structuredContent: _full, ...result } = await tool.execute(callId, input, toolSignal, update, context);
          checkTool();
          if (over(size(result), limits.toolBytes, 'tool-bytes')) throw close();
          return result;
        },
      };
    },
  };
}
