import type { ConversationState } from './conversation.js';
import type { QuestionView, WorkClaim } from '../types.js';
import { isGitHubWait } from './github-wait.js';

// The records the conversation seam reads, converted by `factory-storage-8-to-9` from the publication states of before the seam. The
// conversion of every artifact the seam takes over lives here: a later artifact adds its own step to `workFourToFive`, in the same format.

export const conversationMigration = 'factory-storage-8-to-9';

/** A publication state of before the seam, in the seam's states: a send in doubt is `uncertain`; every other state keeps its name. */
const conversationStateOf = (state: string) => (state === 'ambiguous' ? 'uncertain' : state) as ConversationState;

type Published = { publication: { state: string } };
type Work = { claim?: Published | null; notices?: Published[]; feedback?: { replies?: Published[] } | null; incorporationReports?: Published[] };
const copy = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

/** Every comment a Work publishes through the seam, as stored. */
const workComments = (work: Work): Published[] => [
  ...(work.claim ? [work.claim] : []),
  ...(work.notices ?? []),
  ...(work.feedback?.replies ?? []),
  ...(work.incorporationReports ?? []),
];
/** Rewrites each publication in the seam's states, in place; whether one changed. */
function convert(comments: readonly Published[]) {
  let changed = false;
  for (const { publication } of comments) {
    const state = conversationStateOf(publication.state);
    if (state === publication.state) continue;
    publication.state = state;
    changed = true;
  }
  return changed;
}

/**
 * `factory.work` v4 → v5: the publication of the Work's Claim, Notices, replies to `/factory` commands and Incorporation reports in the seam's
 * states. Their references, failures, waits, comments and codes are kept; one in doubt (`ambiguous`) is `uncertain`, so the next read decides
 * it. A refused one past the bound of before is `failed` still, and is sent again after the wait.
 */
export function workFourToFive<T extends { work?: unknown }>(value: T): T {
  const recorded = value.work as Work | null | undefined;
  if (!recorded || !workComments(recorded).some(item => conversationStateOf(item.publication.state) !== item.publication.state)) return value;
  const work = copy(recorded);
  convert(workComments(work));
  return { ...value, work };
}

/** A Question's publication as a release before the seam stored it: its states, its attempts and its next step. */
type QuestionPublicationTwo = {
  effectId: string;
  state: string;
  updatedAt: string;
  attempts?: { outcome: string; code?: string }[];
  comment: QuestionView['publication']['comment'];
  nextStep?: string | null;
  notBefore?: string | null;
};
/** What the Jira comment desk mirrored into a Question whose comment it withdrew, under the state `failed` of before the seam. */
const jiraWithdrawn = 'The Question was no longer open when its Jira comment was due';

type QuestionState = QuestionView['publication']['state'];
/** A send in doubt, or one a complete read did not show (`unconfirmed`), is `uncertain`: the next read decides it. */
function questionStateOf(publication: QuestionPublicationTwo, jira: boolean): QuestionState {
  if (publication.state === 'ambiguous' || publication.state === 'unconfirmed') return 'uncertain';
  const withdrawn = jira && publication.state === 'failed' && (publication.nextStep ?? '').startsWith(jiraWithdrawn);
  return (withdrawn ? 'withdrawn' : publication.state) as QuestionState;
}
/** Why a Question's comment is not published yet: several copies for a conflict, else the latest code its attempts recorded. */
function questionCodeOf(state: QuestionState, attempts: readonly { code?: string }[]): string | null {
  if (state === 'conflict') return 'COMMENT_MULTIPLE_COPIES';
  if (state === 'published' || state === 'intended' || state === 'withdrawn') return null;
  return [...attempts].reverse().find(item => item.code)?.code ?? null;
}
/** A Question's publication of before the seam in the seam's states: the state, the failures its attempts counted, its code and its wait. */
function questionPublicationOf(publication: QuestionPublicationTwo, jira: boolean): QuestionView['publication'] {
  const { effectId, comment, updatedAt } = publication;
  const attempts = publication.attempts ?? [];
  const state = questionStateOf(publication, jira);
  // GitHub's own wait never counted as a failure, and still does not.
  const failures = attempts.filter(item => item.outcome === 'failed' && !isGitHubWait(item.code)).length;
  const wait = 'notBefore' in publication ? { notBefore: publication.notBefore ?? null } : {};
  return { effectId, state, failures, comment, code: questionCodeOf(state, attempts), updatedAt, ...wait };
}

/**
 * `factory.question` v2 → v3: the Question's publication in the seam's states. A send in doubt or unconfirmed is `uncertain`; a conflict keeps
 * its several copies' code; the failures its attempts recorded (GitHub's own wait aside) set its next wait, and it is never abandoned.
 */
export function questionTwoToThree<T extends { question?: unknown }>(value: T): T {
  const recorded = value.question as (Omit<QuestionView, 'publication'> & { publication: QuestionPublicationTwo }) | null | undefined;
  if (!recorded?.publication) return value;
  const question = copy(recorded);
  return { ...value, question: { ...question, publication: questionPublicationOf(question.publication, Boolean(question.jira)) } };
}

type Refusals = { tickets: Record<string, { notices: Published[] }> };
/** `factory.admission-refusal` v1 → v2: the publication of each refused Ticket's Notices in the seam's states, as a Work's Notices. */
export function refusalsOneToTwo<T>(value: T): T {
  const converted = copy(value) as Refusals;
  return convert(Object.values(converted.tickets ?? {}).flatMap(record => record.notices)) ? (converted as T) : value;
}
