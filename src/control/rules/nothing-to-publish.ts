import type { ProposalHandoff } from '../../contracts/index.js';
import type { ExecutionView } from '../types.js';

// Pure rules of an Execution whose result has no difference from its base: there is nothing to review, to verify or to publish, and the Work
// stops with its own code. No I/O, clock or randomness.

/** The Impediment of a Work whose Execution ended with a result that has no difference from its base. It is not a failure and asks no Question. */
export const nothingToPublishImpediment = 'NOTHING_TO_PUBLISH';

/** The reason the publication of such a Work records (it is `not-publishable` for it, and no verification exists). */
export const nothingToPublishReason = 'NOTHING_TO_PUBLISH';

/**
 * Whether a capture holds no difference from its base: no path is committed, staged, unstaged, untracked or removed. It is the content that
 * counts, never the identity of the commit: a head with commits whose content the base already holds (a rebase, a squash) is as empty as the base.
 */
export const emptyProposal = (summary: Pick<ProposalHandoff, 'counts'> | null | undefined): boolean => summary?.counts.entries === 0;

/** The final capture of an Execution, as its last review round recorded it (null: it has none, or the capture failed). */
const finalCapture = (execution: Pick<ExecutionView, 'review'>) => execution.review?.rounds.at(-1)?.handoff.summary ?? null;

/** Whether the Execution ended with a final capture that has no difference from its base. An Execution without a capture is never empty. */
export const nothingToPublish = (execution: Pick<ExecutionView, 'review'>): boolean => emptyProposal(finalCapture(execution));

/** Pure: the next step of the Work, which the Operator takes: authorize what it should do, or end it. */
export const nothingToPublishStep = (workId: string): string =>
  `Nothing will be published: the result of its Execution has no difference from its base (${nothingToPublishReason}), so there is no pull request to open. ` +
  `To change what it implements, authorize a scope change with \`factory update-scope ${workId} --reason <text>\`; otherwise end it with \`factory cancel ${workId}\`.`;
