import type { OutputReference } from '../../records/index.js';
import type { RetrospectorSessionOptions, RetrospectorSessionResult } from '../retrospector-session.js';
import type { Invocation } from '../worker-start.js';
import type { HarnessStart, SessionUsage, WithoutDirectory } from './types.js';

export type { RetrospectorSessionOptions, RetrospectorSessionResult } from '../retrospector-session.js';

// Apart from the data types (`types.ts`) because a session's types are its code's: the worker start, which the sessions import, reads
// only those.
type PiWorkerSession = (typeof import('../worker-session.js'))['executeSession'];
type ClaudeCodeWorkerSession = (typeof import('../claude-code-session.js'))['executeSession'];
/** What a Builder's or Reviewer's session gets besides its profile, the same on every Harness. */
export type WorkerSessionOptions = Omit<Parameters<PiWorkerSession>[0], 'profile' | 'oauth'> & {
  oauth: NonNullable<Parameters<PiWorkerSession>[0]['oauth']>;
};
export type WorkerSessionResult = Awaited<ReturnType<PiWorkerSession | ClaudeCodeWorkerSession>>;
/** What a Triager session gets besides its profile, the same on every Harness. */
export type TriagerSessionOptions = Omit<import('../triager-session.js').InvestigationSessionOptions, 'profile'>;
export type TriagerSessionResult = Awaited<ReturnType<(typeof import('../claude-code-triager-session.js'))['runClaudeCodeTriagerSession']>>;

/**
 * One Harness, as the worker that runs it and the host that launches it see it. Its sessions are loaded only when they run, so the
 * Claude Code one never loads the Pi SDK.
 */
export type HarnessAdapter<Profile extends { directory: string }> = HarnessStart<Profile> & {
  /** The kind of the profile's credential, as the host knows it before the worker starts (null: unknown); never its value. */
  credentialKind(profile: WithoutDirectory<Profile>): Promise<string | null>;
  /** One activation of a Builder's or Reviewer's session, its start receipt already synchronized. */
  workerSession(options: WorkerSessionOptions & { profile: Profile }, invocation: Invocation, receipt: OutputReference): Promise<WorkerSessionResult>;
  /** One Triager session of an attempt. */
  triagerSession(options: TriagerSessionOptions & { profile: Profile }): Promise<TriagerSessionResult>;
  /** One Retrospector session of an attempt. */
  retrospectorSession(options: Omit<RetrospectorSessionOptions, 'profile'> & { profile: Profile }): Promise<RetrospectorSessionResult>;
  /** The usage of a preserved session, from the file in which this Harness records it; `sessionId` names it when that file does not. */
  sessionUsage(data: Buffer, sessionId: string): SessionUsage;
};
