// The result a Retrospector registers, as the Factory validates it before recording anything: the state of every Work the Retro handed
// over and the Candidates in the severity order the agent chose. Pure: the caller passes the handed Works, the memory of earlier Retros
// (the Works its leftovers cited and the issues it carries), the ceiling of investigated Works, which outputs are on, the commits of the
// clone and the Candidates whose text was withheld for carrying a known secret.

import { builderNoteMaxChars, builderNoteTextCode } from '../../contracts/index.js';

/** The code of an attempt whose session ended without registering a result: transient, another session may register one. */
export const retroResultNotRecorded = 'RETRO_RESULT_NOT_RECORDED';
/** The code of a result refused by the validation: another session would be refused alike, so the attempt is not retried. */
export const retroResultRefusal = (code: string) => code.startsWith('RETRO_RESULT_') && code !== retroResultNotRecorded;

export const retroWorkStates = ['investigated', 'addressed', 'not-reached'] as const;
/** What became of one handed Work: its sessions were read, what treated it is known, or it was not reached (time or room). */
export type RetroWorkState = (typeof retroWorkStates)[number];

export const retroDestinations = ['repository', 'factory'] as const;
/** Where a Candidate goes: the repository served by the Retro, or the Factory itself. */
export type RetroDestination = (typeof retroDestinations)[number];

export const retroAudiences = ['operator', 'maintainer'] as const;
/** Who acts on a Candidate of the Factory: the Operator in the Installation, or the maintainer of the Factory. */
export type RetroAudience = (typeof retroAudiences)[number];

export const retroCategories = [
  'navigation',
  'automated-check',
  'review-standard',
  'agents-md',
  'tool-economy',
  'no-op',
  'information-access',
  'environment',
] as const;
/** What kind of change a Candidate proposes, whatever its destination. */
export type RetroCategory = (typeof retroCategories)[number];

/** One handed Work as the result states it; `reference` (a commit of the clone or an issue of the memory) only on `addressed`. */
export type RetroWorkResult = { work_id: string; ticket: string; state: RetroWorkState; reference: string | null };

/** One Candidate as the Retro records it and the Operator reads it. */
export type RetroCandidateView = {
  destination: RetroDestination;
  /** Only for the destination `factory`; null otherwise. */
  audience: RetroAudience | null;
  category: RetroCategory;
  title: string;
  text: string;
  /** The handed Works it cites, each with the moment that sustains it, in the order the agent gave them. */
  works: { work_id: string; ticket: string; moment: string }[];
};

/** Why the result is outside the format: the Factory sends a resend request, and nothing is recorded while it is refused. */
export type RetroResultError = { code: string; message: string };

/** Why one Candidate fell alone, in the code the Operator reads: the others of the result go on. */
export const retroCandidateRejectionReasons = [
  'RETRO_CANDIDATE_EVIDENCE_UNKNOWN',
  'RETRO_CANDIDATE_CONTAINS_SECRET',
  'RETRO_CANDIDATE_CONTROL_CHARACTERS',
  'RETRO_CANDIDATE_TOO_LONG',
] as const;
export type RetroCandidateRejectionReason = (typeof retroCandidateRejectionReasons)[number];

/** One Candidate that fell alone: where it was, why, and what the Operator reads; never a secret. */
export type RetroCandidateRejection = {
  /** 1-based position of the Candidate in the result the Retrospector gave. */
  position: number;
  reason: RetroCandidateRejectionReason;
  /** The Candidate's title when it was read and safe to show; null when its content was withheld (a secret never appears). */
  title: string | null;
  message: string;
};

/** What the caller knows of the Retro when the result arrives. */
export type RetroResultContext = {
  /** The Works the Retro handed to its Retrospector: each states once, and no other Work is cited. */
  handed: readonly { work_id: string; ticket: string }[];
  /** `retro.investigatedWorks`: the ceiling of Works whose sessions the agent read. */
  investigatedWorks: number;
  /** `retro.repository` and `retro.factory`: a Candidate of a destination that is off is discarded, not refused. */
  outputs: { repository: boolean; factory: boolean };
  /** The commits the clone of the Retro holds: an addressed Work names one of them. */
  commits: readonly string[];
  /** Positions (0-based) of the Candidates the session withheld for carrying a known secret: each falls alone, never shown. */
  secretCandidates?: readonly number[];
  /**
   * The memory of the earlier Retros: the Works the leftovers of the last report cited (a Candidate may cite them too, even when none was
   * handed to this Retro) and the Retro issues the memory carries (an addressed Work may name one of them besides a commit of the clone).
   */
  memory?: { works: readonly { work_id: string; ticket: string }[]; issues: readonly { reference: string; url: string }[] };
};

