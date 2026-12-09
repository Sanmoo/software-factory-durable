// Pure rewrites of the records of the publication divergence Question into the current ones, for the storage migration factory-storage-7-to-8. No I/O,
// clock or randomness: each conversion reads one document and is the same whenever it runs (the migration compares the documents before and
// after it in their current record).
import type { DivergenceView, PublicationView, QuestionView, WorkView } from '../types.js';
import { workOneToTwo, workTwoToThree } from './dependency-records.js';
import { questionTwoToThree, workFourToFive, type ClaimComments, type QuestionComments } from './conversation-records.js';
import { workCardComments, type CardComments } from './card-comment-records.js';
import { answerAuthorLabel } from './questions.js';
import { blockLostCommit, latest, queueIncorporation, reconciliationImpediment } from './reconciliation.js';

export const divergenceMigration = 'factory-storage-7-to-8';

/**
 * A Question Control asked about a remote change of the publication: asked by Control about a divergence, its reference the divergence. The
 * Question about the Work branch absent from origin is asked the same way but refers to itself.
 */
const publicationDivergenceQuestion = (question: QuestionView) =>
  question.recordedFrom === 'controller-divergence' && question.content.reference.id !== question.questionId;
/**
 * `factory.question` v1 → v2: a publication divergence Question still open is withdrawn (it can no longer be answered); every other
 * Question, an answered divergence Question and the Question about an absent Work branch included, is kept as it was.
 */
export function questionOneToTwo<T extends { question?: unknown }>(value: T): T {
  const question = value.question as QuestionView | null | undefined;
  if (!question || !publicationDivergenceQuestion(question) || question.state !== 'open') return value;
  return { ...value, question: { ...question, state: 'withdrawn' } };
}

type Work = Pick<WorkView, 'queue' | 'impediments' | 'history' | 'publication'>;
type Publication = PublicationView;
const copy = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
/** The divergence Question of a Work, as stored next to it (read by the migration, which converts the Work with it). */
export type AskedQuestion = (questionId: string) => Pick<QuestionView, 'state' | 'answer'> | null | undefined;
const nothingAsked: AskedQuestion = () => null;

/** The answer an operator gave before the upgrade that authorized the loss of exactly this tip (`discard <tip>`), not applied yet. */
function discardGiven(divergence: DivergenceView, asked: AskedQuestion) {
  const question = asked(divergence.questionId!);
  const answer = question?.state === 'answered' ? question.answer : null;
  return answer?.text.trim() === `discard ${divergence.current}` ? answer : null;
}

/**
 * The discard an answer given before the upgrade authorized, recorded as the release that accepted it would have applied it, dated at the
 * answer: exactly the presented commits stop being required, and a change is published with a lease on that tip until the authorization
 * ends; for a lost commit, the own head is evaluated again.
 */
function honourDiscard(work: Work, publication: Publication, divergence: DivergenceView, answer: NonNullable<QuestionView['answer']>) {
  const at = answer.acceptedAt;
  const author = answerAuthorLabel(answer.author, true);
  Object.assign(divergence, { state: 'discard-authorized', resolvedAt: at, answer: { sha256: answer.sha256, author, decision: 'discard', code: null } });
  const commits = divergence.comparison.state === 'complete' ? divergence.comparison.commits.map(item => item.sha) : [];
  publication.waived = [...new Set([...(publication.waived ?? []), divergence.current, ...commits])].slice(-100);
  const lost = divergence.kind === 'lost';
  if (!lost)
    publication.reconciliation = {
      divergenceId: divergence.divergenceId,
      questionId: divergence.questionId!,
      answerSha256: answer.sha256,
      mode: 'discard',
      authorizedRemote: divergence.current,
      expected: copy(divergence.expected),
      authorizedAt: at,
      author,
      state: 'authorized',
      executionId: null,
    };
  const nextStep = lost
    ? `Loss of ${divergence.current} explicitly authorized: the own head is evaluated again.`
    : `Discard authorized: the verified result is published with a lease on exactly ${divergence.current}; a later remote change is incorporated.`;
  Object.assign(publication, { state: 'awaiting-discovery', updatedAt: latest(at, publication.updatedAt), nextStep });
  const detail = `${lost ? 'discard-lost' : 'discard'}:${divergence.current}`;
  work.history.push({ at, event: 'reconciliation-authorized', origin: 'controller-publication', executionId: null, detail });
}

