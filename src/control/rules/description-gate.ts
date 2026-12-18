import type { SessionRef, WorkflowPatchView } from '../types.js';
import { fenced } from './continuation.js';
import { correctionEnd, type GateCorrected } from './preservation-gate.js';
import {
  descriptionNonconformantPrefix,
  descriptionNonconformantReason,
  publicationTicketWording,
  pullRequestBodyEdit,
  workflowPatchFacts,
  type DiscoveryDecision,
} from './publication.js';

// The Description gate of ONE publication: the check of the description of the Work's own pull request right after the Builder published
// it, in the boot that verified the content or in an Execution that exists only to publish it. A refusal goes back to the Builder that
// published, which corrects the body of the existing pull request; three refusals in a row block the publication as the ordinary discovery
// does, Impediment and Question included. The count belongs to the publication the caller gates. Everything that touches the world is an
// injected function; no I/O, clock or randomness of its own.

/** Refusals in a row, in the same publication, after which the Work is blocked instead of corrected again. */
export const descriptionGateRefusalLimit = 3;

/** The own pull request whose description is read and corrected. */
export type DescriptionPullRequest = { number: number; url: string };
/** What the description of the own pull request decided in ONE read. */
export type DescriptionCheck =
  | { outcome: 'conformant' }
  /** Outside the conformance rules: the reasons of the check (`LOCAL_PATH_AS_LINK`, ...), and the pull request to correct. */
  | { outcome: 'refused'; pullRequest: DescriptionPullRequest; reasons: string[] }
  /** The read decided something that is not the description (another block, an undecided read): the gate does not act. */
  | { outcome: 'undecided'; code: string };

/** The reasons of a block that is the description's alone; null for a block of any other reason. */
function descriptionRefusal(reasons: readonly string[]): string[] | null {
  const only = reasons.length === 1 ? reasons[0] : undefined;
  if (!only?.startsWith(descriptionNonconformantPrefix)) return null;
  return only.slice(descriptionNonconformantPrefix.length).split('+');
}
/** Why a read that is not a refused description leaves the publication to today's behavior, for the Work's record. */
const undecidedCode = (decision: DiscoveryDecision) => `DISCOVERY_${decision.outcome.toUpperCase()}`;

/**
 * What a discovery read of the own publication says of its description: a linked own pull request at the verified head is a conformant
 * description, and a block that names ONLY the description is a refusal of it. A block for another reason (an unknown tip, an unexpected
 * ref, a pull request that is not a draft) is not the gate's.
 */
export function descriptionCheckOf(decision: DiscoveryDecision): DescriptionCheck {
  if (decision.outcome === 'linked') return { outcome: 'conformant' };
  if (decision.outcome !== 'blocked') return { outcome: 'undecided', code: undecidedCode(decision) };
  const reasons = descriptionRefusal(decision.reasons);
  if (!reasons || !decision.pullRequest) return { outcome: 'undecided', code: undecidedCode(decision) };
  return { outcome: 'refused', pullRequest: { number: decision.pullRequest.number, url: decision.pullRequest.url }, reasons };
}

/** What a correction repeats so that it is complete in itself, in the session that published or in a fresh one. */
export type DescriptionFacts = {
  workId: string;
  repository: string;
  base: string;
  branch: string;
  head: string;
  marker: string;
  ticket: { tracker?: 'github'; number: number; url: string } | { tracker: 'jira'; key: string; url: string };
  skillDirectory: string;
  checkout: string;
  /** The Workflow patch the description carries in its own section, while the branch has not received it. */
  workflowPatch?: Pick<WorkflowPatchView, 'text' | 'bytes' | 'sha256'> | null;
};

/** What one correction answers: the refusal it is for, and the own pull request whose body it corrects. */
export type DescriptionCorrectionRefusal = { attempt: number; reasons: readonly string[]; pullRequest: DescriptionPullRequest };

