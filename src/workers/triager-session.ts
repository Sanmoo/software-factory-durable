import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { profileSessionsDirectory } from '../platform/host/index.js';
import { fileURLToPath } from 'node:url';
import {
  createAgentSession,
  createExtensionRuntime,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type ResourceLoader,
  type ToolDefinition,
} from '#factory-pi';
import type { InvestigationShell } from '../sandbox/index.js';
import { openFactoryOAuth } from './factory-oauth.js';
import { qualifySession, type QualificationLimits } from './oauth-qualification.js';
import { openMcpTools, type McpSources } from './mcp-client.js';
import { containsSecret } from './secret-scan.js';
import { triagerAttemptLimits, triagerTools, type TriagerHost } from './triager-tools.js';
import { catalogModel, sessionRefusal, thinkingLevelOf } from './worker-session.js';
import { openaiFailureOf, type ProviderFailure, type ProviderFailureClass } from './provider-failure.js';
import type { ReviewerProfile } from './worker-start.js';

/** The Host facts handed to the tool set of one investigation session, whoever its role. */
export type InvestigationSessionHooks<Host> = {
  shell: InvestigationShell;
  host: Host;
  /** Whether a text carries a value the session must never hand to the model. */
  withheld(text: string): boolean;
  concluded(): boolean;
  onConcluded(): void;
  /** A call of a session tool reached its implementation (operator metadata: how many times each tool ran). */
  onCall?(tool: string): void;
};
/**
 * What one investigation session (the Triager's, the Retrospector's) needs to run: the Host of its attempt, the shell of its environment, its
 * first prompt and the guards of the role.
 */
export type InvestigationSessionOptions<Host = TriagerHost> = {
  profile: ReviewerProfile;
  /** The complete first prompt (the pack's activation template, already filled). Sent as it is: no template of the session expands it. */
  prompt: string;
  /** The shell of THIS attempt's Investigation Environment, held by the process that runs the session. */
  shell: InvestigationShell;
  host: Host;
  signal: AbortSignal;
  /** Installation root of an OAuth profile's credential store; a profile with its own key needs none. */
  factoryRoot?: string;
  /** The servers and selections of the active MCP Profiles (none: the session has no MCP tool). */
  mcp?: McpSources | undefined;
  /** The error that refuses every further model request once the session concluded (the role's own code). */
  concludedError?: string;
  /** The Host budget of the session, when the role has its own (`retro-v1`); the Triager's otherwise. */
  limits?: (prompt: string, signal: AbortSignal) => QualificationLimits;
};
/** One session with the tool set of its role, built over the Host facts of the session. */
export type RoleSessionOptions<Host> = InvestigationSessionOptions<Host> & {
  tools: (hooks: InvestigationSessionHooks<Host>, mcpTools: ToolDefinition[]) => ToolDefinition[];
};
/**
 * How one investigation session ended, whatever the role. `concluded`: the Control accepted the role's result in this session. `closedBy`:
 * which Host count or failure closed a session that did not end by itself (the attempt's distinct end codes are the Control's).
 */
export type InvestigationSessionResult = {
  status: 'completed' | 'interrupted';
  concluded: boolean;
  sessionFile: string | null;
  sessionTools: string[];
  /** How many calls of each session tool reached its implementation (operator metadata; never arguments or results). */
  toolCalls: Record<string, number>;
  closedBy: 'requests' | 'tools' | 'provider' | null;
  /** `closedBy: 'provider'`: the class its provider's failure has, when the Pi's facts give one, and the reset of a used-up quota, when reliable. */
  harnessFailure: ProviderFailureClass | null;
  quotaResetsAt: string | null;
};

const resources = (systemPrompt: string): ResourceLoader => ({
  getExtensions: () => ({ extensions: [], errors: [], runtime: createExtensionRuntime() }),
  // The `triage` skill travels inside the first prompt: the Triager's shell reaches no pack file, so nothing is offered for it to read.
  getSkills: () => ({ skills: [], diagnostics: [] }),
  getPrompts: () => ({ prompts: [], diagnostics: [] }),
  getThemes: () => ({ themes: [], diagnostics: [] }),
  getAgentsFiles: () => ({ agentsFiles: [] }),
  getSystemPrompt: () => systemPrompt,
  getSystemPromptSource: () => undefined,
  getAppendSystemPrompt: () => [],
  getAppendSystemPromptSources: () => [],
  extendResources() {
    // The Triager's resources are fixed at the start: there is nothing to extend.
  },
  async reload() {
    // The Triager's resources are fixed at the start: there is nothing to reload.
  },
});