export type RetroResultCheck =
  | { valid: true; works: RetroWorkResult[]; candidates: RetroCandidateView[]; discarded: number; rejected: RetroCandidateRejection[] }
  | { valid: false; errors: RetroResultError[] };

/** The bounds of one Candidate's shape: the text follows the Nota do Builder's size, checked when a Candidate falls alone. */
export const retroResultLimits = { title: 200, moment: 300, reference: 200, candidates: 200 } as const;

const stateOf = (value: unknown): RetroWorkState | null =>
  typeof value === 'string' && (retroWorkStates as readonly string[]).includes(value) ? (value as RetroWorkState) : null;
const oneOf = <T extends string>(values: readonly T[], value: unknown): T | null =>
  typeof value === 'string' && (values as readonly string[]).includes(value) ? (value as T) : null;
const object = (value: unknown): Record<string, unknown> | null =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
const nonEmpty = (value: unknown): string | null => (typeof value === 'string' && value.trim().length > 0 ? value : null);
const bounded = (value: unknown, max: number): string | null => {
  const text = nonEmpty(value);
  return text !== null && text.length <= max ? text : null;
};

/** A parsed item, or the refusal that names what it lacks. */
type Parsed<T> = { ok: true; value: T } | { ok: false; error: RetroResultError };
const refused = (code: string, message: string): Parsed<never> => ({ ok: false, error: { code, message } });

/** Whether a reference names one commit the clone holds: the full identity or an unambiguous prefix of at least four hex digits. */
function commitReference(reference: string, commits: readonly string[]): boolean {
  const prefix = reference.toLowerCase();
  if (!/^[0-9a-f]{4,40}$/.test(prefix)) return false;
  return commits.filter(commit => commit.toLowerCase().startsWith(prefix)).length === 1;
}

/** Whether a reference names one issue the memory carries: its reference (`#12` on GitHub, `PAG-42` on Jira) or its URL. */
function memoryIssueReference(reference: string, issues: readonly { reference: string; url: string }[]): boolean {
  const trimmed = reference.trim();
  return issues.some(issue => trimmed === issue.reference || trimmed.toLowerCase() === issue.url.toLowerCase());
}

/** The identity and the state an entry of `works` names, when they are its own. */
function workIdentity(entry: unknown, index: number): Parsed<{ work_id: string; state: RetroWorkState; item: Record<string, unknown> }> {
  const item = object(entry);
  const work_id = typeof item?.work_id === 'string' ? item.work_id : null;
  const state = stateOf(item?.state);
  if (!item || work_id === null || state === null)
    return refused('RETRO_RESULT_WORK_INVALID', `Entry ${index + 1} of \`works\` needs \`work_id\` and one of ${retroWorkStates.join(', ')}.`);
  return { ok: true, value: { work_id, state, item } };
}

/**
 * The reference an entry of `works` names: only an addressed Work names one, and it is then a commit of the clone or an issue of the
 * memory (`#<number>` or its URL).
 */
function workReference(
  item: Record<string, unknown>,
  work_id: string,
  state: RetroWorkState,
  commits: readonly string[],
  memoryIssues: readonly { reference: string; url: string }[],
): Parsed<string | null> {
  const reference = item.reference === undefined || item.reference === null ? null : bounded(item.reference, retroResultLimits.reference);
  if (state === 'addressed' && reference === null)
    return refused(
      'RETRO_RESULT_REFERENCE_MISSING',
      `${work_id} is addressed: name the commit of the clone or the \`#<number>\` of an issue of the memory that treated it in \`reference\`.`,
    );
  if (state !== 'addressed' && reference !== null)
    return refused('RETRO_RESULT_REFERENCE_UNEXPECTED', `${work_id} is ${state}: only an addressed Work names a reference.`);
  if (state === 'addressed' && !commitReference(reference!, commits) && !memoryIssueReference(reference!, memoryIssues))
    return refused(
      'RETRO_RESULT_REFERENCE_UNKNOWN',
      `${work_id} is addressed: its \`reference\` is not a commit that exists in the clone nor an issue of the memory.`,
    );
  return { ok: true, value: reference };
}

