import type { JsonObject } from '@earendil-works/pi-durable';
import type { WorkView } from '../../src/control/types.js';
import { writeFormatSeven } from './upgrade-fixture.js';

// Fixture (flow level): the records a format-7 release left on a waiting Work while the divergence Question of its publication was asked,
// or after its answer authorized a discard, written into a format-7 copy of a source storage through the public Pi Durable API.
export const factory = 'd'.repeat(40);
export const human = '1'.repeat(40);
export const divergenceQuestion = '0b9c6a52-3d3e-4c8f-9a51-000000000078';
export const detectedAt = '2026-12-01T10:00:00.000Z';
export const answeredAt = '2026-12-03T08:00:00.000Z';
/** `answered`: a human change whose Question was answered `discard <tip>` before the upgrade, the answer not applied yet. */
export type Case = 'change' | 'lost' | 'discard' | 'answered';
export const answer = { sha256: 'a'.repeat(64), author: '@operator-one', decision: 'discard', code: null };
export const divergenceOf = (kind: Case) => ({
  divergenceId: 'v-78',
  detectedAt,
  trigger: 'update',
  repository: 'acme/project',
  branch: 'factory/3',
  base: 'main',
  pullRequest: { number: 4, url: 'https://github.com/acme/project/pull/4' },
  expected: { state: 'present', sha: factory },
  current: human,
  local: 'e'.repeat(40),
  comparison: { state: 'unknown', code: 'COMPARISON_NOT_READ' },
  uncertainties: [],
  proposal: 'incorporate',
  kind: kind === 'lost' ? 'lost' : 'change',
  questionId: divergenceQuestion,
  ...(kind === 'discard' ? { state: 'discard-authorized', resolvedAt: detectedAt, answer } : { state: 'awaiting-answer', resolvedAt: null, answer: null }),
});
/** The publication a format-7 release recorded while the divergence Question was asked, or after its answer authorized a discard. */
export const publicationOf = (kind: Case, basisExecutionId: string) => ({
  state: kind === 'discard' ? 'awaiting-discovery' : 'diverged',
  basisExecutionId,
  marker: 'factory-publication:w',
  branch: 'factory/3',
  base: 'main',
  verified: null,
  expectedRemote: null,
  requestedAt: null,
  pullRequest: null,
  description: null,
  discoveries: [],
  reasons: [],
  nextStep: kind === 'discard' ? `Discard authorized: the verified result is published with a lease on exactly ${human}.` : 'Answer the Question.',
  updatedAt: '2026-12-02T00:00:00.000Z',
  linkedHeads: [factory],
  divergences: [divergenceOf(kind)],
  reconciliation:
    kind === 'discard'
      ? {
          divergenceId: 'v-78',
          questionId: divergenceQuestion,
          answerSha256: answer.sha256,
          mode: 'discard',
          authorizedRemote: human,
          expected: { state: 'present', sha: factory },
          authorizedAt: detectedAt,
          author: answer.author,
          state: 'authorized',
          executionId: null,
        }
      : null,
  ...(kind === 'discard' ? { waived: [human] } : {}),
});
const step = `Answer with \`/factory answer ${divergenceQuestion} discard ${human}\` on the Ticket, or push the commit back onto the branch.`;
const questionPending = { code: 'QUESTION_PENDING', scope: 'work', since: detectedAt, questionId: divergenceQuestion, nextStep: step, owner: 'developer' };
const asked = { code: 'HUMAN_CHANGE_RECONCILIATION', scope: 'work', since: detectedAt, questionId: divergenceQuestion, nextStep: step, owner: 'developer' };
const recorded =
  (kind: Case, work_id: string) =>
  (value: JsonObject): JsonObject => {
    const work = value.work as unknown as WorkView | null;
    if (!work || work.work_id !== work_id) return value;
    return {
      ...value,
      work: {
        ...work,
        // Nothing queued while the Question waits: only its answer moved the Work.
        queue: { ...work.queue, pending: false },
        questions: [...(work.questions ?? []), divergenceQuestion],
        // An accepted answer took its Question's Impediment away; the divergence block waited for the answer to be applied.
        impediments: kind === 'discard' ? work.impediments : [...work.impediments, ...(kind === 'answered' ? [] : [questionPending]), asked],
        publication: publicationOf(kind, work.execution!.executionId),
      },
    } as unknown as JsonObject;
  };
const questionDocument = (kind: Case, work: WorkView) => ({
  kind: 'factory.question',
  version: 1,
  key: divergenceQuestion,
  value: {
    question: {
      questionId: divergenceQuestion,
      workId: work.work_id,
      executionId: work.execution!.executionId,
      invocationId: work.execution!.invocationId,
      recordedAt: detectedAt,
      recordedFrom: 'controller-divergence',
      content: { question: 'Discard?', context: 'ctx', sha256: 'c'.repeat(64), reference: { workId: work.work_id, id: 'v-78' } },
      destination: { kind: 'issue', ticket: work.ticket },
      state: kind === 'discard' || kind === 'answered' ? 'answered' : 'open',
      publication: { effectId: 'effect-78', state: 'published', updatedAt: detectedAt, attempts: [], comment: null, nextStep: null },
      answer:
        kind === 'discard' || kind === 'answered'
          ? {
              text: `discard ${human}`,
              sha256: answer.sha256,
              author: { kind: 'local-administrator' },
              acceptedAt: kind === 'answered' ? answeredAt : detectedAt,
              origin: { kind: 'local-cli', request_id: 'answer-78' },
            }
          : null,
      ignored: [],
    },
  } as unknown as JsonObject,
});

/** `source` re-expressed as format 7, the Work `waiting` carrying the divergence `kind` and its Question. */
export const writeDivergenceFormatSeven = (kind: Case, source: string, target: string, waiting: WorkView) =>
  writeFormatSeven(source, target, { patch: { 'factory.work': recorded(kind, waiting.work_id) }, extra: [questionDocument(kind, waiting)] });
