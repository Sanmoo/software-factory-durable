import { harnessOf, type Harness } from '../../contracts/index.js';
import type { OutputReference } from '../../records/index.js';
import type { Invocation } from '../worker-start.js';
import type { HarnessAdapter, RetrospectorSessionOptions, RetrospectorSessionResult, TriagerSessionOptions, WorkerSessionOptions } from './adapter.js';
import type { LaunchProfile, WorkerProfile } from './types.js';
import { piHarness } from './pi.js';
import { claudeCodeHarness } from './claude-code.js';

export type { HarnessStartReceipt, LaunchProfile, SessionTokens, SessionUsage, SessionUsageEntry, WorkerProfile } from './types.js';

const adapters = { pi: piHarness, 'claude-code': claudeCodeHarness } satisfies Record<Harness, unknown>;
// Each operation picks the adapter of its profile's own Harness, so an adapter only ever gets a profile of its Harness and no caller tests
// the Harness itself.
const adapterOf = (harness: Harness) => adapters[harness] as HarnessAdapter<WorkerProfile>;

export const profileValid = (profile: WorkerProfile) => adapterOf(harnessOf(profile.harness)).profileValid(profile);
export const startReceipt = (profile: WorkerProfile) => adapterOf(harnessOf(profile.harness)).startReceipt(profile);
export const credentialKind = (profile: LaunchProfile) => adapterOf(harnessOf(profile.harness)).credentialKind(profile);
export const workerSession = (options: WorkerSessionOptions & { profile: WorkerProfile }, invocation: Invocation, receipt: OutputReference) =>
  adapterOf(harnessOf(options.profile.harness)).workerSession(options, invocation, receipt);
export const triagerSession = (options: TriagerSessionOptions & { profile: WorkerProfile }) =>
  adapterOf(harnessOf(options.profile.harness)).triagerSession(options);
export const retrospectorSession = (options: Omit<RetrospectorSessionOptions, 'profile'> & { profile: WorkerProfile }): Promise<RetrospectorSessionResult> =>
  adapterOf(harnessOf(options.profile.harness)).retrospectorSession(options);
/** The usage of a session the Harness `harness` preserved, from the file that Harness records it in. */
export const sessionUsage = (harness: Harness, data: Buffer, sessionId: string) => adapterOf(harness).sessionUsage(data, sessionId);
