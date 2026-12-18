import assert from 'node:assert/strict';
import { test } from 'node:test';
import { dispatchBlockers } from '../../src/control/rules/dependencies.js';
import { impedimentOwner } from '../../src/control/rules/impediment-owner.js';
import { noticesDue, type NoticeFacts } from '../../src/control/rules/notices.js';
import { descriptionCheck, publicationMarker, workflowPatchFacts } from '../../src/control/rules/publication.js';
import {
  nextWorkflowPatch,
  pendingWorkflowPatch,
  withWorkflowPatchImpediment,
  workflowPatchImpediment,
  workflowPatchSection,
} from '../../src/control/rules/workflow-patch.js';
import type { WorkflowPatchView } from '../../src/control/types.js';

// Pure rules of the Workflow patch: what Control keeps of it across verified bases, the Block that keeps the pull request a draft, the
// Notice on the pull request, the section of the description and the publication request.
const at = '2026-12-18T10:00:00.000Z';
const later = '2026-12-18T11:00:00.000Z';
const head = 'd'.repeat(40);
const human = '1'.repeat(40);
const tree = 'a'.repeat(40);
const patchText = [
  'diff --git a/.github/workflows/ci.yml b/.github/workflows/ci.yml',
  '--- a/.github/workflows/ci.yml',
  '+++ b/.github/workflows/ci.yml',
  '@@ -1,2 +1,3 @@',
  ' on: pull_request',
  '+  # also on the merge queue',
  '',
].join('\n');
const read = { bytes: Buffer.byteLength(patchText), sha256: 'b'.repeat(64), text: patchText };
const summary = (fields: { head?: string; workflowPatch?: typeof read; workflowsTree?: string | null } = {}) => ({ head, ...fields });

test('a verified basis whose capture read a Workflow patch records it, with the tree of the workflow directory at its head, not applied', () => {
  const recorded = nextWorkflowPatch(null, { executionId: 'e1', summary: summary({ workflowPatch: read, workflowsTree: tree }) }, at);
  assert.deepEqual(recorded, { ...read, tree, executionId: 'e1', head, recordedAt: at, applied: null });
  assert.equal(nextWorkflowPatch(null, { executionId: 'e1', summary: summary({ workflowsTree: null }) }, at), null, 'no patch, nothing recorded');
});

test('the patch is applied once a later basis shows another tree of the workflow directory, whoever changed it; the same tree keeps it pending', () => {
  const recorded = nextWorkflowPatch(null, { executionId: 'e1', summary: summary({ workflowPatch: read, workflowsTree: null }) }, at)!;
  // The same file read again by a later capture, with no workflow change on the branch: still pending.
  assert.deepEqual(nextWorkflowPatch(recorded, { executionId: 'e2', summary: summary({ workflowPatch: read, workflowsTree: null }) }, later), recorded);
  // A capture that does not report the tree (an earlier Factory version) decides nothing; a basis without a capture neither.
  assert.deepEqual(nextWorkflowPatch(recorded, { executionId: 'e2', summary: summary() }, later), recorded);
  assert.deepEqual(nextWorkflowPatch(recorded, { executionId: 'e2', summary: null }, later), recorded);
  // The developer's change of the workflow directory, incorporated: the tree moved.
  const applied = nextWorkflowPatch(recorded, { executionId: 'e3', summary: summary({ head: human, workflowPatch: read, workflowsTree: tree }) }, later);
  assert.deepEqual(applied, { ...recorded, applied: { executionId: 'e3', head: human, at: later } });
  assert.equal(pendingWorkflowPatch(applied), null);
  assert.deepEqual(pendingWorkflowPatch(recorded), recorded);
  // Applied stays applied; another patch is recorded anew, pending again.
  assert.deepEqual(nextWorkflowPatch(applied, { executionId: 'e4', summary: summary({ workflowsTree: null }) }, later), applied);
  const other = { ...read, sha256: 'c'.repeat(64) };
  assert.equal(nextWorkflowPatch(applied, { executionId: 'e4', summary: summary({ workflowPatch: other, workflowsTree: tree }) }, later)?.applied, null);
});

test('the Block WORKFLOWS_PATCH_NOT_APPLIED belongs to the developer, lasts while the patch is pending and stops no Execution from starting', () => {
  const recorded = nextWorkflowPatch(null, { executionId: 'e1', summary: summary({ workflowPatch: read, workflowsTree: null }) }, at)!;
  const blocked = withWorkflowPatchImpediment([], recorded, at);
  assert.deepEqual(
    blocked.map(item => [item.code, item.owner, item.since]),
    [[workflowPatchImpediment, 'developer', at]],
  );
  assert.equal(impedimentOwner(workflowPatchImpediment), 'developer');
  assert.deepEqual(withWorkflowPatchImpediment(blocked, recorded, later), blocked, 'kept as it was, never duplicated');
  assert.deepEqual(withWorkflowPatchImpediment(blocked, { ...recorded, applied: { executionId: 'e2', head, at: later } }, later), []);
  assert.deepEqual(withWorkflowPatchImpediment(blocked, null, later), []);
  // The incorporation of the developer's change, or the Repair that applies the patch, still starts.
  assert.deepEqual(dispatchBlockers({ impediments: blocked, evaluation: { attemptId: 'a', conclusion: 'satisfied' }, currentAttempt: 'a' }), []);
});