/** One entry of `works`: a handed Work stated once, with its state and, only when addressed, its reference. */
function workEntryOf(
  entry: unknown,
  handed: ReadonlyMap<string, { work_id: string; ticket: string }>,
  stated: ReadonlySet<string>,
  index: number,
  commits: readonly string[],
  memoryIssues: readonly { reference: string; url: string }[],
): Parsed<RetroWorkResult> {
  const identity = workIdentity(entry, index);
  if (!identity.ok) return identity;
  const { work_id, state, item } = identity.value;
  const known = handed.get(work_id);
  if (!known) return refused('RETRO_RESULT_WORK_UNKNOWN', `${work_id} was not handed to this Retro: state only the Works of the activation data.`);
  if (stated.has(work_id)) return refused('RETRO_RESULT_WORK_REPEATED', `${work_id} is stated more than once.`);
  const reference = workReference(item, work_id, state, commits, memoryIssues);
  if (!reference.ok) return reference;
  return { ok: true, value: { work_id, ticket: known.ticket, state, reference: reference.value } };
}

/** The states the result gives, in the order the Retro handed the Works; the refusals are appended to `errors`. */
function statedWorks(listed: readonly unknown[], context: RetroResultContext, errors: RetroResultError[]): RetroWorkResult[] {
  const handed = new Map(context.handed.map(work => [work.work_id, work]));
  const stated = new Map<string, RetroWorkResult>();
  const memoryIssues = context.memory?.issues ?? [];
  for (const [index, entry] of listed.entries()) {
    const parsed = workEntryOf(entry, handed, new Set(stated.keys()), index, context.commits, memoryIssues);
    if (parsed.ok) stated.set(parsed.value.work_id, parsed.value);
    else errors.push(parsed.error);
  }
  return context.handed.flatMap(work => stated.get(work.work_id) ?? []);
}

/** The Works a result left out, and the ones over the ceiling of investigated Works: each is a refusal of the whole result. */
function worksCoverage(context: RetroResultContext, works: readonly RetroWorkResult[]): RetroResultError[] {
  const stated = new Set(works.map(work => work.work_id));
  const missing = context.handed.filter(work => !stated.has(work.work_id));
  const investigated = works.filter(work => work.state === 'investigated').length;
  const errors: RetroResultError[] = [];
  if (missing.length)
    errors.push({
      code: 'RETRO_RESULT_WORK_MISSING',
      message: `No state for ${missing.map(work => work.ticket).join(', ')}: every Work handed to this Retro needs one of ${retroWorkStates.join(', ')}.`,
    });
  if (investigated > context.investigatedWorks)
    errors.push({
      code: 'RETRO_RESULT_INVESTIGATED_OVER_CEILING',
      message: `${investigated} Works are investigated; the configuration allows ${context.investigatedWorks} (retro.investigatedWorks).`,
    });
  return errors;
}

/** The states of the handed Works, in the order the Retro handed them: one entry each, never a Work it did not hand over. */
function worksOf(input: Record<string, unknown>, context: RetroResultContext, errors: RetroResultError[]): RetroWorkResult[] {
  if (!Array.isArray(input.works)) {
    errors.push({ code: 'RETRO_RESULT_WORKS_INVALID', message: 'The result must list the state of every Work handed to this Retro, in `works`.' });
    return [];
  }
  const works = statedWorks(input.works, context, errors);
  errors.push(...worksCoverage(context, works));
  return works;
}

/** One citation of a Candidate as the result gave it: a handed Work identity and the moment that sustains it. */
type RawEvidence = { work_id: string; moment: string };
type RawCandidate = {
  destination: RetroDestination;
  audience: RetroAudience | null;
  category: RetroCategory;
  title: string;
  text: string;
  evidence: RawEvidence[];
};

/** One citation of a Candidate in the shape the result requires; an unknown Work is judged later, alone. */
function evidenceEntryOf(cited: unknown, at: string, position: number): Parsed<RawEvidence> {
  const citation = object(cited);
  const work_id = nonEmpty(citation?.work_id);
  const moment = bounded(citation?.moment, retroResultLimits.moment);
  if (!citation || work_id === null || moment === null)
    return refused(
      'RETRO_RESULT_EVIDENCE_INVALID',
      `${at}, evidence ${position + 1}: cite a Work by \`work_id\` and the \`moment\` (up to ${retroResultLimits.moment} characters) that sustains it.`,
    );
  return { ok: true, value: { work_id, moment } };
}

