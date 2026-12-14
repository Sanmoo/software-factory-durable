// The result a Retrospector registers, as the Factory validates it before recording anything: the two lists of the spec's "Resultado"
// section, the state of every Work the Retro handed over and the Candidates in the severity order the agent chose. Pure: the caller passes
// the handed Works, the ceiling of investigated Works and which outputs are on.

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

/** One handed Work as the result states it; `reference` (a commit of the clone) only on `addressed`. */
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

/** Why the result is not the Retro's result: the session corrects it and registers it again. */
export type RetroResultError = { code: string; message: string };

/** What the caller knows of the Retro when the result arrives. */
export type RetroResultContext = {
  /** The Works the Retro handed to its Retrospector: each states once, and no other Work is cited. */
  handed: readonly { work_id: string; ticket: string }[];
  /** `retro.investigatedWorks`: the ceiling of Works whose sessions the agent read. */
  investigatedWorks: number;
  /** `retro.repository` and `retro.factory`: a Candidate of a destination that is off is discarded, not refused. */
  outputs: { repository: boolean; factory: boolean };
};

export type RetroResultCheck =
  { valid: true; works: RetroWorkResult[]; candidates: RetroCandidateView[]; discarded: number } | { valid: false; errors: RetroResultError[] };

/** The bounds of one Candidate: the Nota do Builder's limits (#936) are the full validation's; these keep one text bounded. */
export const retroResultLimits = { title: 200, text: 4000, moment: 300, reference: 200, candidates: 200 } as const;

const stateOf = (value: unknown): RetroWorkState | null =>
  typeof value === 'string' && (retroWorkStates as readonly string[]).includes(value) ? (value as RetroWorkState) : null;
const oneOf = <T extends string>(values: readonly T[], value: unknown): T | null =>
  typeof value === 'string' && (values as readonly string[]).includes(value) ? (value as T) : null;
const object = (value: unknown): Record<string, unknown> | null =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
const bounded = (value: unknown, max: number): string | null => (typeof value === 'string' && value.trim().length > 0 && value.length <= max ? value : null);

/** A parsed item, or the refusal that names what it lacks. */
type Parsed<T> = { ok: true; value: T } | { ok: false; error: RetroResultError };
const refused = (code: string, message: string): Parsed<never> => ({ ok: false, error: { code, message } });

/** The identity and the state an entry of `works` names, when they are its own. */
function workIdentity(entry: unknown, index: number): Parsed<{ work_id: string; state: RetroWorkState; item: Record<string, unknown> }> {
  const item = object(entry);
  const work_id = typeof item?.work_id === 'string' ? item.work_id : null;
  const state = stateOf(item?.state);
  if (!item || work_id === null || state === null)
    return refused('RETRO_RESULT_WORK_INVALID', `Entry ${index + 1} of \`works\` needs \`work_id\` and one of ${retroWorkStates.join(', ')}.`);
  return { ok: true, value: { work_id, state, item } };
}

/** The reference an entry of `works` names: only an addressed Work names one, and it is then required. */
function workReference(item: Record<string, unknown>, work_id: string, state: RetroWorkState): Parsed<string | null> {
  const reference = item.reference === undefined || item.reference === null ? null : bounded(item.reference, retroResultLimits.reference);
  if (state === 'addressed' && reference === null)
    return refused('RETRO_RESULT_REFERENCE_MISSING', `${work_id} is addressed: name the commit of the clone that treated it in \`reference\`.`);
  if (state !== 'addressed' && reference !== null)
    return refused('RETRO_RESULT_REFERENCE_UNEXPECTED', `${work_id} is ${state}: only an addressed Work names a reference.`);
  return { ok: true, value: reference };
}

/** One entry of `works`: a handed Work stated once, with its state and, only when addressed, its reference. */
function workEntryOf(
  entry: unknown,
  handed: ReadonlyMap<string, { work_id: string; ticket: string }>,
  stated: ReadonlySet<string>,
  index: number,
): Parsed<RetroWorkResult> {
  const identity = workIdentity(entry, index);
  if (!identity.ok) return identity;
  const { work_id, state, item } = identity.value;
  const known = handed.get(work_id);
  if (!known) return refused('RETRO_RESULT_WORK_UNKNOWN', `${work_id} was not handed to this Retro: state only the Works of the activation data.`);
  if (stated.has(work_id)) return refused('RETRO_RESULT_WORK_REPEATED', `${work_id} is stated more than once.`);
  const reference = workReference(item, work_id, state);
  if (!reference.ok) return reference;
  return { ok: true, value: { work_id, ticket: known.ticket, state, reference: reference.value } };
}