const noticeWork = (patch: Pick<WorkflowPatchView, 'sha256' | 'applied'> | null, told: string[] = []): NoticeFacts => ({
  result: 'open',
  repository: { repository: 'acme/project', repositoryId: 1, base: 'main' },
  impediments: withWorkflowPatchImpediment([], patch ? { ...patch, bytes: 1, text: '', tree: null, executionId: 'e1', head, recordedAt: at } : null, at),
  authorization: {
    source: 'github-rest',
    basis: { repositoryConfigured: true, issueState: 'open', label: { id: 5, name: 'ready-for-agent' } },
    publication: { observedAt: at, completeness: 'complete', associatedPullRequests: 0, limitations: [] },
    state: 'authorized',
    observedAt: at,
    tracking: 'labels',
  },
  publication: { state: 'published', branch: 'factory/3-abcdef12', workflowPatch: patch },
  execution: null,
  told,
});

test('the Notice on the pull request tells the cause and the two ways out once per patch, and is no Question', () => {
  const patch = { sha256: read.sha256, applied: null };
  const [notice, ...rest] = noticesDue(noticeWork(patch));
  assert.deepEqual(rest, []);
  assert.deepEqual(
    [notice!.key, notice!.code, notice!.owner, notice!.onPullRequest],
    [`${workflowPatchImpediment}:${read.sha256}`, workflowPatchImpediment, 'developer', true],
  );
  assert.equal(
    notice!.body,
    [
      '**Software Factory notice**',
      '',
      'This repository does not let the Software Factory change workflows (`workflows: false`), so the change of this Work under ' +
        '`.github/workflows/` is not in the commits of this pull request: it is the Workflow patch in the section "Patch de workflow" of its ' +
        'description. The pull request stays a draft until the branch `factory/3-abcdef12` receives a change under `.github/workflows/`.',
      '',
      'Who resolves it: you, on GitHub.',
      '',
      'Either of these lets it go on:',
      '',
      '1. apply the patch with a push of yours to the branch `factory/3-abcdef12`; The Software Factory reads it again on each pass, incorporates ' +
        'the push and continues the Work;',
      '2. the operator grants the permission `workflows: write` to the Software Factory GitHub App and declares `workflows: true` for this ' +
        'repository in the repository of the Factory Definition; then ask for a Repair with the correction command in a comment on this pull ' +
        'request (`/factory repair apply the Workflow patch`), and the Repair applies the patch.',
      '',
      'You may also take this pull request out of draft yourself.',
    ].join('\n'),
  );
  assert.doesNotMatch(notice!.body, /answer|Question/);
  assert.deepEqual(noticesDue(noticeWork(patch, [notice!.key])), [], 'told once');
  assert.deepEqual(noticesDue(noticeWork({ sha256: read.sha256, applied: { executionId: 'e2', head, at } })), [], 'nothing once applied');
});

const ticketBody = (extra: string[]) =>
  [
    publicationMarker(workId, head),
    '',
    '## Summary',
    '',
    'Adds the page.',
    '',
    'Closes #3',
    '',
    '## Validation',
    '',
    'ok',
    '',
    '## Risk',
    '',
    'low',
    '',
    ...extra,
  ].join('\n');
const workId = 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d';
const check = (body: string, workflowPatch?: { text: string | null }) => descriptionCheck(body, { workId, ticketNumber: 3, reviewedHead: head, workflowPatch });

test('the description carries the pending Workflow patch in its own section, whole, and its block is no transcript', () => {
  const long = { ...read, text: Array.from({ length: 60 }, (_, line) => `+line ${line}`).join('\n') + '\n' };
  const section = workflowPatchSection(long);
  assert.ok(section.startsWith('## Patch de workflow\n'));
  assert.ok(section.includes('```diff\n+line 0\n'));
  assert.deepEqual(check(ticketBody(section.split('\n')), long), { conformant: true, reasons: [] });
  // GitHub may give the body back with CRLF line ends: the patch is the same.
  assert.equal(check(ticketBody(section.split('\n')).replaceAll('\n', '\r\n'), long).conformant, true);
  assert.deepEqual(check(ticketBody([]), long).reasons, ['WORKFLOW_PATCH_SECTION_MISSING']);
  assert.deepEqual(check(ticketBody(section.split('\n').slice(0, -10)), long).reasons.sort(), ['TRANSCRIPT_LIKE', 'WORKFLOW_PATCH_SECTION_MISSING']);
  // No pending patch: the long block is a transcript, as before.
  assert.deepEqual(check(ticketBody(section.split('\n'))).reasons, ['TRANSCRIPT_LIKE']);
  // A patch the capture could not carry: the section names it by size and hash.
  const named = workflowPatchSection({ ...read, text: null });
  assert.match(named, /The patch \(\d+ bytes, sha256 `b{64}`\) does not fit this description/);
  assert.equal(check(ticketBody(named.split('\n')), { text: null }).conformant, true);
});

test('a fence inside the patch never closes the block of its section', () => {
  const fenced = { ...read, text: '+run: |\n+  echo "```"\n' };
  assert.ok(workflowPatchSection(fenced).includes('````diff\n+run: |\n+  echo "```"\n````'));
});

test('the publication request gives the section of the Workflow patch whole, and nothing without a pending patch', () => {
  const facts = workflowPatchFacts(read);
  assert.match(facts[0]!, /^Workflow patch \(its own section "Patch de workflow" of the description, after Risk; sha256 b{64}\)/);
  assert.ok(facts[1]!.includes(workflowPatchSection(read)));
  assert.deepEqual(workflowPatchFacts(null), []);
});
