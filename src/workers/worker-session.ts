import { join } from 'node:path';
import { profileSessionsDirectory } from '../platform/host/index.js';
import { fileURLToPath } from 'node:url';
import { openFactoryOAuth } from './factory-oauth.js';
import { builderMcp, mcpCallsOf, noMcp } from './builder-mcp.js';
import { invocationBudget, oauthContextWindow, promptWithinLimits, qualifySession, type QualificationLimit } from './oauth-qualification.js';
import { editOffered } from './session-ref.js';
import {
  createAgentSession,
  createExtensionRuntime,
  createSyntheticSourceInfo,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type PromptTemplate,
  type ResourceLoader,
  type Skill,
  type ToolDefinition,
} from '#factory-pi';
import { loadSkillPack, skillPack, skillPackForRole } from './skill-pack.js';
import type { ToolProjection } from '../sandbox/index.js';
import type { createRecords, OutputReference } from '../records/index.js';
import { reviewerRead } from './read.js';
import { reviewerReadLineBytes } from './read-limits.js';
import { builderWrite } from './write.js';
import { builderBash } from './bash.js';
import { builderEdit } from './edit.js';
import { bootSwapRefusal, verifyContinuedCopy, type ReviewerProfile, type Invocation } from './worker-start.js';
import type { ApiKeyProfile } from './harness/types.js';
import { opencodeGoUsage, providerFailureOf, readOpencodeGoCredential } from './opencode-go.js';
import { openaiFailureOf, type ProviderFailure, type ProviderFailureClass } from './provider-failure.js';
import { recordedAskUser, type AskedQuestion, type QuestionChannel } from './ask-user.js';
import { recordedTicketNote } from './builder-note.js';
import { builderHandoff, dueRound, reviewRound, suspendable, type BuilderDirective, type HandoffEvent } from './builder-handoff.js';
import { ticketTools } from './read-ticket.js';
import {
  composeOpinion,
  createReadObserver,
  type SessionMode,
  observedRead,
  recordOpinion,
  reviewerAttempt,
  reviewerBashOffered,
  takeResubmissionTurn,
} from './review.js';
import { reviewerTools } from './reviewer-tools.js';
import {
  defaultWorkerThinkingLevel,
  effectDescriptionLimit,
  effectTextWithheld,
  modelProfileField,
  type InterruptionCause,
  type WorkerThinkingLevel,
} from '../contracts/index.js';
export type { BuilderDirective, HandoffEvent } from './builder-handoff.js';

type Options = {
  profile: ReviewerProfile;
  sandbox: ToolProjection;
  records: Awaited<ReturnType<typeof createRecords>>;
  oauth?: {
    factoryRoot: string;
    acknowledgeSecrets(values: readonly string[]): Promise<void>;
    registerSecret(value: string): void;
    publicInputIsSafe(): boolean;
  };
  questions?: QuestionChannel;
  /** Builder with a `handoff` policy: notifies the suspended handoff and waits for the Host directive (review results). */
  onHandoff?: (event: HandoffEvent) => Promise<BuilderDirective>;
  /**
   * v2 ticket 09 (V2-13), Builder only: aborts when the Host says the boot crossed its rotation margin. The session is not interrupted
   * by it: the call in flight returns first, then no further model request or tool call starts and the activation ends `boot-swap` with
   * its session preserved (the swap notice continues it).
   */
  bootSwap?: AbortSignal;
};

/** The tools a Builder's own session adds beyond its file tools: the one that records a Nota do Builder, which no other role is offered. */
function noteTools(
  context: Invocation['context'],
  records: Awaited<ReturnType<typeof createRecords>>,
  critical: () => void,
): { tool: ToolDefinition; name: string }[] {
  return context.role === 'builder' ? [{ tool: recordedTicketNote(context, records, critical), name: 'ticket_note' }] : [];
}

/** Opens the owner's copy of a preserved Builder session only if it is the expected file (name, private regular file, hash and header id). */
async function reopenSession(sessionsDirectory: string, expected: { file: string; sha256: string; sessionId: string }) {
  await verifyContinuedCopy(sessionsDirectory, expected);
  const manager = SessionManager.open(expected.file, sessionsDirectory, '/workspace');
  if (manager.getSessionId() !== expected.sessionId || manager.getSessionFile() !== expected.file || manager.getHeader()?.version !== 3)
    throw new Error('WORKER_SESSION_INVALID');
  return manager;
}

