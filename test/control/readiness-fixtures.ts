// TEST ONLY, pure: a Work's verified basis Execution, its published own draft PR and a complete checks observation of that PR, typed as the
// Control flows record them. No I/O, so unit-level tests of the readiness rules load them; readiness-seed.ts writes them into a real store.
import type { ProposalHandoff } from '../../src/contracts/index.js';
import type { PullRequestObservation } from '../../src/code-repository/index.js';
import type { ExecutionView, PublicationView, VerificationView } from '../../src/control/types.js';
import type { ReadinessFacts } from '../../src/control/rules/readiness.js';

export const summary = (round: number, head: string, branch: string, committed: boolean, base = 'a'.repeat(40)): ProposalHandoff => ({
  version: 1,
  round,
  index: `/artifacts/review/r${round}/index.json`,
  indexSha256: `${round}${head}`.slice(0, 64).padEnd(64, '0'),
  head,
  branch,
  base,
  mergeBase: base,
  counts: { entries: 1, committed: 1, staged: 0, unstaged: 0, untracked: 0, removed: 0 },
  patches: {
    committed: { path: `/artifacts/review/r${round}/committed.patch`, bytes: 4, sha256: 'c'.repeat(64) },
    staged: { path: `/artifacts/review/r${round}/staged.patch`, bytes: 0, sha256: 'c'.repeat(64) },
    unstaged: { path: `/artifacts/review/r${round}/unstaged.patch`, bytes: 0, sha256: 'c'.repeat(64) },
  },
  spec: { version: 'v1', sources: '/artifacts/spec/v1/sources.json', sha256: '1'.repeat(64) },
  instructions: { version: 'v1', sources: '/artifacts/instructions/v1/sources.json', sha256: '2'.repeat(64) },
  changed: ['/workspace/checkout/docs/a.md'],
  changedTruncated: false,
  content: { sha256: head.slice(0, 1).repeat(64), clean: committed, headMatches: committed },
});

export const ownHead = 'd'.repeat(40);
export function publication(
  workId: string,
  overrides: { number?: number; headSha?: string; nodeId?: string; linkedHeads?: string[]; requiredChecks?: string[]; state?: PublicationView['state'] } = {},
): PublicationView & { pullRequest: NonNullable<PublicationView['pullRequest']> } {
  const number = overrides.number ?? 7;
  const headSha = overrides.headSha ?? ownHead;
  return {
    state: overrides.state ?? 'published',
    basisExecutionId: 'seeded-execution',
    marker: `<!-- software-factory:work:${workId} -->`,
    branch: 'factory/3-abcdef12',
    base: 'main',
    verified: {
      executionId: 'seeded-execution',
      head: headSha,
      contentSha256: 'f'.repeat(64),
      verifiedAt: null,
      reviewedRound: 1,
      gates: [],
      requiredChecks: overrides.requiredChecks ?? [],
    },
    expectedRemote: { state: 'absent' },
    requestedAt: null,
    description: null,
    discoveries: [],
    reasons: [],
    nextStep: null,
    updatedAt: new Date().toISOString(),
    linkedHeads: overrides.linkedHeads ?? [headSha],
    pullRequest: {
      pullRequestId: 9000 + number,
      nodeId: overrides.nodeId ?? `PR_node${number}`,
      number,
      url: `https://github.com/acme/project/pull/${number}`,
      state: 'open',
      merged: false,
      draft: true,
      headRef: 'factory/3-abcdef12',
      headSha,
      base: 'main',
      author: { id: 41898282, login: 'factory-app[bot]', type: 'Bot' },
      linkedAt: new Date().toISOString(),
      bodySha256: null,
    },
  };
}

export const head = 'd'.repeat(40);
export const branch = 'factory/3-abcdef12';
const at = '2026-11-15T10:00:00.000Z';
const complete = <T>(value: T) => ({ state: 'complete' as const, value });

/** A completed implementation Execution whose final verification is `verified` for the committed final capture at `head`. */
export function basisExecution(executionId = 'seeded-execution', verifiedHead = head): ExecutionView {
  const capture = summary(1, verifiedHead, branch, true);
  const verification: VerificationView = {
    at,
    status: 'verified',
    reasons: [],
    reviewedRound: 1,
    finalRound: 1,
    contentSha256: capture.content!.sha256,
    applicability: { kind: 'reviewed', head: verifiedHead, reviewedHead: verifiedHead },
    gates: [],
    treatments: [],
    requiredChecks: [],
  };
  return {
    executionId,
    invocationId: `${executionId}-inv`,
    mode: 'initial',
    state: 'ended',
    slot: { held: false, capacity: 1, reservedAt: at, releasedAt: at },
    admission: { attemptId: 'a', evaluationId: 'e', authorizationObservedAt: at, activationAttemptId: null, activationEvaluationId: null },
    dispatch: { intent: 'prepare-start-activate', phase: 'stopped', environment: null, boot: null, updatedAt: at },
    request: {
      ticket: 'acme/project#3',
      repository: 'acme/project',
      base: 'main',
      branch,
      baseCommit: 'a'.repeat(40),
      checkout: null,
      promptSha256: null,
      skillPack: null,
      policies: { skillPack: 'factory-skills-v6', modelBudget: 'builder-v1', copyOutput: true, editSourceMaxBytes: 8192 },
    },
    credential: null,
    credentialIssuance: null,
    credentialRenewals: [],
    credentialLifecycle: { state: 'withdrawn', withdrawnAt: at, reason: 'ended', renewal: 'stopped', renewalStop: null, workerNotice: null },
    start: { receiptId: 'r', confirmedAt: at },
    end: { at, outcome: 'completed', code: null, cessation: 'confirmed' },
    held: null,
    completion: { automatic: false, reason: 'seeded' },
    review: {
      rounds: [
        {
          round: 1,
          attempt: 1,
          state: 'delivered',
          handoff: { at, invocationId: 'i', status: 'captured', code: null, detail: null, summary: capture },
          versions: {
            spec: capture.spec,
            instructions: capture.instructions,
            base: null,
            head: verifiedHead,
            profile: {
              skillPack: null,
              builder: { skillPack: 'factory-skills-v6', modelBudget: 'builder-v1', copyOutput: true, editSourceMaxBytes: 8192 },
              reviewer: { modelBudget: 'reviewer-v1', imageSourceMaxBytes: 5242880 },
            },
          },
          identity: { before: null, after: null },
          reviewers: {} as never,
          applicability: 'current',
          conclusion: 'clean',
          reasons: [],
          concludedAt: at,
          delivery: null,
        },
      ],
      verification,
    },
  };
}