/**
 * The roots of worker profiles the credential store must stay out of. The one of the Works' workers only exists once a Work has run, and
 * the store refuses a root that does not exist: an absent one has nothing to keep apart and is left out.
 */
export const workerProfileRoots = (factoryRoot: string): string[] =>
  [join(factoryRoot, 'r'), join(factoryRoot, 'triage'), join(factoryRoot, 'retro')].filter(path => existsSync(path));

/** The profile's model runtime: the Factory OAuth store for the release profile, the profile's own key otherwise. Never a personal one. */
async function openRuntime<Host>(options: InvestigationSessionOptions<Host>, secrets: string[], signal: AbortSignal) {
  const { profile } = options;
  if ('apiKey' in profile) {
    const runtime = await ModelRuntime.create({
      authPath: join(profile.directory, 'auth.json'),
      modelsPath: null,
      modelsStorePath: join(profile.directory, 'models-store.json'),
      allowModelNetwork: false,
      refreshOnCreate: false,
      signal,
    });
    runtime.registerProvider(profile.providerId, profile.provider);
    await runtime.setRuntimeApiKey(profile.providerId, profile.apiKey, { signal });
    return { runtime, settle: () => runtime.settleCredentialWrites() };
  }
  if (!options.factoryRoot) throw new Error('WORKER_QUALIFICATION_CLOSED');
  const register = (value: string) => void (secrets.includes(value) || secrets.push(value));
  const store = await openFactoryOAuth({
    factoryRoot: options.factoryRoot,
    excludedRoots: {
      source: fileURLToPath(new URL('../../../', import.meta.url)).replace(/\/$/, ''),
      guest: join(options.factoryRoot, 'environments'),
      profiles: workerProfileRoots(options.factoryRoot),
    },
    records: { registerSecret: register },
    // No owner of a Sandbox stands behind a Triager: the session itself withholds any tool result carrying a registered value.
    acknowledgeSecrets: async values => values.forEach(register),
    profileDirectory: profile.directory,
    signal,
  });
  const runtime = await ModelRuntime.create({
    credentials: store.credentials,
    modelsPath: null,
    modelsStorePath: join(profile.directory, 'models-store.json'),
    allowModelNetwork: false,
    refreshOnCreate: false,
    signal,
  });
  return {
    runtime,
    async settle() {
      await runtime.settleCredentialWrites();
      await store.settleCredentialWrites();
    },
  };
}

type Qualification = Pick<ReturnType<typeof qualifySession>, 'check' | 'tool' | 'failed' | 'exhausted' | 'providerFailed' | 'providerError'>;

/**
 * The two counts of `triager-v1` for a profile with its own key, which has no OAuth qualification to hold them.
 * One request or tool call past its count closes the session, and a model request that ends in error while the Host did not abort is the
 * provider's failure. Host facts only; the byte bounds and the model pinning of the release profile stay with `qualifySession`.
 */
