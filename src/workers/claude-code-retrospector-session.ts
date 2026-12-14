import type { InvestigationSessionOptions } from './triager-session.js';
import type { RetrospectorHost } from './retrospector-tools.js';
import { retrospectorAttemptLimits, retrospectorTools } from './retrospector-tools.js';
import type { RetrospectorSessionResult } from './retrospector-session.js';
import type { ClaudeCodeProfile } from './worker-start.js';
import { runClaudeCodeInvestigationSession } from './claude-code-investigation-session.js';

type Options = Omit<InvestigationSessionOptions<RetrospectorHost>, 'profile' | 'factoryRoot' | 'mcp'> & { profile: ClaudeCodeProfile };

/**
 * One session of the `retro` role on the Claude Code Harness, always a new one: the Pi's Retrospector tools (`bash`, `read` and
 * `concluir_retro`) behind the Factory's MCP server, in the attempt's Investigation Environment, no MCP Profile and no `ask_user`. An
 * accepted result ends it: no further model request or tool call starts; a refused result is terminal too, as on the Pi.
 */
export function runClaudeCodeRetrospectorSession(options: Options): Promise<RetrospectorSessionResult> {
  return runClaudeCodeInvestigationSession({
    ...options,
    limits: retrospectorAttemptLimits,
    sessionFailedCode: 'RETROSPECTOR_SESSION_FAILED',
    tools: hooks => retrospectorTools(hooks),
  });
}
