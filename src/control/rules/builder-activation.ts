import type { PushPolicy } from '../../contracts/index.js';

// The policies of each activation of the Builder in an Execution, decided in one table: what the conductor gives every activation it
// launches. Pure: the caller supplies the kind, whether the Execution is a Publication one, and the facts of the working phase.

/**
 * The prompt of an activation, written for the push it receives: the function that activates the Builder chooses that push by the table
 * and the Execution and calls the prompt with it, so a prompt never names a push its Builder Host refuses.
 */
export type BuilderPrompt = (push: PushPolicy) => string;
/** A prompt that names no push: the same text whatever push its activation receives. */
export const fixedPrompt =
  (text: string): BuilderPrompt =>
  () =>
    text;

/** Every activation of the Builder an Execution launches. */
export type BuilderActivationKind =
  /** The activation that does the work: initial, continuation, recovery or reconciliation, and the publication of a Publication Execution. */
  | 'working'
  /** The working activation continued in the new boot of a planned swap. */
  | 'swapSuccessor'
  /** The notice in the old boot of a planned swap: preserve the work, then end the turn. */
  | 'swapNotice'
  /** The publish-only activation that publishes the content verified in this same boot. */
  | 'bootPublication'
  /** A refusal of the Preservation gate returned to the Builder. */
  | 'preservationCorrection'
  /** A refusal of the Description gate returned to the Builder that published. */
  | 'descriptionCorrection';
/** The push an activation may make: work in progress to the Work branch, the leased push of the Publication, or a correction's push. */
export type PushFamily = 'wip' | 'publication' | 'correction';
/** What the table gives one activation. The concrete data (sources, budget, push target, rounds) comes from the Execution. */
export type BuilderActivationPolicies = {
  /** `edit`: the Builder's tools; `publish-only`: the same tools without the edit tool. */
  base: 'edit' | 'publish-only';
  /** The repository's active MCP Profiles, when it has any. */
  mcp: boolean;
  /** The whole Ticket, served by `read_ticket`. */
  ticket: boolean;
  /** The repository's Builder Budget, when it adjusts it. */
  budget: boolean;
  push: PushFamily;
  /** The handoff to the Reviewers, when the Execution has reviews. */
  handoff: boolean;
  /** The Question channel. */
  question: boolean;
  phaseId: string;
};
/** The facts of the working activation its phase is read from. */
export type WorkingPhase = {
  reconciliation: boolean;
  /** The resume reason of the plan, null without one. */
  resumeReason: string | null;
  /** A resumed or interrupted Execution: the plan resumes, or the Execution records an interruption. */
  recovery: boolean;
  /** The activation continues a preserved session. */
  continuation: boolean;
};
export type BuilderActivation =
  { kind: Exclude<BuilderActivationKind, 'working'>; publication: boolean } | { kind: 'working'; publication: boolean; phase: WorkingPhase };

/** The phase of the working activation: a reconciliation stays one unless it resumes after an answered Question. */
const workingPhaseId = (publication: boolean, phase: WorkingPhase) => {
  if (publication) return 'builder-publication';
  if (phase.reconciliation && phase.resumeReason !== 'QUESTION_ANSWERED') return 'builder-reconciliation';
  if (phase.continuation) return 'builder-continuation';
  return phase.recovery ? 'builder-recovery' : 'builder-initial';
};

/**
 * The work of an Execution, and its publication in a Publication Execution. A Publication Execution publishes exactly the verified head:
 * publish-only, with the Publication push. It gets neither MCP Profiles nor the Ticket (the Host refuses both next to a push that is not
 * work in progress), and no handoff, since its Builder can never open a review round.
 */
