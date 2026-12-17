// What the Control injects into the first prompt of a Retrospector, as text. Pure: the caller passes what it prepared. Exactly six fields:
// the Works with the file of their index, the memory of earlier Retros, the clone the environment mounts, the destinations that are on,
// the room of investigated Works and the time left.

import { retroMemoryListing, type RetroMemoryFacts } from './retro-memory.js';

export type RetroPromptWork = { ticket: string; signals: readonly string[]; file: string };

/** The clone of the repository the attempt mounts read-only: where it is, the branch of its base and the commit at its tip. */
export type RetroPromptClone = { path: string; repository: string; base: string; commit: string };

export type RetrospectorActivationText = {
  index: string;
  memory: string;
  repository: string;
  outputs: string;
  investigatedWorks: string;
  remainingInvestigationTime: string;
};

/** The six values the pack's `retro` template receives, from what the attempt prepared. */
export function retrospectorActivation(input: {
  works: readonly RetroPromptWork[];
  clone: RetroPromptClone;
  /** The index directory as the commands of the attempt see it: the path the environment gave the mount of the Works. */
  indexDirectory: string;
  /** The memory directory as the commands of the attempt see it and the memory of the earlier Retros of the repository. */
  memory: { directory: string; facts: RetroMemoryFacts };
  outputs: { repository: boolean; factory: boolean };
  /** `retro.investigatedWorks`: the ceiling of Works whose sessions the agent may read. */
  investigatedWorks: number;
  remainingMs: number;
}): RetrospectorActivationText {
  const on = [input.outputs.repository ? '`repository`' : null, input.outputs.factory ? '`factory`' : null].filter((item): item is string => item !== null);
  return {
    index: retroIndexListing(input.works, input.indexDirectory),
    memory: retroMemoryListing(input.memory.facts, input.memory.directory),
    repository:
      `${input.clone.repository} is cloned at ${input.clone.path} (read-only, with its history), on the branch \`${input.clone.base}\`, ` +
      `at commit ${input.clone.commit}.`,
    outputs: on.length
      ? `On: ${on.join(' and ')}. Produce Candidates only for ${on.length === 1 ? 'this destination' : 'these destinations'}; one of another destination is discarded.`
      : 'No destination is on: this Retro registers only the state of its Works, with no Candidate.',
    investigatedWorks: `Up to ${input.investigatedWorks} Works may be investigated; a result that states more is refused.`,
    remainingInvestigationTime: `${Math.max(0, Math.floor(input.remainingMs / 60_000))} minutes`,
  };
}

/** The activation's list of the Works and where their index is, as the Retrospector reads it. */
export function retroIndexListing(facts: readonly { ticket: string; file: string; signals: readonly string[] }[], directory: string): string {
  if (!facts.length) return `No Work was handed to this Retro.\n`;
  return [
    `The index of each handed Work is one file under ${directory}:`,
    '',
    ...facts.map(work => `- ${work.ticket}: ${directory}/${work.file} (signals: ${work.signals.join(', ') || 'none'})`),
    '',
  ].join('\n');
}
