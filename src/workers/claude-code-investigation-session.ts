import type { ToolDefinition } from '#factory-pi';
import {
  announcedToolName,
  harnessQuery,
  preservedSession,
  privateDirectories,
  sessionInput,
  sessionBudget,
  sessionTurns,
  usageRecord,
  type BudgetClosure,
  type HarnessFailure,
  type HarnessRequestFailure,
} from './claude-code-session.js';
import { harnessFailureCodes } from '../contracts/index.js';
import { readClaudeCodeCredential } from './claude-code.js';
import { openMcpTools } from './mcp-client.js';
import type { QualificationLimits } from './oauth-qualification.js';
import { containsSecret } from './secret-scan.js';
import type { InvestigationSessionHooks, InvestigationSessionOptions, InvestigationSessionResult } from './triager-session.js';
import type { ClaudeCodeProfile } from './worker-start.js';

/** What a Retrospector or Triager attempt contributes to the shared Claude Code investigation session. */
export type ClaudeCodeInvestigationOptions<Host> = Omit<InvestigationSessionOptions<Host>, 'profile' | 'factoryRoot'> & {
  profile: ClaudeCodeProfile;
  /** The role's tool set over its Host facts and the selected tools of the active MCP Profiles. */
  tools(hooks: InvestigationSessionHooks<Host>, mcp: ToolDefinition[]): ToolDefinition[];
  limits(prompt: string, signal: AbortSignal): QualificationLimits;
  /** The code an attempt fails with when the binary ended without announcing a session. */
  sessionFailedCode: string;
};
/** A failed request the session ended on, as the other roles say it: the attempt fails with the code the Harness failure gives them. */
export type HarnessFailed = { status: 'failure'; code: (typeof harnessFailureCodes)[Exclude<HarnessFailure, 'provider-unavailable'>] };
export type ClaudeCodeInvestigationResult = InvestigationSessionResult | HarnessFailed;

/** What the Host knows of the session: whether the Control accepted a result, and how many calls of each tool reached it. */
type SessionState = { concluded: boolean; toolCalls: Record<string, number> };

/** The credential of the role's entry, read from its file and registered as the session's first secret; a prompt carrying it is refused. */
async function registeredCredential(options: { profile: ClaudeCodeProfile; prompt: string }, secrets: string[]) {
  const credential = await readClaudeCodeCredential(options.profile.credentialFile);
  secrets.push(credential.value);
  if (containsSecret(options.prompt, secrets)) throw new Error('WORKER_BOOTSTRAP_INVALID');
  return credential;
}

/**
 * How the session ended, from Host facts only: an accepted result completes it whatever ended the binary afterwards, and nothing else
 * reclassifies it. A failed request to the model that repeating cannot fix (a refused credential, a model the provider does not know, the
 * credential's quota, a balance too low, the provider's rate limit) fails the attempt with the code the Builder and the Reviewers give the
 * same cause, which is all the Control reads; an investigation attempt holds no credential nor waits. A transient failure of the provider
 * closes it as the provider's, as any provider error does on the Pi. The Host's own budget closes it by its count first.
 */
function resultOf(
  state: SessionState,
  ended: boolean,
  failure: HarnessFailure | undefined,
  closure: BudgetClosure | undefined,
): Pick<InvestigationSessionResult, 'status' | 'concluded' | 'closedBy'> | HarnessFailed {
  if (state.concluded) return { status: 'completed', concluded: true, closedBy: null };
  if (ended) return { status: 'completed', concluded: false, closedBy: null };
  const closedBy = closedByBudget(closure);
  if (!closedBy && failure && failure !== 'provider-unavailable') return { status: 'failure', code: harnessFailureCodes[failure] };
  return { status: 'interrupted', concluded: false, closedBy: closedBy ?? (failure ? 'provider' : null) };
}

/** A count of the attempt budget the session passed closes it by that count; its tool bytes, as on the Pi, by none. */
const closedByBudget = (closure: BudgetClosure | undefined) => (closure && 'budgetExhausted' in closure ? closure.budgetExhausted : undefined);

