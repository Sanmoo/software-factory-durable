import type { ConversationPublication, ConversationState } from './conversation.js';
import type { QuestionView } from '../types.js';
import { isGitHubWait } from './github-wait.js';

// The records the conversation seam reads, converted by `factory-storage-8-to-9` from the publication states of before the seam. The
// conversion of every artifact the seam takes over lives here: a later artifact adds its own step to `workFourToFive`, in the same format.

export const conversationMigration = 'factory-storage-8-to-9';

/** A publication state of before the seam, in the seam's states: a send in doubt is `uncertain`; every other state keeps its name. */
const conversationStateOf = (state: string) => (state === 'ambiguous' ? 'uncertain' : state) as ConversationState;

type Published = { publication: { state: string } };
type Work = {
  work_id: string;
  claim?: (Published & { ref?: string }) | null;
  notices?: Published[];
  feedback?: { replies?: Published[] } | null;
  incorporationReports?: Published[];
};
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

/** A Jira comment effect as `factory.jira-comment` v1 stores it, in what the conversion reads of it. */
export type StoredJiraComment = {
  effectId: string;
  logicalRef: string;
  purpose: { kind: string; workId?: string };
  state: string;
  recordedAt: string;
  updatedAt: string;
  attempts: { outcome: string; code?: string }[];
  comment: { commentId: string; url: string } | null;
  notBefore?: string;
  diagnostic: { code: string } | null;
};
/** The Jira comment of a Work's Claim that the conversion moves onto the Claim; none when the Claim had none. */
export type ClaimComments = (workId: string) => StoredJiraComment | undefined;
const noClaimComments: ClaimComments = () => undefined;

/**
 * The Jira comments of Claims `factory-storage-8-to-9` moves onto their Claims: for each Work stored before the seam with a Claim
 * (`claimed`), the latest comment of its Claim. Any other comment is left to `strandedJiraComments`.
 */
export function movedClaimComments(effects: readonly StoredJiraComment[], claimed: ReadonlySet<string>): Map<string, StoredJiraComment> {
  const moved = new Map<string, StoredJiraComment>();
  for (const effect of effects) {
    const workId = effect.purpose.kind === 'claim' ? effect.purpose.workId : undefined;
    if (!workId || !claimed.has(workId)) continue;
    const kept = moved.get(workId);
    if (!kept || kept.recordedAt.localeCompare(effect.recordedAt) <= 0) moved.set(workId, effect);
  }
  return moved;
}

/** The Jira comment of a Question, by the comment's effect id the Question names; none when it names none. */
export type QuestionComments = (effectId: string) => StoredJiraComment | undefined;
const noQuestionComments: QuestionComments = () => undefined;
/**
 * The Jira comments of Questions `factory-storage-8-to-9` moves onto their Questions: each one a Question stored before the seam names
 * (`named`: their effect ids), by effect id. Any other comment is left to `strandedJiraComments`.
 */
export function movedQuestionComments(effects: readonly StoredJiraComment[], named: ReadonlySet<string>): Map<string, StoredJiraComment> {
  return new Map(effects.filter(effect => effect.purpose.kind === 'question' && named.has(effect.effectId)).map(effect => [effect.effectId, effect]));
}

const resolved = new Set(['published', 'withdrawn']);
/**
 * The Jira comments `factory-storage-8-to-9` cannot retire: those that did not move onto an artifact (`moved`) and are not resolved. A
 * published or withdrawn one that did not move is the history of an artifact the storage no longer holds, and leaves with the document.
 */
export function strandedJiraComments(value: { effects?: unknown } | null, moved: ReadonlySet<string>): Record<string, StoredJiraComment> {
  const effects = Object.entries((value?.effects ?? {}) as Record<string, StoredJiraComment>);
  return Object.fromEntries(effects.filter(([effectId, effect]) => !moved.has(effectId) && !resolved.has(effect.state)));
}