/**
 * The refusal returned to the Builder that published, in the same boot, for correction of the description. It names the reasons, the pull
 * request, the exact `gh api` PATCH that replaces its body from the file the pr skill drafts, and everything a fresh session needs.
 */
export function descriptionCorrectionPrompt(input: DescriptionCorrectionRefusal & { facts: DescriptionFacts }): string {
  const { facts, pullRequest, reasons, attempt } = input;
  const wording = publicationTicketWording(facts.ticket);
  const edit = pullRequestBodyEdit(facts.repository, pullRequest.number);
  return [
    'Factory Description gate: the Builder of this boot published the Work, and the description of the pull request it published is outside the ' +
      'conformance rules the Factory applies to it. This activation exists only to correct that description.',
    `The gate refused (refusal ${attempt} of ${descriptionGateRefusalLimit}; after ${descriptionGateRefusalLimit} in a row the Work stops with an ` +
      `Impediment and a Question on the Ticket): ${reasons.join(', ')}.`,
    `Factory facts (authoritative): Work ${facts.workId}; ${wording.reference}; repository ${facts.repository}; base ${facts.base}; your branch ` +
      `${facts.branch}; verified commit ${facts.head}; your own pull request #${pullRequest.number} (${pullRequest.url}).`,
    `1. Read ${facts.skillDirectory}/skills/pr/SKILL.md with the read tool and write the corrected body to /artifacts/publication/pr-body.md: the same ` +
      'content, with the reasons above corrected. Its FIRST line must be:',
    fenced(facts.marker),
    `   The body ${wording.requirement}, keep the sections \`## Summary\`, \`## Validation\` and \`## Risk\`, present no local path (/artifacts/..., ` +
      '/workspace/..., file://) as a link, and hold no transcript or long command output.',
    ...workflowPatchFacts(facts.workflowPatch),
    '2. Update ONLY the description of the existing pull request, once, with this exact command (never create a pull request):',
    fenced(edit),
    `- Do not change, commit, amend, rebase or reset anything in ${facts.checkout}: HEAD must stay ${facts.head}. Do not push.`,
    '- Never merge, approve, mark ready, close or create pull requests, push to the base or to any other branch or tag, or change labels, assignees or ' +
      'other pull requests.',
    `- If the command fails or its outcome is unclear, inspect instead of repeating (gh pr view ${pullRequest.number} --repo ${facts.repository} ` +
      '--json body) and report what you observed.',
    '- End with a short final message. The Factory reads the description again by itself.',
  ].join('\n');
}

/**
 * How one correction activation ended, and the session to continue with the next one (null: a fresh session). `fresh`: the correction ran
 * in a fresh session, with the session it left (null: none).
 */
export type DescriptionCorrected = GateCorrected;
/** The correction activation to launch: its own invocation, its instruction, the session that published and the grant in force. */
export type DescriptionCorrection<Grant> = { invocationId: string; prompt: string; session: SessionRef | null; grant: Grant };

/** The world of the gate; no effect rejects but for an interruption, which is the caller's to end. */
export type DescriptionGateEffects<Grant> = {
  /** One read of the own pull request's description; the caller does the I/O of the discovery it reduces. */
  check(): Promise<DescriptionCheck>;
  /** The refusal recorded in the Work's events, before any correction. */
  recordRefusal(refusal: { attempt: number; reasons: readonly string[]; pullRequest: DescriptionPullRequest }): Promise<unknown>;
  /** The correction activation recorded before its launch, then how it ended (same invocation). */
  recordCorrection(correction: {
    invocationId: string;
    status?: DescriptionCorrected['status'];
    code?: string | null;
    fresh?: NonNullable<DescriptionCorrected['fresh']>;
  }): Promise<unknown>;
  /** Three refusals in a row: the publication blocked with the description's reasons, as the ordinary discovery blocks it. */
  recordBlocked(reasons: readonly string[]): Promise<unknown>;
  /** The Builder's grant in force, null once withdrawn: a refusal is never returned without it. */
  grant(): Grant | null;
  /** Launches the correction activation (a fresh session when the continuation is refused) and awaits its end. */
  correct(request: DescriptionCorrection<Grant>): Promise<DescriptionCorrected>;
  wait<T>(promise: Promise<T>): Promise<T>;
  /** Throws when the Execution is stopping. */
  checkStop(): void;
  id(): string;
  activity(event: string): Promise<unknown>;
};
/** `conformed`: the description is inside the rules; `unchecked`: the gate did not act; `blocked`: three refusals in a row. */
export type DescriptionGateOutcome = { outcome: 'conformed' } | { outcome: 'unchecked'; code: string } | { outcome: 'blocked'; reasons: string[] };

