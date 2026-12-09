import type { QuestionView, WorkClaim } from '../types.js';
import { isGitHubWait } from './github-wait.js';

// The records the conversation seam reads, converted by `factory-storage-8-to-9` from the publication states of before the seam. The
// conversion of every artifact the seam takes over lives here: a later artifact adds its own step to `workFourToFive`, in the same format.

export const conversationMigration = 'factory-storage-8-to-9';

/** A publication state of before the seam, in the seam's states: a send in doubt is `uncertain`; every other state keeps its name. */
const conversationStateOf = (state: string) => (state === 'ambiguous' ? 'uncertain' : state);

type Work = { claim?: WorkClaim | null };
const copy = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

/**
 * `factory.work` v4 → v5: the Claim's publication in the seam's states. Its reference, its failures, its wait, its comment and its code are
 * kept; a Claim in doubt (`ambiguous`) is `uncertain`, so the next read decides it.
 */
export function workFourToFive<T extends { work?: unknown }>(value: T): T {
  const recorded = value.work as Work | null | undefined;
  const state = recorded?.claim?.publication.state as string | undefined;
  if (!recorded?.claim || state === undefined || conversationStateOf(state) === state) return value;
  const work = copy(recorded);
  work.claim!.publication.state = conversationStateOf(state) as WorkClaim['publication']['state'];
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
