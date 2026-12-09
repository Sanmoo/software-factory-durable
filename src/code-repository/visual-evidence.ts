import { z } from 'zod';
import { visualEvidenceRef, type GitHubScope } from '../contracts/index.js';
import type { GitHubAccess } from '../platform/github/index.js';

// Visual evidence (ADR 0021): the hidden evidence ref of ONE Work at ONE published head (`refs/factory/evidence/<work>/<head>`), read by
// Control after a publication to say what the Builder's evidence command left there. Never a branch, never a decision.

export type VisualEvidenceSelection = { repo: GitHubScope; repositoryId: number; workId: string; head: string };
/** A file of the evidence commit's tree: `regular` only for a plain (non-executable) blob, the only entry the evidence program writes. */
export type VisualEvidenceFile = { name: string; size: number; regular: boolean };
/** `unknown`: the listing or the commit's tree was not readable; never read as "no evidence". */
export type VisualEvidenceObservation =
  { state: 'present'; ref: string; commit: string; files: VisualEvidenceFile[] } | { state: 'absent'; ref: string } | { state: 'unknown'; code: string };

const listing = z.array(z.object({ ref: z.string(), object: z.object({ sha: z.string().regex(/^[0-9a-f]{40}$/), type: z.string() }) }));
const tree = z.object({
  truncated: z.boolean(),
  tree: z.array(z.object({ path: z.string(), mode: z.string(), type: z.string(), size: z.number().int().nonnegative().optional() })),
});

export function visualEvidenceOperations(options: { github: GitHubAccess }) {
  return {
    async readVisualEvidence(selection: VisualEvidenceSelection): Promise<VisualEvidenceObservation> {
      const ref = visualEvidenceRef(selection.workId, selection.head);
      if (ref === null) return { state: 'unknown', code: 'VISUAL_EVIDENCE_SELECTION_INVALID' };
      const read = await options.github.read(selection.repo, 'publication-read', async session => {
        if (session.repositoryId !== selection.repositoryId) return 'REPOSITORY_IDENTITY_MISMATCH' as const;
        // matching-refs is a prefix match: only the exact ref is the evidence of this head.
        const refs = listing.safeParse(
          await session.list(`/repos/${selection.repo.repository}/git/matching-refs/${ref.slice('refs/'.length)}`, { maxPages: 1 }),
        );
        if (!refs.success) return 'VISUAL_EVIDENCE_PAYLOAD_INVALID' as const;
        const found = refs.data.find(item => item.ref === ref && item.object.type === 'commit');
        if (!found) return null;
        // The files of the commit as Control checks them (names, kinds of entry and sizes); a truncated tree is no complete answer.
        const files = tree.safeParse(await session.get(`/repos/${selection.repo.repository}/git/trees/${found.object.sha}`));
        if (!files.success || files.data.truncated) return 'VISUAL_EVIDENCE_PAYLOAD_INVALID' as const;
        return {
          commit: found.object.sha,
          files: files.data.tree.map(item => ({ name: item.path, size: item.size ?? 0, regular: item.type === 'blob' && item.mode === '100644' })),
        };
      });
      if (!read.ok) return { state: 'unknown', code: read.code };
      if (typeof read.value === 'string') return { state: 'unknown', code: read.value };
      return read.value ? { state: 'present', ref, ...read.value } : { state: 'absent', ref };
    },
  };
}