/** The publication record of that basis: own draft PR #7 linked at the verified head, conformant description. */
export function readyPublication(workId: string, overrides: { headSha?: string } = {}): PublicationView {
  const seeded = publication(workId, { headSha: overrides.headSha ?? head });
  const capture = summary(1, overrides.headSha ?? head, branch, true);
  return { ...seeded, verified: { ...seeded.verified!, contentSha256: capture.content!.sha256 }, description: { conformant: true, reasons: [] } };
}

/** A complete readiness observation of PR #7: no classic requirement, a ruleset `pull_request` rule (human review stage) and optional extras. */
export function observedPull(
  extra: {
    headSha?: string;
    draft?: boolean;
    mergeable?: boolean | null;
    mergeableState?: string;
    rebaseable?: boolean | null;
    mergeSettings?: { mergeCommit: boolean; squash: boolean; rebase: boolean };
    baseTip?: string;
    recheckHead?: string;
    rules?: unknown[];
    state?: 'open' | 'closed';
    merged?: boolean;
    nodeId?: string;
    /** Names of the labels on the PR (default: none). */
    labels?: string[];
  } = {},
): Extract<PullRequestObservation, { kind: 'observed' }> {
  const sha = extra.headSha ?? head;
  const rules = (extra.rules ?? [{ type: 'pull_request', ruleset: { id: 1, sourceType: 'Repository', source: 'acme/project' } }]) as never;
  const tip = extra.baseTip ?? 'b'.repeat(40);
  const mergeable = extra.mergeable === undefined ? true : extra.mergeable;
  // A conflicting pull request is not replayable either: the default mirrors what GitHub reports for a real conflict.
  const rebaseable = extra.rebaseable !== undefined ? extra.rebaseable : mergeable === null ? null : mergeable;
  const mergeSettings = complete(extra.mergeSettings ?? { mergeCommit: true, squash: true, rebase: true });
  return {
    kind: 'observed',
    source: 'github-rest',
    observedAt: new Date().toISOString(),
    completedAt: new Date().toISOString(),
    repository: 'acme/project',
    repositoryId: 3,
    pullRequest: {
      pullRequestId: 9007,
      nodeId: extra.nodeId ?? 'PR_node7',
      number: 7,
      url: 'https://github.com/acme/project/pull/7',
      state: extra.state ?? 'open',
      merged: extra.merged ?? false,
      draft: extra.draft ?? true,
      headRef: branch,
      headSha: sha,
      headRepositoryId: 3,
      baseRef: 'main',
      baseSha: 'a'.repeat(40),
      mergeCommitSha: null,
      mergeable,
      mergeableState: extra.mergeableState ?? 'blocked',
      rebaseable,
      author: { id: 41898282, login: 'factory-app[bot]', type: 'Bot' },
      labels: [...(extra.labels ?? [])],
    },
    baseTip: complete(tip),
    classic: complete({ kind: 'none', evidence: 'STATUS_CHECKS_NOT_ENFORCED', settings: null }),
    rules: complete(rules),
    mergeSettings,
    checkRuns: complete([]),
    statuses: complete([]),
    comparison: complete({ status: 'ahead', aheadBy: 1, behindBy: 0 }),
    recheck: complete({ headSha: extra.recheckHead ?? sha, baseRef: 'main', state: extra.state ?? 'open', merged: extra.merged ?? false }),
    final: {
      baseTip: complete(tip),
      classic: complete({ kind: 'none', evidence: 'STATUS_CHECKS_NOT_ENFORCED', settings: null }),
      rules: complete(rules),
      mergeSettings,
    },
    limitations: [],
  };
}

/** The instant the readiness record below was observed at. */
const readinessAt = '2026-11-15T12:00:00.000Z';
/** Complete readiness facts of a published, verified Work AND every other condition satisfied: a caller overrides only what it tests. */
export function readinessFacts(workId: string, overrides: Partial<ReadinessFacts> = {}): ReadinessFacts {
  return {
    result: 'open',
    current: true,
    publication: readyPublication(workId),
    execution: basisExecution(),
    previousExecutions: [],
    impediments: [],
    dependencies: {
      latest: {
        evaluationId: 'd',
        attemptId: 'p',
        source: 'github-rest',
        observedAt: readinessAt,
        evaluatedAt: readinessAt,
        access: [],
        completeness: 'complete',
        conclusion: 'satisfied',
        blockers: [],
        reasons: [],
        limitations: [],
      },
      lastComplete: null,
    },
    queue: { pending: false },
    correction: null,
    pendingRecovery: null,
    heldExecution: null,
    ...overrides,
  };
}