const working = (publication: boolean, phaseId: string): BuilderActivationPolicies => ({
  base: publication ? 'publish-only' : 'edit',
  mcp: !publication,
  ticket: !publication,
  budget: true,
  push: publication ? 'publication' : 'wip',
  handoff: !publication,
  question: true,
  phaseId,
});
/** The table: one row per kind of activation, for an Execution that is or is not a Publication one. */
const table: Record<Exclude<BuilderActivationKind, 'working'>, (publication: boolean) => BuilderActivationPolicies> = {
  // The same policies as the working activation it continues; only its phase differs, and it always continues a session.
  swapSuccessor: publication => working(publication, 'builder-continuation'),
  // A Publication Execution never edits nor pushes work in progress: its notice is publish-only, with the same leased push as the
  // activation that publishes. The swap itself stays allowed there, since refusing it would end the Sandbox and lose the Work.
  swapNotice: publication => ({
    base: publication ? 'publish-only' : 'edit',
    // MCP Profiles serve the Builder that does the work, never an activation that only preserves it.
    mcp: false,
    // A Publication Execution serves the Ticket to none of its activations: it only publishes content already reviewed against it.
    ticket: !publication,
    budget: true,
    push: publication ? 'publication' : 'wip',
    // A notice only preserves the work and ends the turn: it neither hands off nor asks.
    handoff: false,
    question: false,
    phaseId: 'builder-swap-notice',
  }),
  // Publishes exactly the verified head: no edit tool, no MCP Profiles and no Ticket (the Host refuses both next to the Publication push);
  // it neither hands off nor asks, since a publication only publishes.
  bootPublication: () => ({
    base: 'publish-only',
    mcp: false,
    ticket: false,
    budget: true,
    push: 'publication',
    handoff: false,
    question: false,
    phaseId: 'builder-publication',
  }),
  // A Publication Execution never edits: there this correction is publish-only, with the Publication push.
  preservationCorrection: publication => ({
    base: publication ? 'publish-only' : 'edit',
    // MCP Profiles serve the Builder that does the work, never an activation that only publishes what it holds.
    mcp: false,
    // A Publication Execution serves the Ticket to none of its activations: it only publishes content already reviewed against it.
    ticket: !publication,
    budget: true,
    push: publication ? 'publication' : 'correction',
    // A correction only publishes the work the gate refused and ends the turn: it neither hands off nor asks.
    handoff: false,
    question: false,
    phaseId: 'builder-preservation',
  }),
  // The same tools and push as the activation that published, so it can only rewrite the description of the published head.
  descriptionCorrection: () => ({
    base: 'publish-only',
    // MCP Profiles and the Ticket serve the Builder that does the work; the Host refuses both next to the Publication push.
    mcp: false,
    ticket: false,
    budget: true,
    push: 'publication',
    // A correction of the description only rewrites it and ends the turn: it neither hands off nor asks.
    handoff: false,
    question: false,
    phaseId: 'builder-publication',
  }),
};

/** The policies of one activation of the Builder. */
export const builderActivationPolicies = (activation: BuilderActivation): BuilderActivationPolicies =>
  activation.kind === 'working'
    ? working(activation.publication, workingPhaseId(activation.publication, activation.phase))
    : table[activation.kind](activation.publication);

/**
 * The push of work in progress: HEAD to the Work branch at any time, without force. The Builder commits first, so `head` is not used by
 * this push.
 */
export const wipPush = (input: { branch: string; head: string; remote: string }) => ({
  branch: input.branch,
  head: input.head,
  expected: null,
  remote: input.remote,
  wip: true as const,
});
/** The publication whose push an activation makes: the verified head, the Work branch and the remote tip its push leases. */
export type PublicationTarget = { branch: string; head: string; expectedRemote: { state: 'present'; sha: string } | { state: 'absent' } };
/** The one push of a Publication: the verified head, leased on the remote tip Control expects, and the Visual evidence ref when it is on. */
export const publicationPush = (publication: PublicationTarget, input: { remote: string; visualEvidenceWork: string | null }) => ({
  branch: publication.branch,
  head: publication.head,
  remote: input.remote,
  expected: publication.expectedRemote.state === 'present' ? publication.expectedRemote.sha : null,
  ...(input.visualEvidenceWork === null ? {} : { visualEvidenceWork: input.visualEvidenceWork }),
});