/** The Works a Candidate cites; a Candidate that cites none is a refusal of the whole result. */
function evidenceOf(item: Record<string, unknown>, at: string): Parsed<RawEvidence[]> {
  if (!Array.isArray(item.evidence))
    return refused('RETRO_RESULT_EVIDENCE_MISSING', `${at} cites no Work in \`evidence\`: a Candidate needs at least one moment that sustains it.`);
  const entries: RawEvidence[] = [];
  for (const [index, cited] of item.evidence.entries()) {
    const parsed = evidenceEntryOf(cited, at, index);
    if (!parsed.ok) return parsed;
    entries.push(parsed.value);
  }
  return entries.length
    ? { ok: true, value: entries }
    : refused('RETRO_RESULT_EVIDENCE_MISSING', `${at} cites no Work in \`evidence\`: a Candidate needs at least one moment that sustains it.`);
}

/** Where a Candidate goes and who acts on it: only a Factory Candidate names an audience, and it needs one. */
function audienceOf(item: Record<string, unknown>, destination: RetroDestination, at: string): Parsed<RetroAudience | null> {
  const present = item.audience !== undefined && item.audience !== null;
  const audience = present ? oneOf(retroAudiences, item.audience) : null;
  if (present && audience === null) return refused('RETRO_RESULT_CANDIDATE_INVALID', `${at} names an \`audience\` outside ${retroAudiences.join(', ')}.`);
  if (destination === 'factory' && !present)
    return refused('RETRO_RESULT_AUDIENCE_MISSING', `${at} goes to the Factory: name its \`audience\` (${retroAudiences.join(', ')}).`);
  if (destination !== 'factory' && present)
    return refused('RETRO_RESULT_AUDIENCE_UNEXPECTED', `${at} goes to the repository: only a Factory Candidate names an audience.`);
  return { ok: true, value: audience };
}

/** A Candidate's own fields, or the refusal that names what it lacks. */
function candidateFields(
  item: Record<string, unknown>,
  at: string,
): Parsed<{ destination: RetroDestination; audience: RetroAudience | null; category: RetroCategory; title: string; text: string }> {
  const destination = oneOf(retroDestinations, item.destination);
  const category = oneOf(retroCategories, item.category);
  const title = bounded(item.title, retroResultLimits.title);
  const text = nonEmpty(item.text);
  if (destination === null || category === null || title === null || text === null)
    return refused(
      'RETRO_RESULT_CANDIDATE_INVALID',
      `${at} needs \`destination\` (${retroDestinations.join(', ')}), \`category\` (${retroCategories.join(', ')}), a \`title\` up to ${retroResultLimits.title} characters and a non-empty \`text\`.`,
    );
  const audience = audienceOf(item, destination, at);
  if (!audience.ok) return audience;
  return { ok: true, value: { destination, audience: audience.value, category, title, text } };
}

/** One entry of `candidates` in the shape the result requires (a Candidate of a destination that is off is discarded later). */
function candidateOf(entry: unknown, position: number): Parsed<RawCandidate> {
  const at = `Candidate ${position}`;
  const item = object(entry);
  if (!item) return refused('RETRO_RESULT_CANDIDATE_INVALID', `${at} must be an object.`);
  const fields = candidateFields(item, at);
  if (!fields.ok) return fields;
  const evidence = evidenceOf(item, at);
  if (!evidence.ok) return evidence;
  return { ok: true, value: { ...fields.value, evidence: evidence.value } };
}

const rejectionMessages: Record<RetroCandidateRejectionReason, (position: number) => string> = {
  RETRO_CANDIDATE_EVIDENCE_UNKNOWN: position => `Candidate ${position} cites a Work that was not handed to this Retro nor cited by a leftover of the memory.`,
  RETRO_CANDIDATE_CONTAINS_SECRET: position => `Candidate ${position} carries a known secret; its text was withheld.`,
  RETRO_CANDIDATE_CONTROL_CHARACTERS: position => `Candidate ${position} carries control characters.`,
  RETRO_CANDIDATE_TOO_LONG: position => `Candidate ${position} is longer than the ${builderNoteMaxChars} characters a Nota do Builder carries.`,
};
const rejectionOf = (position: number, reason: RetroCandidateRejectionReason, title: string | null = null): RetroCandidateRejection => ({
  position,
  reason,
  title,
  message: rejectionMessages[reason](position),
});

/** Whether a text carries control characters: the Nota do Builder's own rule, asked through its text check (the guard keeps a text over the size limit classified as too long below). */
const controlCharacters = (text: string): boolean => text.length <= builderNoteMaxChars && builderNoteTextCode(text) === 'BUILDER_NOTE_CONTROL_CHARACTERS';

