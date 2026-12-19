import { harnessOf, type Harness, type SessionFormat } from '../contracts/index.js';

/**
 * The Host-observed identity of a Builder session preserved by its boot owner after the worker ended (Pi
 * SessionManager JSONL v3, or the Claude Code's own session, opaque). `ref` is relative to the installation root (a host runtime path, never guest-writable); no content. `profile`
 * is what a continuation must match: Harness, SDK profile (on Claude Code, the binary version), provider/model, skill pack and the exact
 * tool set of that session. `harness` is
 * absent in a profile recorded before the Harness existed: that session is the Pi's (no storage migration).
 */
export type SessionProfile = {
  sdkProfile: string;
  providerId: string;
  modelId: string;
  skillPack: string | null;
  tools: string[];
  harness?: Harness;
  /** The name of the Model profile the session ran under; absent in a profile recorded before profiles had names. It is no part of what a continuation must match. */
  modelProfile?: string;
};
export type WorkerSessionRef = { ref: string; sessionId: string; sha256: string; bytes: number; format: SessionFormat; profile: SessionProfile };
/** Q6 `observe` of a preserved session for a planned continuation: available and compatible, or why it cannot be continued. */
export type SessionObservation =
  { state: 'compatible'; session: WorkerSessionRef } | { state: 'lost' | 'altered' | 'incompatible' | 'unavailable'; code: string; differences: string[] };

/** The Builder tool set and the native Edit offer are one rule of `contracts`, shared with the Host's observation of a preserved session. */
export { builderToolNames, editOffered } from '../contracts/index.js';
/** Fields of a recorded session profile that differ from the planned one (empty = compatible). */
export function compareSessionProfile(recorded: SessionProfile, planned: SessionProfile): string[] {
  const differences: string[] = [];
  if (harnessOf(recorded.harness) !== harnessOf(planned.harness)) differences.push('harness');
  for (const key of ['sdkProfile', 'providerId', 'modelId', 'skillPack'] as const) if (recorded[key] !== planned[key]) differences.push(key);
  if (JSON.stringify([...recorded.tools].sort()) !== JSON.stringify([...planned.tools].sort())) differences.push('tools');
  return differences;
}
