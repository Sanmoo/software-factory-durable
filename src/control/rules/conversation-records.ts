import type { WorkClaim } from '../types.js';

// The records the conversation seam reads, converted by `factory-storage-8-to-9` from the publication states of before the seam. The
// conversion of every artifact the seam takes over lives here: a later artifact adds its own step to `workFourToFive`, in the same format.

export const conversationMigration = 'factory-storage-8-to-9';

/** A publication state of before the seam, in the seam's states: a send in doubt is `uncertain`; every other state keeps its name. */
const conversationStateOf = (state: string) => (state === 'ambiguous' ? 'uncertain' : state);

type Work = { claim?: WorkClaim | null };
const copy = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

/**
 * `factory.work` v4 → v5: the Claim's publication in the seam's states. Its reference, its failures, its wait, its comment and its code are
 * kept; a Claim in doubt (`ambiguous`) is `uncertain`, so the next read decides it.
 */
export function workFourToFive<T extends { work?: unknown }>(value: T): T {
  const recorded = value.work as Work | null | undefined;
  const state = recorded?.claim?.publication.state as string | undefined;
  if (!recorded?.claim || state === undefined || conversationStateOf(state) === state) return value;
  const work = copy(recorded);
  work.claim!.publication.state = conversationStateOf(state) as WorkClaim['publication']['state'];
  return { ...value, work };
}
