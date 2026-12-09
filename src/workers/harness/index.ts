import type { Harness } from '../../contracts/index.js';
import type { ClaudeCodeProfile, ReviewerProfile, WithoutDirectory } from './types.js';
import { piHarness } from './pi.js';
import { claudeCodeHarness } from './claude-code.js';

export type { ClaudeCodeProfile, HarnessAdapter, HarnessStartReceipt, ReviewerProfile, WithoutDirectory } from './types.js';
export type { SessionTokens, SessionUsage, SessionUsageEntry } from './types.js';
export { piHarness, claudeCodeHarness };

/** A profile of any Harness; one without `harness` is the Pi's. */
export type WorkerProfile = ReviewerProfile | ClaudeCodeProfile;
/** A profile as the host launches it, before the worker has its directory. */
export type LaunchProfile = WithoutDirectory<WorkerProfile>;

// The module picks the adapter of the profile's Harness, so no caller tests the Harness itself.
export const profileValid = (profile: WorkerProfile) =>
  profile.harness === 'claude-code' ? claudeCodeHarness.profileValid(profile) : piHarness.profileValid(profile);
export const startReceipt = (profile: WorkerProfile) =>
  profile.harness === 'claude-code' ? claudeCodeHarness.startReceipt(profile) : piHarness.startReceipt(profile);
export const credentialKind = (profile: LaunchProfile) =>
  profile.harness === 'claude-code' ? claudeCodeHarness.credentialKind(profile) : piHarness.credentialKind(profile);
/** The usage of a session the Harness `harness` preserved, from the file that Harness records it in. */
export const sessionUsage = (harness: Harness, data: Buffer, sessionId: string) =>
  harness === 'claude-code' ? claudeCodeHarness.sessionUsage(data, sessionId) : piHarness.sessionUsage(data, sessionId);