/** #48: the reasoning level of this profile's sessions: the role's configured level, or the release default (maximum) when absent. */
export const thinkingLevelOf = (profile: ReviewerProfile): WorkerThinkingLevel =>
  ('thinkingLevel' in profile ? profile.thinkingLevel : undefined) ?? defaultWorkerThinkingLevel;

/**
 * Why a freshly created SDK session must not run: it is not the profile's model, or a production model does not run at exactly the
 * profile's reasoning level (`qualified`: the OAuth or the API-key profile). The SDK clamps silently when a model lacks a level, so a clamp
 * refuses the session instead of running it with another level. A legacy fixture model keeps the nearest level it declares.
 */
export function sessionRefusal(
  session: { model?: { provider: string; id: string } | undefined; thinkingLevel: string },
  profile: ReviewerProfile,
  qualified: boolean,
): 'WORKER_MODEL_MISMATCH' | 'WORKER_THINKING_LEVEL_UNSUPPORTED' | undefined {
  if (session.model?.provider !== profile.providerId || session.model.id !== profile.modelId) return 'WORKER_MODEL_MISMATCH';
  if (qualified && session.thinkingLevel !== thinkingLevelOf(profile)) return 'WORKER_THINKING_LEVEL_UNSUPPORTED';
  return undefined;
}

/** How a Pi profile reaches its model: the Factory's OAuth login, the API key of its credential file, or a legacy fixture's own key. */
const authOf = (profile: ReviewerProfile) => ('apiKey' in profile ? ('legacy' as const) : profile.auth);

/**
 * The profile's catalog model, refused as configuration when it is not there or a production profile cannot speak its API: the OAuth one
 * speaks only `openai-responses`, the API-key one only the API its profile names.
 */
export function catalogModel(runtime: ModelRuntime, profile: ReviewerProfile, oauth: boolean) {
  const model = runtime.getModel(profile.providerId, profile.modelId);
  if (!model) throw new Error('WORKER_MODEL_NOT_FOUND');
  if (oauth && model.api !== 'openai-responses') throw new Error('WORKER_MODEL_OAUTH_UNSUPPORTED');
  if (authOf(profile) === 'api-key' && model.api !== ('api' in profile ? profile.api : undefined)) throw new Error('WORKER_MODEL_NOT_FOUND');
  return model;
}

/**
 * The API key of an API-key profile, read from its credential file and registered as a secret here and with the boot owner before any
 * model request, so no record, session or result can carry it.
 */
async function registeredApiKey(profile: ReviewerProfile, records: Options['records'], owner: Options['oauth']): Promise<string | undefined> {
  if (authOf(profile) !== 'api-key') return undefined;
  const { value } = await readOpencodeGoCredential((profile as ApiKeyProfile).credentialFile);
  records.registerSecret(value);
  owner!.registerSecret(value);
  await owner!.acknowledgeSecrets([value]);
  if (!owner!.publicInputIsSafe()) throw new Error('WORKER_BOOTSTRAP_INVALID');
  return value;
}

/**
 * Gives the runtime the key of the profile: a legacy fixture's own provider and key, or the API key of the credential file for the
 * provider's own definition in the Pi catalog. The key stays in this runtime's memory (the profile's auth.json is never written).
 */
async function registerKey(runtime: ModelRuntime, profile: ReviewerProfile, apiKey: string | undefined, signal: AbortSignal) {
  if ('apiKey' in profile) {
    runtime.registerProvider(profile.providerId, profile.provider);
    await runtime.setRuntimeApiKey(profile.providerId, profile.apiKey, { signal });
  }
  if (apiKey !== undefined) await runtime.setRuntimeApiKey(profile.providerId, apiKey, { signal });
}

/** The one model a qualified session may ask: its profile's provider, model and API. */
const qualifiedModel = (profile: ReviewerProfile) => ({
  provider: profile.providerId,
  id: profile.modelId,
  api: 'api' in profile ? profile.api : 'openai-completions',
});

/**
 * What a provider failure of a production session (the OAuth login's `openai-responses`, or the API key's opencode-go) says to Control, by
 * the class the Pi's facts give it (`provider-failure`): a refused credential or an unknown model, a used-up quota (with the reset the
 * provider or the usage endpoint gives), an explicit lack of credits, a rate limit of the provider with the quota left, or another permanent
 * refusal, each a Harness failure; a recognised unavailability of the provider; else nothing: an ambiguous failure is no class and
 * authorizes no switch. A 429 of opencode-go is a used-up quota when its body says so or the usage endpoint reports a meter `rate-limited`;
 * a usage request that failed never changes what the body said.
 */
