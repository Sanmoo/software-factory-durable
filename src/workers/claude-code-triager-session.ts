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
} from './claude-code-session.js';
import { readClaudeCodeCredential } from './claude-code.js';
import { openMcpTools } from './mcp-client.js';
import { containsSecret } from './secret-scan.js';
import { triagerAttemptLimits, triagerTools } from './triager-tools.js';
import type { InvestigationSessionOptions, InvestigationSessionResult } from './triager-session.js';
import type { ClaudeCodeProfile } from './worker-start.js';

type Options = Omit<InvestigationSessionOptions, 'profile' | 'factoryRoot'> & { profile: ClaudeCodeProfile };
/** What the Host knows of the session: whether the Control accepted a Verdict, and how many calls of each tool reached it. */
type SessionState = { concluded: boolean; toolCalls: Record<string, number> };
type ModelNotFound = { status: 'failure'; code: 'WORKER_MODEL_NOT_FOUND' };

/** The credential of the `triager` entry, read from its file and registered as the session's first secret; a prompt carrying it is refused. */
async function registeredCredential(options: Options, secrets: string[]) {
  const credential = await readClaudeCodeCredential(options.profile.credentialFile);
  secrets.push(credential.value);
  if (containsSecret(options.prompt, secrets)) throw new Error('WORKER_BOOTSTRAP_INVALID');
  return credential;
}

/**
 * The Triager's tools, the Pi's definitions over the attempt's shell and Host, and the selected tools of the active MCP Profiles from the
 * client in this process (the binary never gets a server's address or token); no result carrying a registered secret reaches the model.
 */
function sessionTools(options: Options, secrets: readonly string[], state: SessionState, mcp: ToolDefinition[]): ToolDefinition[] {
  return triagerTools(
    {
      shell: options.shell,
      host: options.host,
      withheld: text => containsSecret(text, secrets),
      concluded: () => state.concluded,
      // The hook that ends the turn after this call stops the session: the binary makes no further request.
      onConcluded: () => void (state.concluded = true),
      onCall: tool => void (state.toolCalls[tool] = (state.toolCalls[tool] ?? 0) + 1),
    },
    mcp,
  );
}

/**
 * How the session ended, from Host facts only: an accepted Verdict completes it whatever ended the binary afterwards. A failed request to
 * the model closes the session as the provider's failure, as any provider error does on the Pi: the Triage has no credential Block nor
 * wait, so a refused credential and a quota limit are only a failed attempt. A model the provider does not know fails the attempt with the
 * code the other roles record, since another attempt with the same profile cannot succeed.
 */
function resultOf(
  state: SessionState,
  ended: boolean,
  failure: HarnessFailure | undefined,
  closure: BudgetClosure | undefined,
): Pick<InvestigationSessionResult, 'status' | 'concluded' | 'closedBy'> | ModelNotFound {
  if (state.concluded) return { status: 'completed', concluded: true, closedBy: null };
  if (ended) return { status: 'completed', concluded: false, closedBy: null };
  const closedBy = closedByBudget(closure);
  if (!closedBy && failure === 'model-not-found') return { status: 'failure', code: 'WORKER_MODEL_NOT_FOUND' };
  return { status: 'interrupted', concluded: false, closedBy: closedBy ?? (failure ? 'provider' : null) };
}

/** A count of `triager-v1` the session passed closes it by that count; its tool bytes, as on the Pi, by none. */
const closedByBudget = (closure: BudgetClosure | undefined) => (closure && 'budgetExhausted' in closure ? closure.budgetExhausted : undefined);

/**
 * The first turn, in which the binary announces its inventory and appends the prompt without inference, then the Triager's one turn.
 * Whether it ended by itself, with a successful result.
 */
async function converse(turns: ReturnType<typeof sessionTurns>, input: ReturnType<typeof sessionInput>) {
  await turns.next();
  // A binary that ended without announcing a session never ran: the attempt failed, with no inventory to call a drift.
  if (turns.sessionId() === undefined) throw new Error('TRIAGER_SESSION_FAILED');
  input.turn([]);
  return (await turns.next())?.subtype === 'success';
}

/**
 * One session of the `triager` role on the Claude Code Harness, always a new one: the Pi's Triager tools behind the Factory's MCP server, in
 * the attempt's Investigation Environment, and none of the binary's own. An accepted Verdict ends it: no further model request or tool call
 * starts. A refused inventory or another model's response ends it with the code the other roles use.
 */
export async function runClaudeCodeTriagerSession(options: Options): Promise<InvestigationSessionResult | ModelNotFound> {
  const { profile } = options;
  const limits = triagerAttemptLimits(options.prompt, options.signal);
  const secrets: string[] = [];
  const credential = await registeredCredential(options, secrets);
  const directories = await privateDirectories(profile.directory);
  const abort = new AbortController();
  const end = () => abort.abort();
  options.signal.addEventListener('abort', end, { once: true });
  const state: SessionState = { concluded: false, toolCalls: {} };
  const mcp = await openMcpTools(options.mcp, abort.signal, text => containsSecret(text, secrets));
  secrets.push(...mcp.secrets);
  const tools = sessionTools(options, secrets, state, mcp.tools);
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
    tools: tools.map(definition => budget.tool(definition)),
    stop: concluded,
    exits,
  });
  let failure: HarnessFailure | undefined;
  const announced = tools.map(definition => announcedToolName(definition.name));
  const fail = (found: HarnessFailure) => {
    failure ??= found;
    end();
  };
  const turns = sessionTurns(session, announced, profile.modelId, concluded, end, fail, message => {
    budget.observe(message);
    usage.observe(message);
  });
  let ended = false;
  try {
    ended = await converse(turns, input);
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
  const result = resultOf(state, ended && !abort.signal.aborted, failure, budget.closure());
  if (result.status === 'failure') return result;
  return {
    ...result,
    sessionFile: await preservedSession(profile.directory, directories.config, turns.sessionId(), undefined),
    sessionTools: tools.map(definition => definition.name).sort(),
    toolCalls: state.toolCalls,
  };
}