/** Why a Candidate falls alone: evidence outside the handed Works and the memory, control characters, or size above the Nota do Builder's limit. */
function candidateRejection(candidate: RawCandidate, known: ReadonlySet<string>, position: number): RetroCandidateRejection | null {
  if (candidate.evidence.some(item => !known.has(item.work_id))) return rejectionOf(position, 'RETRO_CANDIDATE_EVIDENCE_UNKNOWN', candidate.title);
  const texts = [candidate.title, candidate.text, ...candidate.evidence.map(item => item.moment)];
  if (texts.some(controlCharacters)) return rejectionOf(position, 'RETRO_CANDIDATE_CONTROL_CHARACTERS', candidate.title);
  if (candidate.text.length > builderNoteMaxChars) return rejectionOf(position, 'RETRO_CANDIDATE_TOO_LONG', candidate.title);
  return null;
}

/** The Works a Candidate may cite: each handed Work and each Work a leftover of the memory cited. */
function knownWorks(context: RetroResultContext): Map<string, { work_id: string; ticket: string }> {
  const memory = (context.memory?.works ?? []).map(work => [work.work_id, work] as const);
  return new Map([...memory, ...context.handed.map(work => [work.work_id, work] as const)]);
}

/** The Candidate as the Operator reads it, with the ticket of each Work it cites. */
function candidateView(candidate: RawCandidate, known: ReadonlyMap<string, { work_id: string; ticket: string }>): RetroCandidateView {
  return {
    destination: candidate.destination,
    audience: candidate.audience,
    category: candidate.category,
    title: candidate.title,
    text: candidate.text,
    works: candidate.evidence.map(item => ({ work_id: item.work_id, ticket: known.get(item.work_id)!.ticket, moment: item.moment })),
  };
}

/** The Candidates, in the order the agent gave them (severity): the destination off is discarded, the invalid one falls alone. */
function candidatesOf(
  input: Record<string, unknown>,
  context: RetroResultContext,
  errors: RetroResultError[],
): { kept: RetroCandidateView[]; discarded: number; rejected: RetroCandidateRejection[] } {
  if (!Array.isArray(input.candidates)) {
    errors.push({
      code: 'RETRO_RESULT_CANDIDATES_INVALID',
      message: 'The result must list its Candidates in `candidates` (an empty list when it proposes nothing).',
    });
    return { kept: [], discarded: 0, rejected: [] };
  }
  if (input.candidates.length > retroResultLimits.candidates)
    errors.push({
      code: 'RETRO_RESULT_CANDIDATES_OVER_CEILING',
      message: `The result lists ${input.candidates.length} Candidates; at most ${retroResultLimits.candidates} are accepted.`,
    });
  const known = knownWorks(context);
  const knownIds = new Set(known.keys());
  const secrets = new Set(context.secretCandidates ?? []);
  const kept: RetroCandidateView[] = [];
  const rejected: RetroCandidateRejection[] = [];
  let discarded = 0;
  for (const [index, entry] of input.candidates.entries()) {
    const position = index + 1;
    if (secrets.has(index)) {
      rejected.push(rejectionOf(position, 'RETRO_CANDIDATE_CONTAINS_SECRET'));
      continue;
    }
    const parsed = candidateOf(entry, position);
    if (!parsed.ok) {
      errors.push(parsed.error);
      continue;
    }
    if (!context.outputs[parsed.value.destination]) {
      discarded += 1;
      continue;
    }
    const why = candidateRejection(parsed.value, knownIds, position);
    if (why) rejected.push(why);
    else kept.push(candidateView(parsed.value, known));
  }
  return { kept, discarded, rejected };
}

/**
 * The result as the Factory accepts it, or the errors that send a resend request: every state of a handed Work, no more `investigated`
 * Works than the ceiling, an addressed reference that is a commit of the clone or an issue of the memory, and Candidates with their
 * destination, category, audience, title, text and the Works they cite (the handed ones or one a leftover of the memory cited). A
 * Candidate of a destination that is off is discarded; an invalid Candidate falls alone with the reason the Operator reads.
 */
export function validateRetroResult(input: unknown, context: RetroResultContext): RetroResultCheck {
  const result = object(input);
  if (!result) return { valid: false, errors: [{ code: 'RETRO_RESULT_INVALID', message: 'The result must be an object with `works` and `candidates`.' }] };
  const errors: RetroResultError[] = [];
  const works = worksOf(result, context, errors);
  const { kept, discarded, rejected } = candidatesOf(result, context, errors);
  return errors.length ? { valid: false, errors } : { valid: true, works, candidates: kept, discarded, rejected };
}
