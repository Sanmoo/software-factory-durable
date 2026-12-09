import type { OutputReference } from '../../records/index.js';
import type { Invocation } from '../worker-start.js';
import type { ClaudeCodeProfile, ReviewerProfile, WorkerProfile } from './index.js';

// The session of each role on each Harness. Apart from the adapters' other operations because the sessions themselves start the worker
// through the module: each Harness's session code is loaded only when its session runs, so the Claude Code one never loads the Pi SDK.

type PiWorkerSession = (typeof import('../worker-session.js'))['executeSession'];
type ClaudeCodeWorkerSession = (typeof import('../claude-code-session.js'))['executeSession'];
/** What a Builder's or Reviewer's session gets besides its profile, the same on every Harness. */
export type WorkerSessionOptions = Omit<Parameters<PiWorkerSession>[0], 'profile' | 'oauth'> & {
  oauth: NonNullable<Parameters<PiWorkerSession>[0]['oauth']>;
};
export type WorkerSessionResult = Awaited<ReturnType<PiWorkerSession | ClaudeCodeWorkerSession>>;
/** What a Triager session gets besides its profile, the same on every Harness. */
export type TriagerSessionOptions = Omit<import('../triager-session.js').TriagerSessionOptions, 'profile'>;
export type TriagerSessionResult = Awaited<ReturnType<(typeof import('../claude-code-triager-session.js'))['runClaudeCodeTriagerSession']>>;

/** The sessions of one Harness. */
export type HarnessSessions<Profile extends { directory: string }> = {
  /** One activation of a Builder's or Reviewer's session, its start receipt already synchronized. */
  workerSession(options: WorkerSessionOptions & { profile: Profile }, invocation: Invocation, receipt: OutputReference): Promise<WorkerSessionResult>;
  /** One Triager session of an attempt. */
  triagerSession(options: TriagerSessionOptions & { profile: Profile }): Promise<TriagerSessionResult>;
};

export const piSessions: HarnessSessions<ReviewerProfile> = {
  workerSession: async (options, invocation, receipt) => (await import('../worker-session.js')).executeSession(options, invocation, receipt),
  triagerSession: async options => (await import('../triager-session.js')).runTriagerSession(options),
};

export const claudeCodeSessions: HarnessSessions<ClaudeCodeProfile> = {
  async workerSession({ profile, records, sandbox, oauth, questions, onHandoff, bootSwap }, invocation, receipt) {
    const session = { profile, records, sandbox, oauth, ...(questions && { questions }), ...(onHandoff && { onHandoff }), ...(bootSwap && { bootSwap }) };
    return (await import('../claude-code-session.js')).executeSession(session, invocation, receipt);
  },
  // The installation root is the Pi credential store's; a session on Claude Code reads the role's own file.
  async triagerSession({ factoryRoot: _, ...options }) {
    return (await import('../claude-code-triager-session.js')).runClaudeCodeTriagerSession(options);
  },
};

// The module picks the sessions of the profile's Harness, so no caller tests the Harness itself.
export function workerSession(options: WorkerSessionOptions & { profile: WorkerProfile }, invocation: Invocation, receipt: OutputReference) {
  const { profile } = options;
  return profile.harness === 'claude-code'
    ? claudeCodeSessions.workerSession({ ...options, profile }, invocation, receipt)
    : piSessions.workerSession({ ...options, profile }, invocation, receipt);
}
export function triagerSession(options: TriagerSessionOptions & { profile: WorkerProfile }) {
  const { profile } = options;
  return profile.harness === 'claude-code' ? claudeCodeSessions.triagerSession({ ...options, profile }) : piSessions.triagerSession({ ...options, profile });
}