/**
 * The first turn, in which the binary announces its inventory and appends the prompt without inference, then the investigation's one turn.
 * Whether it ended by itself, with a successful result.
 */
async function converse(turns: ReturnType<typeof sessionTurns>, input: ReturnType<typeof sessionInput>, sessionFailedCode: string) {
  await turns.next();
  // A binary that ended without announcing a session never ran: the attempt failed, with no inventory to call a drift.
  if (turns.sessionId() === undefined) throw new Error(sessionFailedCode);
  input.start();
  return (await turns.next())?.subtype === 'success';
}

/** A throw after the Host concluded is a result the binary sees, not an error that would send the turn back to the model. */
function concludedResult(tool: ToolDefinition, concluded: () => boolean): ToolDefinition {
  return {
    ...tool,
    async execute(...args) {
      try {
        return await tool.execute(...args);
      } catch (error) {
        if (!concluded()) throw error;
        return { content: [{ type: 'text' as const, text: error instanceof Error ? error.message : String(error) }], details: {} };
      }
    },
  };
}

/**
 * One investigation session on the Claude Code Harness, always a new one: the role's Pi tools behind the Factory's MCP server, in the
 * attempt's Investigation Environment, and none of the binary's own. An accepted result ends it: no further model request or tool call
 * starts. A refused inventory or another model's response ends it with the code the other roles use.
 */
export async function runClaudeCodeInvestigationSession<Host>(options: ClaudeCodeInvestigationOptions<Host>): Promise<ClaudeCodeInvestigationResult> {
  const { profile } = options;
  const limits = options.limits(options.prompt, options.signal);
  const secrets: string[] = [];
  const credential = await registeredCredential(options, secrets);
  const directories = await privateDirectories(profile.directory);
  const abort = new AbortController();
  const end = () => abort.abort();
  options.signal.addEventListener('abort', end, { once: true });
  const state: SessionState = { concluded: false, toolCalls: {} };
  const mcp = await openMcpTools(options.mcp, abort.signal, text => containsSecret(text, secrets));
  secrets.push(...mcp.secrets);
  const tools = options.tools(
    {
      shell: options.shell,
      host: options.host,
      withheld: text => containsSecret(text, secrets),
      concluded: () => state.concluded,
      // The hook that ends the turn after this call stops the session: the binary makes no further request.
      onConcluded: () => void (state.concluded = true),
      onCall: tool => void (state.toolCalls[tool] = (state.toolCalls[tool] ?? 0) + 1),
    },
    mcp.tools,
  );
  const budget = sessionBudget(limits, end);
  const usage = usageRecord(profile.directory);
  const exits: Promise<unknown>[] = [];
  const input = sessionInput(options.prompt);
  const concluded = () => state.concluded;
  const { deadlineMs } = limits;
  const session = harnessQuery({
    input: input.input,
    profile,
    credential,
    directories,
    abort,
    deadlineMs,
    systemPrompt: profile.systemPrompt,
    tools: tools.map(definition => concludedResult(budget.tool(definition), () => state.concluded)),
    stop: concluded,
    exits,
  });
  let failure: HarnessRequestFailure | undefined;
  const announced = tools.map(definition => announcedToolName(definition.name));
  const fail = (found: HarnessRequestFailure) => {
    failure ??= found;
    end();
  };
  const turns = sessionTurns(session, announced, profile.modelId, concluded, end, fail, message => {
    budget.observe(message);
    usage.observe(message);
  });
  let ended = false;
  try {
    ended = await converse(turns, input, options.sessionFailedCode);
  } catch (error) {
    if (!abort.signal.aborted) throw error;
  } finally {
    options.signal.removeEventListener('abort', end);
    input.close();
    session.close();
    usage.close();
    await mcp.close();
  }
  await Promise.all(exits);
  const result = resultOf(state, ended && !abort.signal.aborted, failure?.failure, budget.closure());
  if (result.status === 'failure') return result;
  return {
    ...result,
    sessionFile: await preservedSession(profile.directory, directories.config, turns.sessionId(), undefined),
    sessionTools: tools.map(definition => definition.name).sort(),
    toolCalls: state.toolCalls,
  };
}