type ProviderRefusalEnd = {
  harnessFailure: ProviderFailureClass;
  /** The refusal's status and API message (filtered, bounded), only where the operator fixes it: never of a limit, credits or rate. */
  cause?: InterruptionCause;
  quotaResetsAt?: string;
};
type ProviderOutcome = { providerUnavailable: true } | { ambiguous: true } | ProviderRefusalEnd;
async function providerOutcome(
  profile: ReviewerProfile,
  error: string | undefined,
  key: string | undefined,
  records: Options['records'],
  signal: AbortSignal,
): Promise<ProviderOutcome> {
  const failure = authOf(profile) === 'api-key' ? providerFailureOf(error) : openaiFailureOf(error, Date.now());
  if (failure.kind === 'unavailable') return { providerUnavailable: true as const };
  if (failure.kind === 'ambiguous') return { ambiguous: true as const };
  const cause = refusalCause(failure, records);
  const end = (harnessFailure: ProviderFailureClass, resetsAt?: string): ProviderRefusalEnd => ({
    harnessFailure,
    ...(cause ? { cause } : {}),
    ...(resetsAt ? { quotaResetsAt: resetsAt } : {}),
  });
  if (key === undefined || !['quota-limit', 'rate-limit', 'provider-refused'].includes(failure.kind)) return end(failure.kind, failure.resetsAt);
  // Only opencode-go has a usage endpoint, asked with the same key: whatever 4xx but a refused key (the 429, the 402) its meters call a
  // used-up quota is one, with the renewal that frees them all; a query that failed or finds none keeps what the answer said.
  const usage = await opencodeGoUsage(key, signal);
  if (usage.kind !== 'exhausted') return end(failure.kind);
  return end('quota-limit', usage.resetsAt ?? undefined);
}
/**
 * The provider-refusal cause of a failure the operator must read to fix (a refused credential, an unknown model, a request refused for good;
 * and, with opencode-go, whatever the API said), the message secret-filtered and bounded, never the raw text; none for a failure with no
 * HTTP status and for a limit, credits or rate failure of the OpenAI path, whose class says it all.
 */
function refusalCause(failure: Extract<ProviderFailure, { status: number | null }>, records: Options['records']): InterruptionCause | undefined {
  if (failure.status === null || failure.message === undefined) return undefined;
  let message = effectTextWithheld;
  try {
    message = records.filterText(failure.message).slice(0, effectDescriptionLimit);
  } catch {
    /* withheld, never the raw text */
  }
  return { kind: 'provider-refusal', status: failure.status, message };
}

/** The profile's catalog model; an OAuth session gets the Factory's context window instead of the catalog's. */
export function sessionModel(runtime: ModelRuntime, profile: ReviewerProfile, oauth: boolean) {
  const model = catalogModel(runtime, profile, oauth);
  return oauth ? { ...model, contextWindow: oauthContextWindow } : model;
}

/** Why an interrupted qualified session closed (Host facts, never a model claim). Ticket 48: its own request/tool count. Ticket 57: a model
 * request failed without a Host abort (reviewers too: their cause reaches Control in the opinion code). #109: a byte limit (tool result,
 * context, provider stream), never masked as a plain interruption. */
function closure(qualification: ReturnType<typeof qualifySession> | undefined) {
  const budgetExhausted = qualification?.exhausted() ?? null;
  return { budgetExhausted, providerUnavailable: !budgetExhausted && qualification?.providerFailed() === true, limitExceeded: qualification?.limit() ?? null };
}
/**
 * The closure of an interrupted qualified session: a production session (OAuth or API key) tells a refusal, a limit and a lack of credits of
 * its provider from its unavailability, and from a failure no class explains, which is neither (`providerUnavailable` false, no `harness`).
 */