/** The divergence goes on without the answer to its Question, which is withdrawn: a change is incorporated, a lost commit blocks the Work. */
function goOnUnanswered(work: Work, publication: Publication, divergence: DivergenceView) {
  const at = divergence.detectedAt;
  work.history.push({ at, event: 'question-withdrawn', origin: 'storage-migration', questionId: divergence.questionId!, detail: divergenceMigration });
  if (divergence.kind === 'lost') return blockLostCommit(work, publication, divergence, at, null);
  divergence.state = 'incorporating';
  queueIncorporation(work, publication, divergence, at, null);
}

/** The publication diverged and its last divergence waits for the answer to its Question. */
const waitsForAnswer = (publication: PublicationView | null | undefined) => {
  const last = publication?.state === 'diverged' ? publication.divergences?.at(-1) : undefined;
  return last?.state === 'awaiting-answer' && Boolean(last.questionId);
};

/**
 * `factory.work` v3 → v4: a divergence that waited for the answer to its Question goes on without it, dated at its detection. A human
 * `change` is incorporated, as the Factory does with a divergence it detects now; a `lost` commit blocks the Work until someone pushes it
 * back. The Question's Impediment goes; the divergence keeps its `questionId` and every other record (an answer, a discard an answer
 * authorized and its waived commits) stays as it was. An answer already accepted (`asked`) but not applied yet: `discard <tip>` of exactly
 * that tip is honoured as the authorization it gave; any other answer no longer decides anything, the Question is withdrawn from the Work as
 * an open one is.
 */
export function workThreeToFour<T extends { work?: unknown }>(value: T, asked: AskedQuestion = nothingAsked): T {
  const recorded = value.work as Work | null | undefined;
  if (!recorded || !waitsForAnswer(recorded.publication)) return value;
  const work = copy(recorded);
  const publication = work.publication as PublicationView;
  const divergence = publication.divergences!.at(-1) as DivergenceView;
  work.impediments = work.impediments.filter(
    item => item.code !== reconciliationImpediment && !(item.code === 'QUESTION_PENDING' && item.questionId === divergence.questionId),
  );
  const discard = discardGiven(divergence, asked);
  if (discard) honourDiscard(work, publication, divergence, discard);
  else goOnUnanswered(work, publication, divergence);
  return { ...value, work };
}

/**
 * A Work in its current record (v5), whatever version stores it: the conversions of its path, in order. `asked`: its divergence Question as
 * stored, which the 7→8 conversion reads for an answer given before the upgrade; `claimComments`: the Jira comment of its Claim, which the
 * 8→9 conversion moves onto the Claim, and `cardComments`, those of its other Card comments, moved onto their artifacts (the migration and
 * its preserved digest pass both).
 */
export function currentWork<T extends { work?: unknown }>(
  version: number,
  value: T,
  asked: AskedQuestion = nothingAsked,
  claimComments?: ClaimComments,
  cardComments?: CardComments,
): T {
  const two = version === 1 ? workOneToTwo(value) : value;
  const three = version <= 2 ? workTwoToThree(two) : two;
  const four = version <= 3 ? workThreeToFour(three, asked) : three;
  return version <= 4 ? workCardComments(workFourToFive(four, claimComments), cardComments) : four;
}
/**
 * A Question in its current record (v3), whatever version stores it: the conversions of its path, in order. `questionComments`: the Jira
 * comment of a Jira Question, which the 8→9 conversion moves onto the Question (the migration and its preserved digest pass both).
 */
export const currentQuestion = <T extends { question?: unknown }>(version: number, value: T, questionComments?: QuestionComments): T => {
  const two = version === 1 ? questionOneToTwo(value) : value;
  return version <= 2 ? questionTwoToThree(two, questionComments) : two;
};
