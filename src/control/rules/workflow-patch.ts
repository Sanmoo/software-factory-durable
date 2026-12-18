import { workflowPatchHeading, workflowPatchPath, workflowsDirectory, type ProposalHandoff } from '../../contracts/index.js';
import type { Impediment, WorkflowPatchView } from '../types.js';
import { impediment } from './impediment-owner.js';
import { workflowPatchImpediment } from './dependencies.js';

// Pure rules of the Workflow patch (Patch de workflow): the change to the repository's workflow files the Factory cannot publish on the
// Work branch (`workflows: false`). The Builder writes it in the artifact area and the Factory's capture of the Proposal reads it; Control
// keeps it with the publication, publishes it in the pull request, and keeps the Work blocked, its pull request a draft, until the branch
// receives a change under `.github/workflows/` after it. No I/O, clock or storage.

export { workflowPatchImpediment };

/**
 * The Workflow patch of the publication after a new verified basis, from the final capture of that basis (`summary`). A patch the capture
 * reads for the first time (or another patch) is recorded with the tree of the workflow directory at its head, not applied; the same patch
 * read again (the file stays in the artifact area) keeps its record. A recorded patch is applied once a basis shows another tree of that
 * directory: the branch received a workflow change after the patch, whoever made it. A capture that does not report the tree decides nothing.
 */
export function nextWorkflowPatch(
  previous: WorkflowPatchView | null | undefined,
  basis: { executionId: string; summary: Pick<ProposalHandoff, 'head' | 'workflowPatch' | 'workflowsTree'> | null },
  at: string,
): WorkflowPatchView | null {
  const summary = basis.summary;
  if (!summary) return previous ?? null;
  const read = summary.workflowPatch;
  if (read && read.sha256 !== previous?.sha256) return recordedPatch(read, summary, basis.executionId, at);
  return previous && receivedAfter(previous, summary.workflowsTree)
    ? { ...previous, applied: { executionId: basis.executionId, head: summary.head, at } }
    : (previous ?? null);
}
/** A patch the capture read for the first time, pending, with the tree of the workflow directory at the head of its basis. */
const recordedPatch = (
  read: NonNullable<ProposalHandoff['workflowPatch']>,
  summary: Pick<ProposalHandoff, 'head' | 'workflowsTree'>,
  executionId: string,
  at: string,
): WorkflowPatchView => ({ ...read, tree: summary.workflowsTree ?? null, executionId, head: summary.head, recordedAt: at, applied: null });
/** Whether a pending patch's branch received a workflow change after it: a reported tree other than the one of its basis. */
const receivedAfter = (patch: WorkflowPatchView, tree: string | null | undefined) => !patch.applied && tree !== undefined && tree !== patch.tree;

/** Whether the publication carries a Workflow patch the branch has not received yet. */
export const workflowPatchPending = (patch: WorkflowPatchView | null | undefined): patch is WorkflowPatchView => Boolean(patch && !patch.applied);

/** The Workflow patch the publication still has to carry in its description (the pending one), or null. */
export const pendingWorkflowPatch = (patch: WorkflowPatchView | null | undefined): WorkflowPatchView | null => (workflowPatchPending(patch) ? patch : null);
/** The pending Workflow patch of a Work's publication, or null (no Work, no publication, or none pending). */
export const pendingWorkflowPatchOf = (work: { publication?: { workflowPatch?: WorkflowPatchView | null | undefined } | null } | null | undefined) =>
  pendingWorkflowPatch(work?.publication?.workflowPatch);

/** The Impediments of the Work with the Block of its Workflow patch in line with the publication: present only while the patch is pending. */
export function withWorkflowPatchImpediment(impediments: readonly Impediment[], patch: WorkflowPatchView | null | undefined, at: string): Impediment[] {
  const others = impediments.filter(item => item.code !== workflowPatchImpediment);
  if (!workflowPatchPending(patch)) return others;
  const kept = impediments.find(item => item.code === workflowPatchImpediment);
  return [
    ...others,
    kept ??
      impediment({
        code: workflowPatchImpediment,
        scope: 'work',
        since: at,
        nextStep:
          'The Workflow patch of this Work is in its pull request, which stays a draft until the Work branch receives a change under ' +
          `${workflowsDirectory}: apply the patch with a push of yours to the branch, or have the operator allow workflows and ask for a Repair.`,
      }),
  ];
}

/** The fence around the patch: longer than any run of backticks inside it, so the patch never closes it. */
const fenceFor = (text: string) => '`'.repeat(Math.max(3, ...[...text.matchAll(/`+/g)].map(run => run[0].length + 1)));

/**
 * The section of the pull request description that holds the Workflow patch: its heading and the patch itself in a `diff` block, as the
 * capture read it. A patch the capture could not carry (too large, or not UTF-8 text) is named by its size and hash.
 */
export function workflowPatchSection(patch: Pick<WorkflowPatchView, 'text' | 'bytes' | 'sha256'>): string {
  const intro =
    'This repository does not let the Software Factory change workflows, so this change under `' +
    workflowsDirectory +
    '` is not in the commits of this pull request. Apply it with a push of yours to the branch (for example with `git apply`).';
  if (patch.text === null)
    return [
      workflowPatchHeading,
      '',
      intro,
      '',
      `The patch (${patch.bytes} bytes, sha256 \`${patch.sha256}\`) does not fit this description: the Builder wrote it at \`${workflowPatchPath}\` ` +
        'in the Work environment.',
    ].join('\n');
  const text = patch.text.endsWith('\n') ? patch.text : `${patch.text}\n`;
  const fence = fenceFor(text);
  return [workflowPatchHeading, '', intro, '', `${fence}diff`, `${text}${fence}`].join('\n');
}

/** Text as the description check compares it: line endings and trailing blanks of each line are not the patch's. */
const normalized = (text: string) =>
  text
    .split(/\r?\n/)
    .map(line => line.trimEnd())
    .join('\n')
    .trim();

/** Why a description does not carry the Workflow patch it must carry (`WORKFLOW_PATCH_SECTION_MISSING`), or nothing. */
export function workflowPatchReasons(body: string, patch: Pick<WorkflowPatchView, 'text'> | null | undefined): string[] {
  if (!patch) return [];
  const heading = new RegExp(`^${workflowPatchHeading}\\s*$`, 'm').test(body);
  const carried = patch.text === null || normalized(body).includes(normalized(patch.text));
  return heading && carried ? [] : ['WORKFLOW_PATCH_SECTION_MISSING'];
}

/** The body without the fenced block that holds exactly the Workflow patch: the patch is the section's content, never a transcript. */
export function withoutWorkflowPatchBlock(lines: readonly string[], patch: Pick<WorkflowPatchView, 'text'> | null | undefined): string[] {
  if (!patch?.text) return [...lines];
  const expected = normalized(patch.text);
  for (let start = 0; start < lines.length; start++) {
    const open = /^\s*(`{3,}|~{3,})/.exec(lines[start]!)?.[1];
    if (!open) continue;
    const end = lines.findIndex((line, at) => at > start && line.trim() === open);
    if (end < 0) break;
    if (normalized(lines.slice(start + 1, end).join('\n')) === expected) return [...lines.slice(0, start), ...lines.slice(end + 1)];
    start = end;
  }
  return [...lines];
}