function countBudget(runtime: ModelRuntime, signal: AbortSignal, abort: () => void, limits: QualificationLimits): Qualification {
  let requests = 0;
  let tools = 0;
  let failed = false;
  let exhausted: 'requests' | 'tools' | null = null;
  let providerFailed = false;
  let providerError: string | undefined;
  const close = (by: 'requests' | 'tools') => {
    if (!failed) exhausted = by;
    failed = true;
    abort();
    return new Error('WORKER_QUALIFICATION_CLOSED');
  };
  const observe = (message: { stopReason?: string; errorMessage?: string }) => {
    if (message.stopReason !== 'error' || failed || signal.aborted) return;
    providerFailed = true;
    providerError = message.errorMessage;
    failed = true;
  };
  const native = runtime.streamSimple.bind(runtime);
  runtime.streamSimple = (...args: Parameters<typeof native>) => {
    if (failed || signal.aborted) throw new Error('WORKER_QUALIFICATION_CLOSED');
    if (++requests > limits.requests) throw close('requests');
    const stream = native(...args);
    const push = stream.push.bind(stream);
    stream.push = event => {
      if (event.type === 'error') observe(event.error);
      else if (event.type === 'done') observe(event.message);
      push(event);
    };
    return stream;
  };
  return {
    check() {
      if (failed || signal.aborted) throw new Error('WORKER_QUALIFICATION_CLOSED');
    },
    failed: () => failed,
    exhausted: () => exhausted,
    providerFailed: () => providerFailed,
    providerError: () => providerError,
    tool: tool => ({
      ...tool,
      async execute(...args) {
        if (failed || signal.aborted) throw new Error('WORKER_QUALIFICATION_CLOSED');
        if (++tools > limits.tools) throw close('tools');
        return tool.execute(...args);
      },
    }),
  };
}
type Conversation = { concluded: boolean; interrupted: boolean; abort(): void };

/** A new SDK session over the attempt's temporary directory, with exactly the Triager tools; refused when it is not the profile's model. */
async function openSession<Host>(options: InvestigationSessionOptions<Host>, runtime: ModelRuntime, tools: ToolDefinition[], qualification: Qualification) {
  const { profile } = options;
  const manager = SessionManager.create(options.shell.temporary, profileSessionsDirectory(profile.directory));
  const { session } = await createAgentSession({
    cwd: options.shell.temporary,
    agentDir: profile.directory,
    modelRuntime: runtime,
    model: catalogModel(runtime, profile, !('apiKey' in profile)),
    thinkingLevel: thinkingLevelOf(profile),
    tools: tools.map(tool => tool.name),
    customTools: tools.map(tool => qualification.tool(tool)),
    resourceLoader: resources(profile.systemPrompt),
    sessionManager: manager,
    settingsManager: SettingsManager.inMemory({ retry: { enabled: false, provider: { maxRetries: 0 } }, compaction: { enabled: false }, cacheWarming: 'off' }),
  });
  const refusal = sessionRefusal(session, profile, !('apiKey' in profile));
  if (refusal) {
    session.dispose();
    throw new Error(refusal);
  }
  return { session, manager };
}

/**
 * How the session ended, from Host facts only: an accepted Verdict is a completed session whatever aborted it afterwards. A model request
 * that failed closes it `provider` when its provider's facts say why (a class, or an unavailability), with the class and the reset of a
 * used-up quota; a failure they do not explain closes it with no cause, and is never taken for an unavailability.
 */
function resultOf(
  state: Conversation,
  aborted: boolean,
  qualification: Qualification,
  oauth: boolean,
): Pick<InvestigationSessionResult, 'status' | 'concluded' | 'closedBy' | 'harnessFailure' | 'quotaResetsAt'> {
  if (state.concluded) return { status: 'completed', concluded: true, ...closedBy(null) };
  if (!aborted && !state.interrupted && !qualification.failed()) return { status: 'completed', concluded: false, ...closedBy(null) };
  const exhausted = qualification.exhausted();
  if (exhausted || !qualification.providerFailed()) return { status: 'interrupted', concluded: false, ...closedBy(exhausted) };
  // Only the release's OAuth profile has facts to read; a profile with its own key (a fixture) has always been a provider failure.
  const failure = oauth ? openaiFailureOf(qualification.providerError(), Date.now()) : ({ kind: 'unavailable' } as const);
  return { status: 'interrupted', concluded: false, ...providerClosure(failure) };
}

/** How a session closed: by what, and, for a failure of its provider with a class, the class and the reset of a used-up quota. */
const closedBy = (by: InvestigationSessionResult['closedBy'], harnessFailure: ProviderFailureClass | null = null, quotaResetsAt: string | null = null) =>
  ({ closedBy: by, harnessFailure, quotaResetsAt }) as const;
/** An ambiguous failure closes nothing as the provider's; an unavailability is the provider's; a class is too, with its evidence. */
function providerClosure(failure: ProviderFailure) {
  if (failure.kind === 'ambiguous') return closedBy(null);
  if (failure.kind === 'unavailable') return closedBy('provider');
  return closedBy('provider', failure.kind, failure.resetsAt ?? null);
}

