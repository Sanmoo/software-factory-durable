// Pure rewrites of the records of the publication divergence Question into the current ones, for the storage migration factory-storage-7-to-8. No I/O,
// clock or randomness: each conversion reads one document and is the same whenever it runs (the migration compares the documents before and
// after it in their current record).
import type { DivergenceView, PublicationView, QuestionView, WorkView } from '../types.js';
import { workOneToTwo, workTwoToThree } from './dependency-records.js';
import { blockLostCommit, queueIncorporation, reconciliationImpediment } from './reconciliation.js';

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
const copy = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

/**
 * `factory.work` v3 → v4: a divergence that waited for the answer to its Question goes on without it, dated at its detection. A human
 * `change` is incorporated, as the Factory does with a divergence it detects now; a `lost` commit blocks the Work until someone pushes it
 * back. The Question's Impediment goes; the divergence keeps its `questionId` and every other record (an answer, a discard an answer
 * authorized and its waived commits) stays as it was. An answer accepted but not applied yet no longer decides anything: the Question is
 * withdrawn from the Work as an open one is.
 */
export function workThreeToFour<T extends { work?: unknown }>(value: T): T {
  const recorded = value.work as Work | null | undefined;
  const asked = recorded?.publication?.state === 'diverged' ? recorded.publication.divergences?.at(-1) : undefined;
  if (!recorded || asked?.state !== 'awaiting-answer' || !asked.questionId) return value;
  const work = copy(recorded);
  const publication = work.publication as PublicationView;
  const divergence = publication.divergences!.at(-1) as DivergenceView;
  const at = divergence.detectedAt;
  work.impediments = work.impediments.filter(
    item => item.code !== reconciliationImpediment && !(item.code === 'QUESTION_PENDING' && item.questionId === divergence.questionId),
  );
  work.history.push({ at, event: 'question-withdrawn', origin: 'storage-migration', questionId: divergence.questionId!, detail: divergenceMigration });
  if (divergence.kind === 'lost') blockLostCommit(work, publication, divergence, at, null);
  else {
    divergence.state = 'incorporating';
    queueIncorporation(work, publication, divergence, at, null);
  }
  return { ...value, work };
}

/** A Work in its current record (v4), whatever version stores it: the conversions of its path, in order. */
export function currentWork<T extends { work?: unknown }>(version: number, value: T): T {
  const two = version === 1 ? workOneToTwo(value) : value;
  const three = version <= 2 ? workTwoToThree(two) : two;
  return version <= 3 ? workThreeToFour(three) : three;
}
/** A Question in its current record (v2), whatever version stores it. */
export const currentQuestion = <T extends { question?: unknown }>(version: number, value: T): T => (version === 1 ? questionOneToTwo(value) : value);