async function closureOf(
  profile: ReviewerProfile,
  qualification: ReturnType<typeof qualifySession> | undefined,
  apiKey: string | undefined,
  records: Options['records'],
  signal: AbortSignal,
) {
  const closed = closure(qualification);
  if (!closed.providerUnavailable || authOf(profile) === 'legacy') return { ...closed, harness: undefined };
  const outcome = await providerOutcome(profile, qualification?.providerError(), apiKey, records, signal);
  const harness = 'harnessFailure' in outcome ? outcome : undefined;
  return { ...closed, providerUnavailable: 'providerUnavailable' in outcome, harness };
}
/** Why a Reviewer's session closed: its own budget count, its provider's refusal (with the reset or the API message) or a failed request. */
function reviewerClosure(budgetExhausted: 'requests' | 'tools' | null, providerUnavailable: boolean, harness: ProviderRefusalEnd | undefined) {
  if (budgetExhausted) return { closedBy: budgetExhausted };
  if (harness) return { closedBy: reviewerClosures[harness.harnessFailure], quotaResetsAt: harness.quotaResetsAt, providerRefusal: harness.cause };
  return providerUnavailable ? { closedBy: 'provider' as const } : {};
}
function builderClosure(
  budgetExhausted: 'requests' | 'tools' | null,
  providerUnavailable: boolean,
  limitExceeded: QualificationLimit | null,
  cause: InterruptionCause | undefined,
  harness?: ProviderRefusalEnd,
) {
  // A tool's cause is set only by a critical tool failure, which always ends the session as interrupted; else the provider's refusal.
  const known = cause ?? harness?.cause;
  return {
    ...(budgetExhausted ? { budgetExhausted } : {}),
    ...(providerUnavailable ? { providerUnavailable: true as const } : {}),
    ...(limitExceeded ? { limitExceeded } : {}),
    ...(known ? { cause: known } : {}),
    ...harnessEnd(harness),
  };
}

/** What a Builder's result says of its provider's refusal: the Harness failure, the quota's reset (when given). The cause goes with the closure. */
const harnessEnd = (harness: ProviderRefusalEnd | undefined) =>
  harness ? { harnessFailure: harness.harnessFailure, ...(harness.quotaResetsAt ? { quotaResetsAt: harness.quotaResetsAt } : {}) } : {};
/** Why a Reviewer's session closed when its provider refused it. */
const reviewerClosures = {
  'credential-refused': 'credential',
  'model-not-found': 'model',
  'quota-limit': 'quota',
  'credits-exhausted': 'credits',
  'rate-limit': 'rate',
  'provider-refused': 'refused',
} as const;

const reviewerToolNames = (invocation: Invocation) => (reviewerBashOffered(invocation) ? ['read', 'bash'] : ['read']);

