import type { SessionRef } from '../../src/control/types.js';
import type { CandidateFacts, DiscoveryDecision } from '../../src/control/rules/publication.js';
import {
  descriptionGate,
  type DescriptionCheck,
  type DescriptionCorrected,
  type DescriptionCorrection,
  type DescriptionGateEffects,
} from '../../src/control/rules/description-gate.js';

// The Description gate over doubles of every effect, with no I/O: what each read of the own pull request's description says, and a log of
// every call the gate made to its world.

export const head = 'd'.repeat(40),
  branch = 'factory/3-x',
  base = 'main';
export const pullRequest = { number: 4, url: 'https://github.com/acme/project/pull/4' };
export const session = (n: number): SessionRef => ({
  ref: `r/boot1/w-abc/profile/sessions/s${n}.jsonl`,
  sessionId: `5e55a0b0-0000-4000-8000-${String(n).padStart(12, '0')}`,
  sha256: String(n).repeat(64).slice(0, 64),
  bytes: 100 + n,
  format: 'pi-session-jsonl-v3',
  profile: { sdkProfile: 'pi-1.8.0', providerId: 'openai', modelId: 'gpt-6-luna', skillPack: null, tools: [] },
});
export const candidate = (patch: Partial<CandidateFacts> = {}): CandidateFacts => ({
  pullRequestId: 9004,
  nodeId: 'PR_node4',
  number: pullRequest.number,
  url: pullRequest.url,
  state: 'open',
  merged: false,
  draft: true,
  headRef: branch,
  headSha: head,
  baseRef: base,
  headRepositoryId: 3,
  author: { id: 41898282, login: 'factory-app[bot]', type: 'Bot' },
  body: null,
  association: ['closing-reference'],
  ...patch,
});
/** The decisions the discovery can hand the gate, each with a pull request of its own where the outcome carries one. */
export const decisions = {
  linked: (pull = candidate()): DiscoveryDecision => ({ outcome: 'linked', pullRequest: pull, reasons: [], candidates: [] }),
  refused: (reasons: string[], pull: CandidateFacts | null = candidate()): DiscoveryDecision => ({
    outcome: 'blocked',
    reasons: [`DESCRIPTION_NONCONFORMANT:${reasons.join('+')}`],
    pullRequest: pull,
    candidates: [],
  }),
  blockedByAnotherReason: (reason = 'REMOTE_BRANCH_CHANGED', pull: CandidateFacts | null = candidate()): DiscoveryDecision => ({
    outcome: 'blocked',
    reasons: [reason],
    pullRequest: pull,
    candidates: [],
  }),
  blockedWithoutPullRequest: (): DiscoveryDecision => ({
    outcome: 'blocked',
    reasons: ['UNEXPECTED_REF_CHANGE:refs/heads/x'],
    pullRequest: null,
    candidates: [],
  }),
  incomplete: (): DiscoveryDecision => ({ outcome: 'incomplete', reasons: ['REFS_UNKNOWN:READ_FAILED'], candidates: [] }),
  absent: (): DiscoveryDecision => ({ outcome: 'absent', expectedRemote: { state: 'absent' }, update: null, refs: {}, reasons: [], candidates: [] }),
  held: (): DiscoveryDecision => ({ outcome: 'held', reasons: ['UNKNOWN_PULL_REQUEST:5'], candidates: [] }),
  diverged: (): DiscoveryDecision => ({
    outcome: 'diverged',
    reasons: ['HUMAN_CHANGE_NOT_ATTRIBUTABLE:e'.repeat(40)],
    pullRequest: candidate(),
    expected: { state: 'present', sha: head },
    current: 'e'.repeat(40),
    trigger: 'update',
    comparison: { state: 'unknown', code: 'COMPARISON_NOT_READ' },
    uncertainties: [],
    candidates: [],
  }),
  baseChanged: (): DiscoveryDecision => ({
    outcome: 'base-changed',
    reasons: ['BASE_TARGET_CHANGED:main->next'],
    pullRequest: candidate({ baseRef: 'next' }),
    from: 'main',
    to: 'next',
    candidates: [],
  }),
};

/** The world of the gate: what each read says, how corrections end, and the grant in force. */
export type GateWorld = {
  /** What the reads say, one per read; the last one stays. */
  reads: DescriptionCheck[];
  grant?: string | null;
  /** How a correction ends; the session it continues when absent. */
  correct?: (request: DescriptionCorrection<string>) => Partial<DescriptionCorrected>;
  /** The record of a correction's invocation (before its launch) answers `stale`. */
  staleInvocation?: boolean;
  /** The record of a refusal answers `stale` (the Work moved on from the publication the gate checks). */
  staleRefusal?: boolean;
};

/** The gate of one publication over `world`, and the log of its calls. */
export function gateOver(world: GateWorld) {
  const log = {
    checks: 0,
    refusals: [] as Parameters<DescriptionGateEffects<string>['recordRefusal']>[0][],
    corrections: [] as Parameters<DescriptionGateEffects<string>['recordCorrection']>[0][],
    launched: [] as DescriptionCorrection<string>[],
    blocked: [] as string[][],
    prompts: [] as { attempt: number; reasons: readonly string[]; pullRequest: { number: number; url: string } }[],
    waits: 0,
    stops: 0,
    activities: [] as string[],
  };
  let ids = 0;
  const effects: DescriptionGateEffects<string> = {
    check: async () => world.reads[Math.min(log.checks++, world.reads.length - 1)]!,
    recordRefusal: async refusal => {
      log.refusals.push(refusal);
      return world.staleRefusal ? 'stale' : 'recorded';
    },
    recordCorrection: async correction => {
      log.corrections.push(correction);
      return world.staleInvocation && !correction.status ? 'stale' : 'recorded';
    },
    recordBlocked: async reasons => {
      log.blocked.push([...reasons]);
      return 'recorded';
    },
    grant: () => (world.grant === undefined ? 'grant' : world.grant),
    correct: async request => {
      log.launched.push(request);
      return { status: 'completed', code: null, session: request.session, ...world.correct?.(request) };
    },
    wait: promise => {
      log.waits += 1;
      return promise;
    },
    checkStop: () => {
      log.stops += 1;
    },
    id: () => `invocation-${++ids}`,
    activity: async event => {
      log.activities.push(event);
    },
  };
  return { log, gate: descriptionGate<string>(effects) };
}