/**
 * ONE refusal returned to the Builder: the session the next refusal goes to (null: a fresh one), or why nothing was returned and the gate
 * leaves the publication to today's behavior.
 */
async function returnRefusal<Grant>(
  effects: DescriptionGateEffects<Grant>,
  input: {
    attempt: number;
    refusal: Extract<DescriptionCheck, { outcome: 'refused' }>;
    session: SessionRef | null;
    prompt: (request: DescriptionCorrectionRefusal) => string;
  },
): Promise<SessionRef | null | 'CREDENTIALS_WITHDRAWN' | 'DESCRIPTION_NOT_RECORDED'> {
  const invocationId = effects.id();
  const grant = effects.grant();
  const prompt = input.prompt({ attempt: input.attempt, reasons: input.refusal.reasons, pullRequest: input.refusal.pullRequest });
  if (!grant) {
    await effects.recordCorrection({ invocationId, status: 'not-started', code: 'CREDENTIALS_WITHDRAWN' });
    return 'CREDENTIALS_WITHDRAWN';
  }
  if ((await effects.recordCorrection({ invocationId })) === 'stale') return 'DESCRIPTION_NOT_RECORDED';
  const corrected = await effects.correct({ invocationId, prompt, session: input.session, grant });
  await effects.recordCorrection({ invocationId, ...correctionEnd(corrected) });
  await effects.activity('publication-description-corrected');
  return corrected.session;
}

/**
 * The gate of ONE publication: it reads the description, returns a refusal to the session that published (a fresh session when that one
 * cannot be continued) and reads again, and after three refusals in a row it blocks the publication. Its count belongs to the publication
 * the caller gates, so a later publication, of a Repair included, counts from zero.
 */
export function descriptionGate<Grant>(effects: DescriptionGateEffects<Grant>) {
  async function gate(input: { session: SessionRef | null; prompt: (request: DescriptionCorrectionRefusal) => string }): Promise<DescriptionGateOutcome> {
    let session = input.session;
    // It ends at the third refusal, which blocks instead of correcting: every pass returns.
    for (let attempt = 1; ; attempt += 1) {
      effects.checkStop();
      const checked = await effects.wait(effects.check());
      if (checked.outcome === 'undecided') return { outcome: 'unchecked', code: checked.code };
      if (checked.outcome === 'conformant') return { outcome: 'conformed' };
      if ((await effects.recordRefusal({ attempt, reasons: checked.reasons, pullRequest: checked.pullRequest })) === 'stale')
        return { outcome: 'unchecked', code: 'DESCRIPTION_NOT_RECORDED' };
      await effects.activity('publication-description-refused');
      if (attempt >= descriptionGateRefusalLimit) {
        const reasons = [descriptionNonconformantReason(checked.reasons)];
        await effects.recordBlocked(reasons);
        return { outcome: 'blocked', reasons };
      }
      const corrected = await returnRefusal(effects, { attempt, refusal: checked, session, prompt: input.prompt });
      if (typeof corrected === 'string') return { outcome: 'unchecked', code: corrected };
      session = corrected;
    }
  }
  return { gate };
}
