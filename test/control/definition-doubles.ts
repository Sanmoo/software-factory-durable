import type { FactoryDefinitionInForce, FactoryDefinitionPort } from '../../src/control/index.js';

// A DOUBLE of Control's Factory definition port for the flow tests: the test names, per commit, the composition its Host would have of
// that definition, and merges a commit the cycle after. It keeps no bookkeeping of its own: which composition stays alive for an
// Execution is the production port's rule, tested with the port itself (test/entrypoints/configuration-definition.test.ts).
export type DefinitionDouble = {
  port: FactoryDefinitionPort;
  /** The commit in force now. */
  commit(): string;
  /** A commit the enforcer applies at the end of the next polling cycle, as a merge of the definition branch does. */
  merge(commit: string): void;
};

export function definitionDouble(input: { start: string; compositions: Record<string, FactoryDefinitionInForce> }): DefinitionDouble {
  let current = input.start;
  let pending: string | undefined;
  const composition = (commit: string) => input.compositions[commit];
  return {
    commit: () => current,
    merge: commit => void (pending = commit),
    port: {
      commit: () => current,
      async apply() {
        if (pending === undefined) return null;
        current = pending;
        pending = undefined;
        return { commit: current, composed: composition(current)! };
      },
      // The test owns the compositions of its fixture: holding one costs nothing.
      hold: () => {},
      release: () => {},
      fixed: commit => composition(commit),
    },
  };
}
