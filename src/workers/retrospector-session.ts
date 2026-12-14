import type { InvestigationShell } from '../sandbox/index.js';
import { retrospectorAttemptLimits, retrospectorTools, type RetrospectorHost } from './retrospector-tools.js';
import type { TriagerHost } from './triager-tools.js';
import { runInvestigationSession, type InvestigationSessionResult } from './triager-session.js';
import type { ReviewerProfile } from './worker-start.js';

export type RetrospectorSessionOptions = {
  profile: ReviewerProfile;
  /** The complete first prompt (the pack's `retro` template, already filled). Sent as it is: no template of the session expands it. */
  prompt: string;
  /** The shell of THIS attempt's Investigation Environment, held by the process that runs the session. */
  shell: InvestigationShell;
  host: RetrospectorHost;
  signal: AbortSignal;
  /** Installation root of an OAuth profile's credential store; a profile with its own key needs none. */
  factoryRoot?: string;
};

/**
 * One session of the `retro` role: the shell and `read` bound to the attempt's Investigation Environment and `concluir_retro`. No MCP, no
 * clone request and no `ask_user`; there is no tracker write. An accepted result ends it: no further model request or tool call starts.
 * Never continued: every attempt is a new session.
 */
export async function runRetrospectorSession(options: RetrospectorSessionOptions): Promise<InvestigationSessionResult> {
  return runInvestigationSession({
    ...options,
    // The session machinery hands `host` to the tools it builds and to nothing else: the Retrospector's tools take their own host.
    host: options.host as unknown as TriagerHost,
    tools: hooks => retrospectorTools(hooks as unknown as Parameters<typeof retrospectorTools>[0]),
    concludedError: 'RETRO_CONCLUDED',
    limits: retrospectorAttemptLimits,
  });
}
