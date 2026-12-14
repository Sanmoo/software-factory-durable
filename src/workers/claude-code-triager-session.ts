import type { InvestigationSessionOptions, InvestigationSessionResult } from './triager-session.js';
import { triagerAttemptLimits, triagerTools } from './triager-tools.js';
import type { ClaudeCodeProfile } from './worker-start.js';
import { runClaudeCodeInvestigationSession } from './claude-code-investigation-session.js';

type Options = Omit<InvestigationSessionOptions, 'profile' | 'factoryRoot'> & { profile: ClaudeCodeProfile };

/**
 * One session of the `triager` role on the Claude Code Harness, always a new one: the Pi's Triager tools behind the Factory's MCP server, in
 * the attempt's Investigation Environment, and none of the binary's own. An accepted Verdict ends it: no further model request or tool call
 * starts. A refused inventory or another model's response ends it with the code the other roles use.
 */
export function runClaudeCodeTriagerSession(options: Options): Promise<InvestigationSessionResult | { status: 'failure'; code: 'WORKER_MODEL_NOT_FOUND' }> {
  return runClaudeCodeInvestigationSession({
    ...options,
    limits: triagerAttemptLimits,
    sessionFailedCode: 'TRIAGER_SESSION_FAILED',
    tools: (hooks, mcp) => triagerTools(hooks, mcp),
  });
}
