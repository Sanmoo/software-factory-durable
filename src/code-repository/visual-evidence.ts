import { z } from 'zod';
import { visualEvidenceRef, type GitHubScope } from '../contracts/index.js';
import type { GitHubAccess } from '../platform/github/index.js';

// Visual evidence (ADR 0021): the hidden evidence ref of ONE Work at ONE published head (`refs/factory/evidence/<work>/<head>`), read by
// Control after a publication to say what the Builder's evidence command left there. Never a branch, never a decision.

export type VisualEvidenceSelection = { repo: GitHubScope; repositoryId: number; workId: string; head: string };
/** `unknown`: the listing was not readable; never read as "no evidence". */
export type VisualEvidenceObservation =
  { state: 'present'; ref: string; commit: string } | { state: 'absent'; ref: string } | { state: 'unknown'; code: string };

const listing = z.array(z.object({ ref: z.string(), object: z.object({ sha: z.string().regex(/^[0-9a-f]{40}$/), type: z.string() }) }));

export function visualEvidenceOperations(options: { github: GitHubAccess }) {
  return {
    async readVisualEvidence(selection: VisualEvidenceSelection): Promise<VisualEvidenceObservation> {
      const ref = visualEvidenceRef(selection.workId, selection.head);
      if (ref === null) return { state: 'unknown', code: 'VISUAL_EVIDENCE_SELECTION_INVALID' };
      const read = await options.github.read(selection.repo, 'publication-read', async session => {
        if (session.repositoryId !== selection.repositoryId) return null;
        // matching-refs is a prefix match: only the exact ref is the evidence of this head.
        return listing.safeParse(await session.list(`/repos/${selection.repo.repository}/git/matching-refs/${ref.slice('refs/'.length)}`, { maxPages: 1 }));
      });
      if (!read.ok) return { state: 'unknown', code: read.code };
      if (read.value === null) return { state: 'unknown', code: 'REPOSITORY_IDENTITY_MISMATCH' };
      if (!read.value.success) return { state: 'unknown', code: 'VISUAL_EVIDENCE_PAYLOAD_INVALID' };
      const found = read.value.data.find(item => item.ref === ref && item.object.type === 'commit');
      return found ? { state: 'present', ref, commit: found.object.sha } : { state: 'absent', ref };
    },
  };
}