/** The conversation itself: the first prompt, then whatever the model does with its tools until it concludes, stops or is closed. */
async function converse<Host>(options: RoleSessionOptions<Host>, runtime: ModelRuntime, secrets: string[], signal: AbortSignal, qualification: Qualification) {
  const state: Conversation = {
    concluded: false,
    interrupted: false,
    abort() {
      // No session is open yet; the abort is replaced once it is.
    },
  };
  // After the accepted Verdict the investigation is over: the request itself is refused, not merely aborted later.
  const stream = runtime.streamSimple.bind(runtime);
  runtime.streamSimple = (...args: Parameters<typeof stream>) => {
    if (state.concluded) throw new Error(options.concludedError ?? 'TRIAGE_CONCLUDED');
    return stream(...args);
  };
  qualification.check();
  const toolCalls: Record<string, number> = {};
  // The client of the active MCP Profiles lives in this process, configured by the attempt's bootstrap alone.
  const mcp = await openMcpTools(options.mcp, signal, text => containsSecret(text, secrets));
  secrets.push(...mcp.secrets);
  const hooks: InvestigationSessionHooks<Host> = {
    shell: options.shell,
    host: options.host,
    withheld: (text: string) => containsSecret(text, secrets),
    concluded: () => state.concluded,
    onConcluded() {
      state.concluded = true;
      setImmediate(() => state.abort());
    },
    onCall: (tool: string) => void (toolCalls[tool] = (toolCalls[tool] ?? 0) + 1),
  };
  const tools = options.tools(hooks, mcp.tools);
  const { session, manager } = await openSession(options, runtime, tools, qualification).catch(async error => {
    await mcp.close();
    throw error;
  });
  state.abort = () =>
    void session.abort().catch(() => {
      // The conversation is being interrupted; a session that fails to abort ends with the attempt.
    });
  const abort = () => {
    state.interrupted = true;
    state.abort();
  };
  signal.addEventListener('abort', abort, { once: true });
  try {
    if (signal.aborted) throw new Error('STALE_TOOL_CONTEXT');
    await session.prompt(options.prompt).catch(error => {
      if (!state.concluded) throw error;
    });
    return {
      ...resultOf(state, signal.aborted, qualification, !('apiKey' in options.profile)),
      sessionFile: manager.getSessionFile() ?? null,
      sessionTools: tools.map(tool => tool.name).sort(),
      toolCalls,
    };
  } finally {
    signal.removeEventListener('abort', abort);
    session.dispose();
    await mcp.close();
  }
}

/**
 * One session of the `triager` role. Its tools are the shell and read bound to the attempt's Investigation Environment, the
 * clone request, the tools of the active MCP Profiles and `concluir_triagem`; there is no tracker write and no `ask_user`. An accepted Verdict ends it: no further model
 * request or tool call starts. Never continued: every attempt is a new session.
 */
export async function runTriagerSession(options: InvestigationSessionOptions): Promise<InvestigationSessionResult> {
  return runInvestigationSession<TriagerHost>({ ...options, tools: triagerTools });
}

/** One session of an investigation role: the Triager's, or the Retrospector's with its own tools and budget. */
export async function runInvestigationSession<Host>(options: RoleSessionOptions<Host>): Promise<InvestigationSessionResult> {
  const { profile } = options;
  const limits = (options.limits ?? triagerAttemptLimits)(options.prompt, options.signal);
  const closed = new AbortController();
  const signal = AbortSignal.any([options.signal, closed.signal]);
  const secrets: string[] = 'apiKey' in profile ? [profile.apiKey] : [];
  const safe = () => !containsSecret(options.prompt, secrets);
  const { runtime, settle } = await openRuntime(options, secrets, signal);
  try {
    // The Host budget of the attempt (`triager-v1`) bounds every session: the release profile's through its qualification (requests,
    // tool calls, bytes), a profile with its own key through the two counts.
    const qualification =
      'apiKey' in profile
        ? countBudget(runtime, signal, () => closed.abort(), limits)
        : qualifySession(runtime, signal, safe, () => closed.abort(), limits, thinkingLevelOf(profile));
    return await converse(options, runtime, secrets, signal, qualification);
  } finally {
    await settle();
  }
}
