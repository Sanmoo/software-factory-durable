// What one Retrospector attempt leaves under `<root>/retro/a/<attempt>`: its bootstrap (which holds the activation prompt), its session
// file and, on Claude Code, its usage record, where the cost of the Retro is read. Read only for `usage` and the removal the tests do; an
// attempt is named by its reference, never by a path.
import { attemptUsage, type AttemptDetails } from './attempt-details.js';
import type { SessionUsage } from './harness/index.js';
import { retrospectorAttemptDirectory } from './retrospector.js';

const layout: AttemptDetails = { directory: retrospectorAttemptDirectory, codePrefix: 'RETROSPECTOR' };

/** The sessions the Retrospector attempts of one installation root leave, read for the cost of a Retro. */
export function createRetrospectorDetails(root: string) {
  return {
    /** Model usage of the attempt's session as the Harness recorded it (no hash was ever recorded: read as it is, unverified). */
    async usage(attempt: string): Promise<SessionUsage> {
      return attemptUsage(root, attempt, layout);
    },
  };
}
