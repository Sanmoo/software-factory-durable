// What the Control injects into the first prompt of a Retrospector, as text. Pure: the caller passes what it prepared. Exactly four fields:
// the Works with the file of their index, the clone the environment mounts, the destinations that are on and the time left.

import { retroIndexListing } from './retro-index.js';

export type RetroPromptWork = { ticket: string; signals: readonly string[]; file: string };

/** The clone of the repository the attempt mounts read-only: where it is, the branch of its base and the commit at its tip. */
export type RetroPromptClone = { path: string; repository: string; base: string; commit: string };

/** Where the attempt mounts the index of its Works when the caller names no other path (the real environment's `confinedMount`). */
export const retroIndexDirectory = '/repos/index';

export type RetrospectorActivationText = {
  index: string;
  repository: string;
  outputs: string;
  remainingInvestigationTime: string;
};

/** The four values the pack's `retro` template receives, from what the attempt prepared. */
export function retrospectorActivation(input: {
  works: readonly RetroPromptWork[];
  clone: RetroPromptClone;
  /** The index directory as the commands of the attempt see it: the path the environment gave the mount of the Works. */
  indexDirectory: string;
  outputs: { repository: boolean; factory: boolean };
  remainingMs: number;
}): RetrospectorActivationText {
  const on = [input.outputs.repository ? '`repository`' : null, input.outputs.factory ? '`factory`' : null].filter((item): item is string => item !== null);
  return {
    index: retroIndexListing(input.works, input.indexDirectory),
    repository:
      `${input.clone.repository} is cloned at ${input.clone.path} (read-only, with its history), on the branch \`${input.clone.base}\`, ` +
      `at commit ${input.clone.commit}.`,
    outputs: on.length
      ? `On: ${on.join(' and ')}. Produce Candidates only for ${on.length === 1 ? 'this destination' : 'these destinations'}; one of another destination is discarded.`
      : 'No destination is on: this Retro registers only the state of its Works, with no Candidate.',
    remainingInvestigationTime: `${Math.max(0, Math.floor(input.remainingMs / 60_000))} minutes`,
  };
}
