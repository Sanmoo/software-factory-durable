// The preserved session copies a Retro hands over to its Retrospector. The Control names each session of a handed Work from the Work's
// record and asks for its copy by identity; only the Records area's copy is read, confined and verified against the hash the Work
// recorded. The runtime tree is never read here, so no profile and no credential can reach the environment through this port.
import type { SessionFormat } from '../contracts/index.js';
import { readPreservedSessionCopy } from './session-copy.js';

/** The session copies one Retrospector attempt may read: those of the handed Works' Executions, by Work and copy name. */
export function createRetroSessions(root: string) {
  return {
    read(copy: { workId: string; name: string; sha256: string; format: SessionFormat }) {
      return readPreservedSessionCopy(root, copy);
    },
  };
}