/** The states the result gives, in the order the Retro handed the Works; the refusals are appended to `errors`. */
function statedWorks(listed: readonly unknown[], context: RetroResultContext, errors: RetroResultError[]): RetroWorkResult[] {
  const handed = new Map(context.handed.map(work => [work.work_id, work]));
  const stated = new Map<string, RetroWorkResult>();
  for (const [index, entry] of listed.entries()) {
    const parsed = workEntryOf(entry, handed, new Set(stated.keys()), index);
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
  return [
    ...(missing.length
      ? [
          {
            code: 'RETRO_RESULT_WORK_MISSING',
            message: `No state for ${missing.map(work => work.ticket).join(', ')}: every Work handed to this Retro needs one of ${retroWorkStates.join(', ')}.`,
          },
        ]
      : []),
    ...(investigated > context.investigatedWorks
      ? [
          {
            code: 'RETRO_RESULT_INVESTIGATED_OVER_CEILING',
            message: `${investigated} Works are investigated; the configuration allows ${context.investigatedWorks} (retro.investigatedWorks).`,
          },
        ]
      : []),
  ];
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

/** One citation of a Candidate: a handed Work and the moment that sustains it. */
function evidenceOf(
  cited: unknown,
  handed: ReadonlyMap<string, { work_id: string; ticket: string }>,
  at: string,
  position: number,
): Parsed<RetroCandidateView['works'][number]> {
  const citation = object(cited);
  const work_id = typeof citation?.work_id === 'string' ? citation.work_id : null;
  const moment = bounded(citation?.moment, retroResultLimits.moment);
  const work = work_id === null ? undefined : handed.get(work_id);
  if (!citation || !work || moment === null)
    return refused(
      'RETRO_RESULT_EVIDENCE_INVALID',
      `${at}, evidence ${position + 1}: cite a handed Work by \`work_id\` and the \`moment\` (up to ${retroResultLimits.moment} characters) that sustains it.`,
    );
  return { ok: true, value: { work_id: work.work_id, ticket: work.ticket, moment } };
}

/** Where a Candidate goes and who acts on it: only a Factory Candidate names an audience, and it needs one. */
function destinationOf(destination: RetroDestination | null, audience: RetroAudience | null, at: string): Parsed<RetroAudience | null> {
  if (destination === 'factory' && audience === null)
    return refused('RETRO_RESULT_AUDIENCE_MISSING', `${at} goes to the Factory: name its \`audience\` (${retroAudiences.join(', ')}).`);
  if (destination !== 'factory' && audience !== null)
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
  const text = bounded(item.text, retroResultLimits.text);
  const audience = item.audience === undefined || item.audience === null ? null : oneOf(retroAudiences, item.audience);
  if (destination === null || category === null || title === null || text === null)
    return refused(
      'RETRO_RESULT_CANDIDATE_INVALID',
      `${at} needs \`destination\` (${retroDestinations.join(', ')}), \`category\` (${retroCategories.join(', ')}), a \`title\` up to ${retroResultLimits.title} characters and a \`text\` up to ${retroResultLimits.text}.`,
    );
  const who = destinationOf(destination, audience, at);
  if (!who.ok) return who;
  return { ok: true, value: { destination, audience: who.value, category, title, text } };
}

/** The Works a Candidate cites; a Candidate that cites none is a refusal. */
function evidenceList(
  item: Record<string, unknown>,
  handed: ReadonlyMap<string, { work_id: string; ticket: string }>,
  at: string,
): Parsed<RetroCandidateView['works']> {
  const evidence = Array.isArray(item.evidence) ? item.evidence : [];
  const works: RetroCandidateView['works'] = [];
  for (const [index, cited] of evidence.entries()) {
    const parsed = evidenceOf(cited, handed, at, index);
    if (!parsed.ok) return parsed;
    works.push(parsed.value);
  }
  if (!works.length)
    return refused('RETRO_RESULT_EVIDENCE_MISSING', `${at} cites no Work in \`evidence\`: a Candidate needs at least one moment that sustains it.`);
  return { ok: true, value: works };
}

/** One entry of `candidates`, or the refusal that names what it lacks (a Candidate of a destination that is off is discarded later). */
function candidateOf(entry: unknown, handed: ReadonlyMap<string, { work_id: string; ticket: string }>, position: number): Parsed<RetroCandidateView> {
  const at = `Candidate ${position + 1}`;
  const item = object(entry);
  if (!item) return refused('RETRO_RESULT_CANDIDATE_INVALID', `${at} must be an object.`);
  const fields = candidateFields(item, at);
  if (!fields.ok) return fields;
  const evidence = evidenceList(item, handed, at);
  if (!evidence.ok) return evidence;
  return { ok: true, value: { ...fields.value, works: evidence.value } };
}

/** The Candidates, in the order the agent gave them (severity), dropping the ones of a destination that is off. */
function candidatesOf(
  input: Record<string, unknown>,
  context: RetroResultContext,
  errors: RetroResultError[],
): { kept: RetroCandidateView[]; discarded: number } {
  if (!Array.isArray(input.candidates)) {
    errors.push({
      code: 'RETRO_RESULT_CANDIDATES_INVALID',
      message: 'The result must list its Candidates in `candidates` (an empty list when it proposes nothing).',
    });
    return { kept: [], discarded: 0 };
  }
  if (input.candidates.length > retroResultLimits.candidates)
    errors.push({
      code: 'RETRO_RESULT_CANDIDATES_OVER_CEILING',
      message: `The result lists ${input.candidates.length} Candidates; at most ${retroResultLimits.candidates} are accepted.`,
    });
  const handed = new Map(context.handed.map(work => [work.work_id, work]));
  const kept: RetroCandidateView[] = [];
  let discarded = 0;
  for (const [position, entry] of input.candidates.entries()) {
    const parsed = candidateOf(entry, handed, position);
    if (!parsed.ok) {
      errors.push(parsed.error);
      continue;
    }
    if (!context.outputs[parsed.value.destination]) discarded += 1;
    else kept.push(parsed.value);
  }
  return { kept, discarded };
}

/**
 * The result as the Factory accepts it, or the refusals the session corrects: every state of a handed Work, no more `investigated` Works
 * than the ceiling, and Candidates with their destination, category, title, text and the Works they cite. A Candidate of a destination
 * that is off is discarded here, never refused and never recorded.
 */
export function validateRetroResult(input: unknown, context: RetroResultContext): RetroResultCheck {
  const result = object(input);
  if (!result) return { valid: false, errors: [{ code: 'RETRO_RESULT_INVALID', message: 'The result must be an object with `works` and `candidates`.' }] };
  const errors: RetroResultError[] = [];
  const works = worksOf(result, context, errors);
  const { kept, discarded } = candidatesOf(result, context, errors);
  return errors.length ? { valid: false, errors } : { valid: true, works, candidates: kept, discarded };
}
