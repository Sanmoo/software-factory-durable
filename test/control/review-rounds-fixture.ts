// Review rounds and opinions of an Execution, as canonical views, for the rules of review rounds and Control's verification.
import { verifyExecution } from '../../src/control/rules/review.js';
import type { GateEvidence, HandoffDeclarations, ProposalHandoff, ProposalIdentity, ReviewOpinion } from '../../src/contracts/index.js';
import type { ReviewRoundView } from '../../src/control/types.js';

export const summary = (
  round: number,
  content: Partial<NonNullable<ProposalHandoff['content']>> = {},
  extra: Partial<ProposalHandoff> = {},
): ProposalHandoff => ({
  version: 1,
  round,
  index: `/artifacts/review/r${round}/index.json`,
  indexSha256: String(round).repeat(64).slice(0, 64),
  head: 'b'.repeat(40),
  branch: 'factory/3-x',
  base: 'a'.repeat(40),
  mergeBase: 'a'.repeat(40),
  counts: { entries: 1, committed: 0, staged: 0, unstaged: 1, untracked: 0, removed: 0 },
  patches: {
    committed: { path: `/artifacts/review/r${round}/committed.patch`, bytes: 0, sha256: 'c'.repeat(64) },
    staged: { path: `/artifacts/review/r${round}/staged.patch`, bytes: 0, sha256: 'c'.repeat(64) },
    unstaged: { path: `/artifacts/review/r${round}/unstaged.patch`, bytes: 3, sha256: 'c'.repeat(64) },
  },
  spec: { version: 'v1', sources: '/artifacts/spec/v1/sources.json', sha256: '1'.repeat(64) },
  instructions: { version: 'v1', sources: '/artifacts/instructions/v1/sources.json', sha256: '2'.repeat(64) },
  changed: ['/workspace/checkout/docs/a.md'],
  changedTruncated: false,
  content: { sha256: '7'.repeat(64), clean: false, headMatches: false, ...content },
  ...extra,
});
export const identity = (consistent = true): ProposalIdentity => ({
  status: 'observed',
  sha256: 'i'.repeat(64),
  indexSha256: 'x',
  entries: 1,
  consistent,
  observedAt: 'now',
});
export const opinion = (role: 'standards' | 'spec', round: number, findings: string[] = []): ReviewOpinion => ({
  version: 1,
  role,
  round,
  attempt: 1,
  invocationId: `${role}-e-r${round}a1`,
  reference: { workId: 'w', id: '11111111-2222-4333-8444-555555555555' },
  session: { file: `/run/w-${role}${round}/profile/sessions/s.jsonl` },
  model: { providerId: 'openai', modelId: 'gpt-6-luna' },
  profile: { id: 'p', modelBudget: 'reviewer-v1' },
  input: { handoffIndexSha256: String(round).repeat(64).slice(0, 64), required: [], missing: [] },
  conclusion: findings.length ? 'findings' : 'clean',
  code: null,
  coverage: { scope: 'broad', justification: 'j', examined: [] },
  findings: findings.map(id => ({
    id,
    basis: role === 'spec' ? ('requirement' as const) : ('heuristic' as const),
    reference: 'r',
    location: { path: '/workspace/checkout/docs/a.md' },
    summary: 's',
  })),
  limitations: [],
  hostChecks: { reads: 1, failedReads: [], requiredNotFullyRead: [], downgraded: [] },
  finalMessageSha256: null,
  recordedAt: 'now',
});
export const reviewer = (role: 'standards' | 'spec', round: number, value: ReviewOpinion | null) => ({
  invocationId: `${role}-e-r${round}a1`,
  phaseId: `review-r${round}`,
  promptSha256: 'p',
  state: value ? ('ended' as const) : ('failed' as const),
  requestedAt: 'now',
  receiptId: null,
  endedAt: 'now',
  opinion: value,
  failure: value ? null : { code: 'REVIEWER_UNAVAILABLE' },
  cessation: 'completion-observed' as const,
  input: { required: [], missing: [] },
});
export const gate = (id: string, outcome: GateEvidence['outcome'], extra: Partial<GateEvidence> = {}): GateEvidence => ({
  id,
  source: 'ticket#validation',
  command: `run ${id}`,
  cwd: '/workspace/checkout',
  requiredCheck: null,
  declared: outcome === 'not-run' || outcome === 'waived' ? outcome : 'run',
  outcome,
  code: null,
  exitCode: outcome === 'passed' ? 0 : null,
  output: null,
  sequence: 1,
  current: true,
  reason: null,
  authorization: null,
  ...extra,
});
export type RoundInput = {
  kind?: 'review' | 'exemption';
  closing?: boolean;
  content?: string;
  head?: string;
  findings?: Partial<Record<'standards' | 'spec', string[]>>;
  conclusion?: ReviewRoundView['conclusion'];
  declarations?: Partial<HandoffDeclarations>;
  exemption?: ReviewRoundView['exemption'];
  clean?: boolean;
};
export function round(number: number, input: RoundInput = {}): ReviewRoundView {
  const kind = input.kind ?? 'review';
  const s = summary(
    number,
    { sha256: (input.content ?? '7').repeat(64), clean: input.clean ?? false, headMatches: input.clean ?? false },
    { head: (input.head ?? 'b').repeat(40) },
  );
  const findings = input.findings ?? {};
  const conclusion = input.conclusion ?? (findings.standards?.length || findings.spec?.length ? 'findings' : 'clean');
  return {
    round: number,
    attempt: 1,
    state: 'delivered',
    kind,
    closing: input.closing ?? false,
    exemption: input.exemption ?? null,
    declarations: input.declarations ? { treatments: [], gates: [], ...input.declarations } : null,
    handoff: { at: 'now', invocationId: 'b', status: 'captured', code: null, detail: null, summary: s },
    versions: { spec: s.spec, instructions: s.instructions, base: s.base, head: s.head, profile: { skillPack: null, builder: {}, reviewer: {} } },
    identity: { before: identity(), after: identity() },
    reviewers:
      kind === 'review'
        ? {
            standards: reviewer('standards', number, opinion('standards', number, findings.standards)),
            spec: reviewer('spec', number, opinion('spec', number, findings.spec)),
          }
        : {
            standards: { ...reviewer('standards', number, null), state: 'not-required', failure: null },
            spec: { ...reviewer('spec', number, null), state: 'not-required', failure: null },
          },
    applicability: 'current',
    conclusion,
    reasons: [],
    concludedAt: 'now',
    delivery: null,
  };
}
export const exempt = (number: number, kind: NonNullable<ReviewRoundView['exemption']>['kind'], reviewedRound: number, input: RoundInput = {}) =>
  round(number, {
    ...input,
    kind: 'exemption',
    exemption: { kind, reviewedRound, head: (input.head ?? 'b').repeat(40), reviewedHead: 'b'.repeat(40), contentSha256: (input.content ?? '7').repeat(64) },
  });
export const questions: Record<string, { workId: string; state: 'open' | 'answered' }> = {
  '22222222-2222-4333-8444-555555555555': { workId: 'w', state: 'answered' },
  '33333333-2222-4333-8444-555555555555': { workId: 'other', state: 'answered' },
};
export const sources = new Set(['/artifacts/spec/v1/ticket.json']);
export const verify = (rounds: ReviewRoundView[]) =>
  verifyExecution({ at: 'now', workId: 'w', rounds, question: id => questions[id] ?? null, source: reference => sources.has(reference.split('#')[0]!) });