/** Called only after the worker composition has synced its start evidence. */
export async function executeSession(options: Options, invocation: Invocation, receipt: OutputReference) {
  const copyOutput = invocation.copyOutput === true;
  const { profile } = options;
  if (invocation.signal.aborted) throw new Error('STALE_TOOL_CONTEXT');
  const qualificationAbort = new AbortController();
  const auth = authOf(profile);
  const oauth = auth === 'factory-oauth';
  // The production profiles (OAuth and API key) run inside the qualification: the activation's budget and the profile's one model.
  const qualified = auth !== 'legacy';
  // After a question no further model request or tool runs in this activation (spec §5.5: the activation ends, nothing waits).
  let asked: AskedQuestion | undefined;
  // v2 ticket 09: set once this activation yielded for a boot swap (at a call boundary, never in the middle of a call).
  let yielded = false;
  const swapDue = () => options.bootSwap?.aborted === true && invocation.context.role === 'builder';
  const limits = invocationBudget(invocation);
  const role = invocation.context.role;
  if (invocation.handoff !== undefined && (role !== 'builder' || !options.onHandoff)) throw new Error('WORKER_HANDOFF_UNAVAILABLE');
  // No implicit clock cut (spec §4.4): only an explicit Host deadline bounds the activation, and the Execution-level clock is the
  // repository's optional timeout enforced by the controller. `limits` still bounds requests/tools/bytes (request timeout included).
  const deadline = invocation.deadlineMs === undefined ? [] : [AbortSignal.timeout(invocation.deadlineMs)];
  const signal = qualified ? AbortSignal.any([invocation.signal, qualificationAbort.signal, ...deadline]) : invocation.signal;
  if (qualified && (!options.oauth || !promptWithinLimits(invocation.prompt, limits))) throw new Error('WORKER_QUALIFICATION_CLOSED');
  const apiKey = await registeredApiKey(profile, options.records, options.oauth);
  // Explicit Factory resources only: the verified pack (guest-readable copies under /artifacts) or nothing; never a personal profile.
  // One pack serves every role: the session is offered only the skills and prompts its manifest gives this role.
  const selected = invocation.skillPack !== undefined ? skillPack(invocation.skillPack) : undefined;
  const loaded = selected ? await loadSkillPack(selected.directory, selected.id) : undefined;
  if (loaded && loaded.id !== selected!.id) throw new Error('WORKER_SKILL_PACK_DRIFT');
  const pack = selected && loaded ? { ...skillPackForRole(loaded, invocation.context.role), location: selected } : undefined;
  const source = (location: { id: string; guestDirectory: string }, path: string) =>
    createSyntheticSourceInfo(`${location.guestDirectory}/${path}`, {
      source: `factory:${location.id}`,
      scope: 'temporary',
      origin: 'package',
    });
  const skills: Skill[] = pack
    ? pack.skills.map(skill => ({
        name: skill.name,
        description: skill.description,
        filePath: `${pack.location.guestDirectory}/${skill.path}`,
        baseDir: `${pack.location.guestDirectory}/${skill.path.replace(/\/SKILL\.md$/, '')}`,
        sourceInfo: source(pack.location, skill.path),
        disableModelInvocation: !skill.modelInvocation,
      }))
    : [];
  const prompts: PromptTemplate[] = pack
    ? pack.prompts.map(prompt => ({
        name: prompt.name,
        description: prompt.description,
        content: prompt.content,
        filePath: `${pack.location.guestDirectory}/${prompt.path}`,
        sourceInfo: source(pack.location, prompt.path),
      }))
    : [];
  const store = oauth
    ? await openFactoryOAuth({
        factoryRoot: options.oauth!.factoryRoot,
        excludedRoots: {
          source: fileURLToPath(new URL('../../../', import.meta.url)).replace(/\/$/, ''),
          guest: join(options.oauth!.factoryRoot, 'environments'),
          profiles: [join(options.oauth!.factoryRoot, 'r')],
        },
        records: { registerSecret: options.oauth!.registerSecret },
        acknowledgeSecrets: async values => {
          await options.oauth!.acknowledgeSecrets(values);
          if (!options.oauth!.publicInputIsSafe()) throw new Error('WORKER_BOOTSTRAP_INVALID');
        },
        profileDirectory: profile.directory,
        signal,
      })
    : undefined;
  try {
    const runtime = await ModelRuntime.create({
      ...(store ? { credentials: store.credentials } : { authPath: join(profile.directory, 'auth.json') }),
      modelsPath: null,
      modelsStorePath: join(profile.directory, 'models-store.json'),
      allowModelNetwork: false,
      refreshOnCreate: false,
      signal,
    });
    // Builder only: the client of the repository's active MCP Profiles, in this process; closed with the runtime.
    let mcp = noMcp;
    try {
      await registerKey(runtime, profile, apiKey, signal);
      const qualification = qualified
        ? qualifySession(
            runtime,
            signal,
            options.oauth!.publicInputIsSafe,
            () => qualificationAbort.abort(),
            limits,
            thinkingLevelOf(profile),
            qualifiedModel(profile),
          )
        : undefined;
      // After a question: no further model request of this activation, whatever the profile (outermost wrapper, before any auth/network).
      const stream = runtime.streamSimple.bind(runtime);
      runtime.streamSimple = (...args: Parameters<typeof stream>) => {
        if (asked) throw new Error('ACTIVATION_ENDED_AFTER_QUESTION');
        // v2 ticket 09: the boundary between a returned call and the next model request. A session suspended for review is left alone
        // until its results arrive.
        if (yielded || swapDue()) {
          yieldForSwap();
          throw new Error('ACTIVATION_YIELDED_FOR_BOOT_SWAP');
        }
        return stream(...args);
      };
      qualification?.check();
      const model = sessionModel(runtime, profile, oauth);
      const resourceLoader: ResourceLoader = {
        getExtensions: () => ({ extensions: [], errors: [], runtime: createExtensionRuntime() }),
        getSkills: () => ({ skills, diagnostics: [] }),
        getPrompts: () => ({ prompts, diagnostics: [] }),
        getThemes: () => ({ themes: [], diagnostics: [] }),
        getAgentsFiles: () => ({ agentsFiles: [] }),
        getSystemPrompt: () => profile.systemPrompt,
        getSystemPromptSource: () => undefined,
        getAppendSystemPrompt: () => [],
        getAppendSystemPromptSources: () => [],
        extendResources() {
          // The role's resources are fixed by its profile: there is nothing to extend.
        },
        async reload() {
          // The role's resources are fixed by its profile: there is nothing to reload.
        },
      };
      // Ticket 11: a Builder continuation reopens the owner's copy of the preserved session (same identity/hash, inside THIS profile only).
      // Ticket 13: a later reviewer round continues its earlier session (owner-copied into this profile) when it opens as a /workspace session.
      // Otherwise a new session. Never a personal or another worker's session directory.
      const sessions = profileSessionsDirectory(profile.directory);
      const requested = role !== 'builder' ? invocation.review?.session : undefined;
      let sessionMode: SessionMode = requested
        ? { mode: requested.mode, from: requested.from, code: requested.mode === 'replaced' ? requested.code : null }
        : { mode: 'new', from: null, code: null };
      let manager: SessionManager;
      if (invocation.continuedSession) manager = await reopenSession(sessions, invocation.continuedSession);
      else
        try {
          if (requested?.mode !== 'continued' || !requested.file.startsWith(`${sessions}/`)) throw new Error('new');
          manager = SessionManager.open(requested.file, sessions);
          if (manager.getCwd() !== '/workspace' || manager.getSessionFile() !== requested.file) throw new Error('SESSION_INCOMPATIBLE');
        } catch (error) {
          if (requested?.mode === 'continued')
            sessionMode = {
              mode: 'replaced',
              from: requested.from,
              code: error instanceof Error && error.message === 'SESSION_INCOMPATIBLE' ? 'SESSION_INCOMPATIBLE' : 'SESSION_OPEN_FAILED',
            };
          manager = SessionManager.create('/workspace', sessions);
        }
      let interrupted = false;
      let abortSession = () => {
        // No session is open yet; the abort is replaced once it is.
      };
      let inFlight = 0;
      // After the yield no further model request or tool call starts; the abort only ends the SDK loop (like the end after a Question).
      const yieldForSwap = () => {
        if (yielded) return;
        yielded = true;
        setImmediate(() => abortSession());
      };
      // The first cause a tool knew. Only a command timeout is recorded on this Harness; its command leaves this worker only through the
      // Records secret filter, bounded.
      let interruptionCause: InterruptionCause | undefined;
      const critical = (cause?: InterruptionCause) => {
        interrupted = true;
        if (cause?.kind === 'command-timeout' && !interruptionCause) {
          let command = effectTextWithheld;
          try {
            command = options.records.filterText(cause.command).slice(0, effectDescriptionLimit);
          } catch {
            /* withheld, never the raw text */
          }
          interruptionCause = { ...cause, command };
        }
        abortSession();
      };
      const observer = createReadObserver({ bash: reviewerBashOffered(invocation) });
      const editEnabled = editOffered(invocation.context.role, invocation.editSourceMaxBytes);
      const customTools: ToolDefinition[] =
        invocation.context.role === 'builder'
          ? [
              builderWrite(invocation.context, options.sandbox, critical),
              builderBash(invocation.context, options.sandbox, critical, copyOutput, invocation.pushPolicy),
            ]
          : reviewerTools(invocation.context, options.sandbox, critical, observer, reviewerBashOffered(invocation));
      const tools = invocation.context.role === 'builder' ? ['write', 'bash'] : reviewerToolNames(invocation);
      // Builder Read: selected output copies (copyOutput) and/or the files of its own pack version (owner-enforced exact paths).
      if (invocation.context.role === 'builder' && (copyOutput || invocation.skillPack !== undefined)) {
        customTools.push(reviewerRead(invocation.context, options.sandbox, critical, invocation.imageSourceMaxBytes));
        tools.push('read');
      }
      if (editEnabled) {
        customTools.push(builderEdit(invocation.context, options.sandbox, critical, invocation.editSourceMaxBytes));
        tools.push('edit');
      }
      // The whole Ticket, for the Builder and the Reviewers alike, when the Host serves it.
      const ticket = ticketTools(options.records, invocation.ticket);
      customTools.push(...ticket);
      tools.push(...ticket.map(tool => tool.name));
      mcp = await builderMcp(options, invocation, signal);
      customTools.push(...mcp.tools);
      // Reviewer with a review input: the SAME native read, observed by the Host (reads, failures, truncation) for the opinion checks.
      if (invocation.context.role !== 'builder' && invocation.review) customTools[0] = observedRead(customTools[0]!, observer);

      if (invocation.context.role === 'builder' && options.questions) {
        customTools.push(
          recordedAskUser(
            invocation.context,
            options.records,
            options.questions,
            question => {
              asked = question;
              setImmediate(() => abortSession());
            },
            critical,
          ),
        );
        tools.push('ask_user');
      }
      const notes = noteTools(invocation.context, options.records, critical);
      customTools.push(...notes.map(entry => entry.tool));
      tools.push(...notes.map(entry => entry.name));
      // Gate: once a question is asked, every other tool call of this activation is refused before any effect.
      const gated = customTools.map(tool =>
        tool.name === 'ask_user'
          ? tool
          : ({
              ...tool,
              async execute(...args: Parameters<ToolDefinition['execute']>) {
                if (asked) throw new Error('ACTIVATION_ENDED_AFTER_QUESTION');
                // v2 ticket 09: a call that had not started when the swap became due is not started (it had no effect; the session repeats it later).
                if (yielded || swapDue()) {
                  if (inFlight === 0) yieldForSwap();
                  throw new Error(bootSwapRefusal);
                }
                inFlight += 1;
                try {
                  return await tool.execute(...args);
                } finally {
                  // The call in flight returned (or failed): with a swap due and nothing else running, the activation yields here.
                  inFlight -= 1;
                  if (swapDue() && inFlight === 0) yieldForSwap();
                }
              },
            } as ToolDefinition),
      );
      // Host suspension (spec §5.6): once the Builder hands off, EVERY Builder tool refuses and terminates the batch until the Host
      // delivers the review results; a new model turn while suspended interrupts the session (it is not merely a model phrase/agent_end).
      const gate = invocation.handoff ? builderHandoff(invocation.handoff.rounds) : undefined;
      const sessionTools = gate ? [...gated.map(tool => suspendable(tool, gate)), gate.tool] : gated;
      if (gate) {
        // Synchronous backstop: no provider request can even start while suspended (the request itself is refused, not just aborted later).
        const nativeStream = runtime.streamSimple.bind(runtime);
        runtime.streamSimple = (...args: Parameters<typeof nativeStream>) => {
          if (gate.suspended()) {
            critical();
            throw new Error('BUILDER_SUSPENDED_FOR_REVIEW');
          }
          return nativeStream(...args);
        };
      }
      if (gate) tools.push(gate.tool.name);
      const { session } = await createAgentSession({
        cwd: '/workspace',
        agentDir: profile.directory,
        modelRuntime: runtime,
        model,
        thinkingLevel: thinkingLevelOf(profile),
        // The MCP tools are offered too, but stay out of the recorded profile: activating a Profile does not void a preserved session.
        tools: [...tools, ...mcp.names],
        customTools: qualification ? sessionTools.map(tool => qualification.tool(tool)) : sessionTools,
        resourceLoader,
        sessionManager: manager,
        settingsManager: SettingsManager.inMemory({
          retry: { enabled: false, provider: { maxRetries: 0 } },
          // The Pi compacts the conversation near the model's context window, and once after the provider refuses one as too large.
          compaction: { enabled: true },
          cacheWarming: 'off',
        }),
      });
      const refusal = sessionRefusal(session, profile, qualified);
      if (refusal) {
        session.dispose();
        throw new Error(refusal);
      }
      abortSession = () => {
        void session.abort().catch(() => {
          // The session is being interrupted; one that fails to abort ends with the Execution.
        });
      };
      const abort = () => {
        interrupted = true;
        abortSession();
      };
      signal.addEventListener('abort', abort, { once: true });
      const unsubscribe = session.subscribe(event => {
        if (event.type === 'turn_start' && gate?.suspended()) abort();
        if (event.type === 'message_end' && event.message.role === 'assistant' && 'content' in event.message && Array.isArray(event.message.content))
          gate?.batch(event.message.content.filter(block => block.type === 'toolCall').length);
      });
      try {
        if (signal.aborted) throw new Error('STALE_TOOL_CONTEXT');
        qualification?.check();
        let prompt = invocation.prompt;
        // Reviewer: its own turn state (the resubmission requests of this attempt) and the text of its FINAL assistant message.
        const reviewer = role !== 'builder' && invocation.review !== undefined;
        const attempt = reviewerAttempt();
        const closed = () => signal.aborted || interrupted || qualification?.failed() === true;
        const finalTextOf = () => {
          const last = [...session.messages].reverse().find(message => message.role === 'assistant');
          return last && 'content' in last && Array.isArray(last.content)
            ? last.content.flatMap(block => (block.type === 'text' ? [block.text] : [])).join('\n')
            : null;
        };
        while (true) {
          await session.prompt(prompt).catch(error => {
            if (!asked && !yielded) throw error;
          });
          if (asked)
            return {
              status: 'question' as const,
              receipt,
              sessionFile: manager.getSessionFile() ?? null,
              sessionTools: [...tools].sort(),
              question: asked,
              mcpCalls: mcpCallsOf(mcp),
            };
          // v2 ticket 09: yielded at a call boundary for the boot swap (an outside abort, a critical failure or a closed budget still win).
          if (yielded && !signal.aborted && !interrupted && !qualification?.failed())
            return {
              status: 'boot-swap' as const,
              receipt,
              sessionFile: manager.getSessionFile() ?? null,
              sessionTools: [...tools].sort(),
              mcpCalls: mcpCallsOf(mcp),
            };
          // Reviewer: a final message out of format goes back to the SAME open session, within the attempt's bounded resubmissions, and
          // that turn charges the attempt's own budget; a valid one ends the session, as any other end already did.
          if (reviewer) {
            const again = takeResubmissionTurn(attempt, finalTextOf(), closed());
            if (again === null) break;
            prompt = again;
            continue;
          }
          if (!gate || signal.aborted || interrupted || qualification?.failed()) break;
          // After the session ended without a pending handoff, the Host captures once more (closing), with no model request.
          const due = dueRound(gate);
          if (!due) break;
          const { closing } = due;
          const round = closing ?? gate.round();
          const directive = await reviewRound({
            gate,
            closing,
            context: invocation.context,
            sandbox: options.sandbox,
            handoff: invocation.handoff!,
            readLineBytes: reviewerReadLineBytes,
            signal,
            onHandoff: options.onHandoff!,
          });
          if (!directive || interrupted) {
            interrupted = true;
            break;
          }
          if (directive.end) break;
          gate.listed(round, directive.findings);
          gate.resume();
          prompt = directive.prompt;
        }
        const status = signal.aborted || interrupted || qualification?.failed() ? ('interrupted' as const) : ('completed' as const);
        const sessionFile = manager.getSessionFile() ?? null;
        const { budgetExhausted, providerUnavailable, limitExceeded, harness } = await closureOf(
          profile,
          status === 'interrupted' ? qualification : undefined,
          apiKey,
          options.records,
          invocation.signal,
        );
        if (role === 'builder' || !invocation.review)
          return {
            status,
            receipt,
            sessionFile: manager.getSessionFile(),
            ...(role === 'builder' ? { sessionTools: [...tools].sort() } : {}),
            ...(role === 'builder' ? builderClosure(budgetExhausted, providerUnavailable, limitExceeded, interruptionCause, harness) : {}),
            mcpCalls: mcpCallsOf(mcp),
          };
        // Reviewer: the complete opinion from the FINAL assistant message is preserved durably BEFORE any notification.
        const finalText = finalTextOf();
        const composed = composeOpinion({
          role,
          invocationId: invocation.context.invocationId,
          review: invocation.review,
          status,
          finalText,
          sessionFile,
          sessionMode,
          model: {
            providerId: profile.providerId,
            modelId: profile.modelId,
            ...modelProfileField(profile),
          },
          profile: { id: profile.id, modelBudget: invocation.modelBudget ?? null },
          host: observer.summary(invocation.review.required),
          resubmissions: attempt.requests,
          ...reviewerClosure(budgetExhausted, providerUnavailable, harness),
        });
        const opinion = await recordOpinion(options.records, invocation.context, composed);
        return { status, receipt, sessionFile: manager.getSessionFile(), opinion };
      } finally {
        unsubscribe();
        signal.removeEventListener('abort', abort);
        session.dispose();
      }
    } finally {
      await mcp.close();
      await runtime.settleCredentialWrites();
    }
  } finally {
    await store?.settleCredentialWrites();
  }
}
