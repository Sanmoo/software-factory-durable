import { basename, dirname, join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { lstat, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { openFactoryOAuth } from './factory-oauth.js';
import { openMcpTools } from './mcp-client.js';
import { budgetFor, oauthContextWindow, promptWithinLimits, qualifyOAuth, type QualificationLimit } from './oauth-qualification.js';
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
import { loadSkillPack, skillPackForRole, skillPacks } from './skill-pack.js';
import type { ToolContext, ToolProjection } from '../sandbox/index.js';
import type { createRecords, OutputReference } from '../records/index.js';
import { reviewerRead } from './read.js';
import { builderWrite } from './write.js';
import { builderBash, copyReceipt } from './bash.js';
import { builderEdit } from './edit.js';
import { startWorker, type ReviewerProfile, type Invocation } from './worker-start.js';
import { builderAskUser, type AskedQuestion } from './ask-user.js';
import type { WorkerQuestionRequest } from '../platform/host/index.js';
import { builderHandoff, captureHandoff, readGateSource, probeContent, suspendable, type BuilderDirective, type HandoffEvent } from './builder-handoff.js';
import { createToolLedger } from './gates.js';
import { composeOpinion, createReadObserver, opinionSchema } from './review.js';
import {
  defaultWorkerThinkingLevel,
  effectDescriptionLimit,
  effectTextWithheld,
  type InterruptionCause,
  type ReviewOpinion,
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
  /** Builder ask_user: notification to the host (bounded wait for the Control ACK) and the known-secret check of the question text. */
  questions?: {
    send(question: WorkerQuestionRequest): Promise<{ status: 'recorded' } | { status: 'refused'; code: string } | { status: 'unacknowledged' }>;
    containsSecret(text: string): boolean;
  };
  /** Builder with a `handoff` policy: notifies the suspended handoff and waits for the Host directive (review results). */
  onHandoff?: (event: HandoffEvent) => Promise<BuilderDirective>;
  /**
   * v2 ticket 09 (V2-13), Builder only: aborts when the Host says the boot crossed its rotation margin. The session is not interrupted
   * by it: the call in flight returns first, then no further model request or tool call starts and the activation ends `boot-swap` with
   * its session preserved (the swap notice continues it).
   */
  bootSwap?: AbortSignal;
};

/** Opens the owner's copy of a preserved Builder session only if it is the expected file (name, private regular file, hash and header id). */
async function reopenSession(sessionsDirectory: string, expected: { file: string; sha256: string; sessionId: string }) {
  if (dirname(expected.file) !== sessionsDirectory || !/^[A-Za-z0-9._-]{1,200}\.jsonl$/.test(basename(expected.file)))
    throw new Error('WORKER_SESSION_INVALID');
  const info = await lstat(expected.file);
  if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1 || info.uid !== process.getuid?.() || info.mode & 0o022)
    throw new Error('WORKER_SESSION_INVALID');
  if (
    createHash('sha256')
      .update(await readFile(expected.file))
      .digest('hex') !== expected.sha256
  )
    throw new Error('WORKER_SESSION_INVALID');
  const manager = SessionManager.open(expected.file, sessionsDirectory, '/workspace');
  if (manager.getSessionId() !== expected.sessionId || manager.getSessionFile() !== expected.file || manager.getHeader()?.version !== 3)
    throw new Error('WORKER_SESSION_INVALID');
  return manager;
}

/** #48: the reasoning level of this profile's sessions: the role's configured level, or the release default (maximum) when absent. */
export const thinkingLevelOf = (profile: ReviewerProfile): WorkerThinkingLevel =>
  ('thinkingLevel' in profile ? profile.thinkingLevel : undefined) ?? defaultWorkerThinkingLevel;

/**
 * Why a freshly created SDK session must not run: it is not the profile's model, or (#48) the production model does not run at exactly the
 * profile's reasoning level. The SDK clamps silently when a model lacks a level, so a clamp refuses the session instead of running it with
 * another level. A legacy fixture model keeps the nearest level it declares.
 */
export function sessionRefusal(
  session: { model?: { provider: string; id: string } | undefined; thinkingLevel: string },
  profile: ReviewerProfile,
  oauth: boolean,
): 'WORKER_MODEL_MISMATCH' | 'WORKER_THINKING_LEVEL_UNSUPPORTED' | undefined {
  if (session.model?.provider !== profile.providerId || session.model.id !== profile.modelId) return 'WORKER_MODEL_MISMATCH';
  if (oauth && session.thinkingLevel !== thinkingLevelOf(profile)) return 'WORKER_THINKING_LEVEL_UNSUPPORTED';
  return undefined;
}

/** The profile's catalog model; an OAuth session gets the Factory's context window instead of the catalog's. */
export function sessionModel(runtime: ModelRuntime, profile: ReviewerProfile, oauth: boolean) {
  const model = runtime.getModel(profile.providerId, profile.modelId);
  if (!model || (oauth && model.api !== 'openai-responses')) throw new Error('WORKER_MODEL_UNAVAILABLE');
  return oauth ? { ...model, contextWindow: oauthContextWindow } : model;
}

/** Private SDK component seam; not host activation or process proof. */
export function createWorkerSession(options: Options) {
  return {
    async activate(invocation: Invocation) {
      const snapshot = { ...invocation, copyOutput: invocation.copyOutput === true };
      const receipt = await startWorker(options.profile, options.records, snapshot);
      return executeSession(options, snapshot, receipt);
    },
  };
}

/** Why an interrupted qualified session closed (Host facts, never a model claim). Ticket 48: its own request/tool count. Ticket 57: a model
 * request failed without a Host abort (reviewers too: their cause reaches Control in the opinion code). #109: a byte limit (tool result,
 * context, provider stream), never masked as a plain interruption. */
function closure(qualification: ReturnType<typeof qualifyOAuth> | undefined) {
  const budgetExhausted = qualification?.exhausted() ?? null;
  return { budgetExhausted, providerUnavailable: !budgetExhausted && qualification?.providerFailed() === true, limitExceeded: qualification?.limit() ?? null };
}
function builderClosure(
  budgetExhausted: 'requests' | 'tools' | null,
  providerUnavailable: boolean,
  limitExceeded: QualificationLimit | null,
  cause: InterruptionCause | undefined,
) {
  return {
    ...(budgetExhausted ? { budgetExhausted } : {}),
    ...(providerUnavailable ? { providerUnavailable: true as const } : {}),
    ...(limitExceeded ? { limitExceeded } : {}),
    // Set only by a critical tool failure, which always ends the session as interrupted.
    ...(cause ? { cause } : {}),
  };
}

/**
 * The copy of an MCP result: recorded whole in this worker's Records, then written by the Sandbox owner into a new file of the guest
 * through the tool projection (the Records root is the installation's, shared with the owner). The file's guest path and size.
 */
async function copyMcpResult(options: Options, context: ToolContext, text: string, signal: AbortSignal) {
  const { phaseId: _phase, ...captureContext } = context;
  const callId = randomUUID();
  try {
    const output = await options.records.openOutput({ ...captureContext, callId });
    let capture: Awaited<ReturnType<typeof output.finish>>;
    try {
      const bytes = Buffer.from(text);
      for (let offset = 0; offset < bytes.length; offset += 65536) await output.write(bytes.subarray(offset, offset + 65536));
      capture = await output.finish();
    } catch (error) {
      await output.abort().catch(() => {});
      throw error;
    }
    const reply = await options.sandbox.executeTool(
      context,
      { name: 'mcp-result', operation: 'copy', capture: { reference: capture.reference, callId, bytes: capture.bytes }, callId: randomUUID() },
      undefined,
      signal,
    );
    const { path, bytes } = copyReceipt(reply, context.workId, 'factory-mcp');
    return { path, bytes };
  } catch {
    throw new Error('MCP_RESULT_NOT_COPIED');
  }
}

const noMcp = { tools: [] as ToolDefinition[], names: [] as string[], calls: undefined as Record<string, number> | undefined, close: async () => {} };
/** What a Builder result tells of its MCP calls: per server, only when it had MCP Profiles active (undefined is dropped on the IPC). */
const mcpCallsOf = (mcp: typeof noMcp) => (mcp.calls ? { ...mcp.calls } : undefined);
/**
 * The tools of the repository's active MCP Profiles for a Builder session, none without them. Their client lives in this process: a source's
 * token is a secret of this worker from the moment it is read, never in the model, the guest or the Records.
 */
async function builderMcp(options: Options, invocation: Invocation, signal: AbortSignal) {
  if (!invocation.mcp) return noMcp;
  if (invocation.context.role !== 'builder') throw new Error('WORKER_POLICY_ROLE_DENIED');
  const tokens: string[] = [];
  const mcp = await openMcpTools(
    invocation.mcp,
    signal,
    text => tokens.some(token => text.includes(token)) || options.questions?.containsSecret(text) === true,
    (text, callSignal) => copyMcpResult(options, invocation.context, text, callSignal),
  );
  for (const token of mcp.secrets) {
    tokens.push(token);
    options.records.registerSecret(token);
    options.oauth?.registerSecret(token);
  }
  return { tools: mcp.tools, names: mcp.tools.map(tool => tool.name), calls: mcp.calls, close: mcp.close };
}

/** Called only after the worker composition has synced its start evidence. */
export async function executeSession(options: Options, invocation: Invocation, receipt: OutputReference) {
  const copyOutput = invocation.copyOutput === true;
  const { profile } = options;
  if (invocation.signal.aborted) throw new Error('STALE_TOOL_CONTEXT');
  const qualificationAbort = new AbortController();
  const oauth = !('apiKey' in profile);
  // After a question no further model request or tool runs in this activation (spec §5.5: the activation ends, nothing waits).
  let asked: AskedQuestion | undefined;
  // v2 ticket 09: set once this activation yielded for a boot swap (at a call boundary, never in the middle of a call).
  let yielded = false;
  const swapDue = () => options.bootSwap?.aborted === true && invocation.context.role === 'builder';
  const limits = budgetFor(invocation.context.role, invocation.modelBudget, invocation.builderBudget);
  const role = invocation.context.role;
  if (invocation.handoff !== undefined && (role !== 'builder' || !options.onHandoff)) throw new Error('WORKER_HANDOFF_UNAVAILABLE');
  // No implicit clock cut (spec §4.4): only an explicit Host deadline bounds the activation, and the Execution-level clock is the
  // repository's optional timeout enforced by the controller. `limits` still bounds requests/tools/bytes (request timeout included).
  const deadline = invocation.deadlineMs === undefined ? [] : [AbortSignal.timeout(invocation.deadlineMs)];
  const signal = oauth ? AbortSignal.any([invocation.signal, qualificationAbort.signal, ...deadline]) : invocation.signal;
  if (oauth && (!options.oauth || !promptWithinLimits(invocation.prompt, limits))) throw new Error('WORKER_QUALIFICATION_CLOSED');
  // Explicit Factory resources only: the verified pack (guest-readable copies under /artifacts) or nothing; never a personal profile.
  // One pack serves every role: the session is offered only the skills and prompts its manifest gives this role.
  const selected = invocation.skillPack !== undefined ? skillPacks[invocation.skillPack] : undefined;
  const loaded = selected ? await loadSkillPack(selected.directory, selected.id) : undefined;
  if (loaded && loaded.id !== selected!.id) throw new Error('WORKER_SKILL_PACK_DRIFT');
  const pack = loaded ? skillPackForRole(loaded, invocation.context.role) : undefined;
  const builderSkillPack = selected ?? skillPacks['factory-skills-v2'];
  const source = (path: string) =>
    createSyntheticSourceInfo(`${builderSkillPack.guestDirectory}/${path}`, {
      source: `factory:${builderSkillPack.id}`,
      scope: 'temporary',
      origin: 'package',
    });
  const skills: Skill[] = pack
    ? pack.skills.map(skill => ({
        name: skill.name,
        description: skill.description,
        filePath: `${builderSkillPack.guestDirectory}/${skill.path}`,
        baseDir: `${builderSkillPack.guestDirectory}/${skill.path.replace(/\/SKILL\.md$/, '')}`,
        sourceInfo: source(skill.path),
        disableModelInvocation: !skill.modelInvocation,
      }))
    : [];
  const prompts: PromptTemplate[] = pack
    ? pack.prompts.map(prompt => ({
        name: prompt.name,
        description: prompt.description,
        content: prompt.content,
        filePath: `${builderSkillPack.guestDirectory}/${prompt.path}`,
        sourceInfo: source(prompt.path),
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
      if ('apiKey' in profile) {
        runtime.registerProvider(profile.providerId, profile.provider);
        await runtime.setRuntimeApiKey(profile.providerId, profile.apiKey, { signal });
      }
      const qualification = oauth
        ? qualifyOAuth(runtime, signal, options.oauth!.publicInputIsSafe, () => qualificationAbort.abort(), limits, thinkingLevelOf(profile))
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
        extendResources() {},
        async reload() {},
      };
      // Ticket 11: a Builder continuation reopens the owner's copy of the preserved session (same identity/hash, inside THIS profile only).
      // Ticket 13: a later reviewer round continues its earlier session (owner-copied into this profile) when it opens as a /workspace session.
      // Otherwise a new session. Never a personal or another worker's session directory.
      const sessions = join(profile.directory, 'sessions');
      const requested = role !== 'builder' ? invocation.review?.session : undefined;
      let sessionMode: { mode: 'new' | 'continued' | 'replaced'; from: string | null; code: string | null } = requested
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
      let abortSession = () => {};
      let inFlight = 0;
      // After the yield no further model request or tool call starts; the abort only ends the SDK loop (like the end after a Question).
      const yieldForSwap = () => {
        if (yielded) return;
        yielded = true;
        setImmediate(() => abortSession());
      };
      // The first cause a tool knew. Its command leaves this worker only through the Records secret filter, bounded.
      let interruptionCause: InterruptionCause | undefined;
      const critical = (cause?: InterruptionCause) => {
        interrupted = true;
        if (cause && !interruptionCause) {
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
      const observer = createReadObserver();
      // Ticket 13: the Host ledger of the Builder's own tool calls and real Bash results (the only source of gate evidence).
      const ledger = invocation.handoff?.rounds ? createToolLedger() : undefined;
      const editEnabled = editOffered(invocation.context.role, invocation.editSourceMaxBytes);
      const customTools: ToolDefinition[] =
        invocation.context.role === 'builder'
          ? [
              builderWrite(invocation.context, options.sandbox, critical),
              builderBash(
                invocation.context,
                options.sandbox,
                critical,
                copyOutput,
                ledger ? (callId, observation) => ledger.bash(callId, observation) : undefined,
                ledger ? () => probeContent(invocation.context, options.sandbox, invocation.handoff!.baseCommit, signal) : undefined,
                invocation.pushPolicy,
              ),
            ]
          : [reviewerRead(invocation.context, options.sandbox, critical)];
      const tools = invocation.context.role === 'builder' ? ['write', 'bash'] : ['read'];
      // Builder Read: selected output copies (copyOutput) and/or the files of its own pack version (owner-enforced exact paths).
      if (invocation.context.role === 'builder' && (copyOutput || invocation.skillPack !== undefined)) {
        customTools.push(reviewerRead(invocation.context, options.sandbox, critical));
        tools.push('read');
      }
      if (editEnabled) {
        customTools.push(builderEdit(invocation.context, options.sandbox, critical, invocation.editSourceMaxBytes));
        tools.push('edit');
      }
      mcp = await builderMcp(options, invocation, signal);
      customTools.push(...mcp.tools);
      // Reviewer with a review input: the SAME native read, observed by the Host (reads, failures, truncation) for the opinion checks.
      if (invocation.context.role !== 'builder' && invocation.review) {
        const reviewer = customTools[0]!;
        customTools[0] = {
          ...reviewer,
          async execute(...args: Parameters<ToolDefinition['execute']>) {
            try {
              const result = await reviewer.execute(...args);
              observer.observe(args[1], {
                details: result.details,
                content: result.content as { type: string; text?: string }[],
                ...(result.isError === undefined ? {} : { isError: result.isError }),
              });
              return result;
            } catch (error) {
              observer.observe(args[1], { error });
              throw error;
            }
          },
        };
      }

      if (invocation.context.role === 'builder' && options.questions) {
        const { phaseId, ...recordContext } = invocation.context;
        customTools.push(
          builderAskUser(invocation.context, {
            preserve: (question, toolCallId) =>
              options.records.record(
                { ...recordContext, callId: `ask-user-${question.questionId}` },
                { version: 1, kind: 'ask-user', ...question, phaseId, toolCallId, askedAt: new Date().toISOString() },
              ),
            send: question => options.questions!.send(question),
            containsSecret: text => options.questions!.containsSecret(text),
            asked: question => {
              asked = question;
              setImmediate(() => abortSession());
            },
            onCritical: critical,
          }),
        );
        tools.push('ask_user');
      }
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
                  throw new Error(
                    'NOT EXECUTED: the Factory is replacing this environment (planned boot swap). ' +
                      'This call had no effect; decide again after the Factory notice.',
                  );
                }
                ledger?.begin(tool.name, args[0]);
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
      // Ticket 18: declared gates must carry a command their cited preserved source documents (checked at the handoff, in session).
      const gate = invocation.handoff
        ? builderHandoff(
            invocation.handoff.rounds,
            ledger,
            invocation.handoff.rounds ? path => readGateSource(invocation.context, options.sandbox, path, signal) : undefined,
          )
        : undefined;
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
      const refusal = sessionRefusal(session, profile, oauth);
      if (refusal) {
        session.dispose();
        throw new Error(refusal);
      }
      abortSession = () => {
        void session.abort().catch(() => {});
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
          if (!gate || signal.aborted || interrupted || qualification?.failed()) break;
          // Ticket 13: after the session ended without a pending handoff, the Host captures once more (closing), with no model request.
          const closing = gate.pending() ? null : gate.closing();
          if (!gate.pending() && closing === null) break;
          // Suspended: the Host (not the model) captures the proposal through the Builder's own binding, then waits for the directive.
          const round = closing ?? gate.round();
          const raw = closing === null ? gate.declarations() : undefined;
          const captured = await captureHandoff(
            invocation.context,
            options.sandbox,
            round,
            invocation.handoff!.baseCommit,
            signal,
            invocation.handoff!.preserve,
          );
          // Gates are resolved only now, against the content the capture actually recorded (review fix 1); no capture = no content.
          const declarations =
            raw && ledger
              ? ledger.resolve(raw, { captureContentSha: captured.status === 'captured' ? (captured.summary.content?.sha256 ?? null) : null })
              : undefined;
          const event: HandoffEvent = { ...captured, ...(closing === null ? {} : { closing: true as const }), ...(declarations ? { declarations } : {}) };
          const directive = await options.onHandoff!(event);
          if (signal.aborted || interrupted || directive.kind !== 'review-results' || directive.round !== round || (directive.end && closing === null)) {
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
        const { budgetExhausted, providerUnavailable, limitExceeded } = closure(status === 'interrupted' ? qualification : undefined);
        if (role === 'builder' || !invocation.review)
          return {
            status,
            receipt,
            sessionFile: manager.getSessionFile(),
            ...(role === 'builder' ? { sessionTools: [...tools].sort() } : {}),
            ...(role === 'builder' ? builderClosure(budgetExhausted, providerUnavailable, limitExceeded, interruptionCause) : {}),
            mcpCalls: mcpCallsOf(mcp),
          };
        // Reviewer: the complete opinion from the FINAL assistant message is preserved durably BEFORE any notification.
        const last = [...session.messages].reverse().find(message => message.role === 'assistant');
        const finalText =
          last && 'content' in last && Array.isArray(last.content)
            ? last.content.flatMap(block => (block.type === 'text' ? [block.text] : [])).join('\n')
            : null;
        const composed = composeOpinion({
          role,
          invocationId: invocation.context.invocationId,
          review: invocation.review,
          status,
          finalText,
          sessionFile,
          sessionMode,
          model: { providerId: profile.providerId, modelId: profile.modelId },
          profile: { id: profile.id, modelBudget: invocation.modelBudget ?? null },
          host: observer.summary(invocation.review.required),
          ...(budgetExhausted ? { closedBy: budgetExhausted } : providerUnavailable ? { closedBy: 'provider' as const } : {}),
        });
        const { phaseId: _phase, ...context } = invocation.context;
        const recordedAt = new Date().toISOString();
        const reference = await options.records.record({ ...context, callId: 'review-opinion' }, { kind: 'review-opinion', ...composed, recordedAt });
        // Only the REDACTED protected record leaves this worker, never the raw composed text.
        const page = await options.records.read({ reference, offset: 0, limit: 65536 });
        if (page.state !== 'complete' || page.nextOffset !== page.bytes) throw new Error('PROTECTED_CAPTURE_UNAVAILABLE');
        const { kind: _kind, ...stored } = (JSON.parse(page.data.toString('utf8')) as { event: Record<string, unknown> }).event;
        const opinion: ReviewOpinion = opinionSchema.parse({ ...stored, reference }) as ReviewOpinion;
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
