/**
 * The Workflow patch (Patch de workflow): a change to the repository's workflow files the Factory cannot publish on the Work branch,
 * because the repository does not let it change workflows (`workflows: false`). The Builder never commits it: it writes it as a unified
 * diff at {@link workflowPatchPath}, with the delivery of its Proposal. The Factory's own capture of the Proposal reads that file (never a
 * diff of the commits, which do not hold it) and the Factory publishes it in the Work's pull request, in a section of its own.
 */

/** Where the Builder writes the Workflow patch: a file of the artifact area, never of the checkout. */
export const workflowPatchPath = '/artifacts/workflow.patch';

/** The workflow directory of a repository on GitHub: a change under it is a workflow change. */
export const workflowsDirectory = '.github/workflows/';

/**
 * `textJsonBytes`: the largest JSON string of the patch text the capture carries (its summary has a bound of its own); a longer patch, or
 * one that is not UTF-8 text, is recorded by its size and hash alone, and the pull request says that it does not hold it.
 */
export const workflowPatchLimits = Object.freeze({ textJsonBytes: 32000 });

/** The heading of the pull request section that holds the Workflow patch. */
export const workflowPatchHeading = '## Patch de workflow';

/** The Workflow patch as the capture recorded it: its size and hash, and its text when it fits (null otherwise). */
export type WorkflowPatch = { bytes: number; sha256: string; text: string | null };