/** A Jira comment's state in the seam's: an own copy several times or edited is a conflict, a read Jira denied too; any other doubt is uncertain. */
const jiraStates: Record<string, ConversationState> = { unknown: 'uncertain', pending: 'uncertain' };
const conflicting = new Set(['JIRA_COMMENT_MULTIPLE', 'JIRA_COMMENT_SIMILAR', 'JIRA_FORBIDDEN']);
/** The codes the Jira comment desk gave to what the seam's rule names for every tracker. */
const jiraCodes: Record<string, string> = {
  JIRA_COMMENT_MULTIPLE: 'COMMENT_MULTIPLE_COPIES',
  JIRA_COMMENT_SIMILAR: 'COMMENT_EDITED',
  JIRA_COMMENT_ABSENT_AFTER_UNCERTAIN_POST: 'COMMENT_ABSENT_AFTER_UNCERTAIN_SEND',
};
/** The Jira comment desk did not count an attempt without the token, which sent nothing. */
const unsuccessful = (effect: StoredJiraComment) =>
  effect.attempts.filter(attempt => attempt.outcome !== 'published' && attempt.code !== 'JIRA_CREDENTIAL_UNAVAILABLE').length;

const jiraState = (effect: StoredJiraComment, code: string | null): ConversationState =>
  effect.state === 'pending' && conflicting.has(code ?? '') ? 'conflict' : (jiraStates[effect.state] ?? (effect.state as ConversationState));
/** A Jira comment as its artifact's publication (a Claim's, a Notice's): its state, its unsuccessful attempts, its wait, its comment and its diagnosis. */
export function jiraPublication(effect: StoredJiraComment): ConversationPublication {
  const code = effect.diagnostic?.code ?? null;
  const state = jiraState(effect, code);
  return {
    effectId: effect.effectId,
    state,
    failures: unsuccessful(effect),
    comment: effect.comment ? { commentId: effect.comment.commentId, url: effect.comment.url } : null,
    code: code && (jiraCodes[code] ?? code),
    updatedAt: effect.updatedAt,
    ...(effect.notBefore ? { notBefore: effect.notBefore } : {}),
  };
}

/**
 * `factory.work` v4 → v5: the publication of the Work's Claim, Notices, replies to `/factory` commands and Incorporation reports in the seam's
 * states. Their references, failures, waits, comments and codes are kept; one in doubt (`ambiguous`) is `uncertain`, so the next read decides
 * it. A refused one past the bound of before is `failed` still, and is sent again after the wait. A Claim of a Jira Work takes its Jira comment
 * (`claimComments`): the comment's state, attempts, wait and diagnosis become the Claim's publication, and its reference the Claim's.
 */
export function workFourToFive<T extends { work?: unknown }>(value: T, claimComments: ClaimComments = noClaimComments): T {
  const recorded = value.work as Work | null | undefined;
  if (!recorded) return value;
  const effect = recorded.claim ? claimComments(recorded.work_id) : undefined;
  if (!effect && !workComments(recorded).some(item => conversationStateOf(item.publication.state) !== item.publication.state)) return value;
  const work = copy(recorded);
  if (effect) Object.assign(work.claim!, { ref: effect.logicalRef, publication: jiraPublication(effect) });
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

/** A Question as a release before the seam stored it: a Jira one also names its Jira comment. */
type QuestionTwo = Omit<QuestionView, 'publication' | 'jira'> & {
  publication: QuestionPublicationTwo;
  jira?: { ref: string; effectId?: string; publishedAt: string | null };
};
/**
 * `factory.question` v2 → v3: the Question's publication in the seam's states. A send in doubt or unconfirmed is `uncertain`; a conflict keeps
 * its several copies' code; the failures its attempts recorded (GitHub's own wait aside) set its next wait, and it is never abandoned. A
 * Question of a Jira Work takes its Jira comment (`questionComments`): the comment's state, attempts, wait and diagnosis become the
 * Question's publication; its reference and publication instant stay.
 */
export function questionTwoToThree<T extends { question?: unknown }>(value: T, questionComments: QuestionComments = noQuestionComments): T {
  const recorded = value.question as QuestionTwo | null | undefined;
  if (!recorded?.publication) return value;
  const { jira, ...question } = copy(recorded);
  const effect = jira?.effectId ? questionComments(jira.effectId) : undefined;
  const publication = effect ? jiraPublication(effect) : questionPublicationOf(question.publication, Boolean(jira));
  return { ...value, question: { ...question, ...(jira ? { jira: { ref: jira.ref, publishedAt: jira.publishedAt } } : {}), publication } };
}

type Refusals = { tickets: Record<string, { notices: Published[] }> };
/** `factory.admission-refusal` v1 → v2: the publication of each refused Ticket's Notices in the seam's states, as a Work's Notices. */
export function refusalsOneToTwo<T>(value: T): T {
  const converted = copy(value) as Refusals;
  return convert(Object.values(converted.tickets ?? {}).flatMap(record => record.notices)) ? (converted as T) : value;
}
