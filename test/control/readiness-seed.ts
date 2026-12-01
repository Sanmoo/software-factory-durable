// TEST ONLY. Seeds a Work whose verified basis Execution and linked own draft PR are recorded exactly as those flows record them, in a real
// Pi Durable/SQLite store. The real flows that produce these records are exercised end to end by test/entrypoints/github-readiness-composed.test.ts.
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { works, type WorkRecord } from '../../src/control/durable/admission.js';
import type { Session } from '../../src/control/durable/store.js';
import { basisExecution, readyPublication } from './readiness-fixtures.js';

export { basisExecution, branch, head, observedPull, readyPublication } from './readiness-fixtures.js';
const at = '2026-11-15T10:00:00.000Z';

/** Seeds the Work with the basis Execution, the published own PR and satisfied dependencies; not pending. */
export async function seedReady(session: Session, workId: string, change: (work: WorkRecord) => void = () => {}) {
  await session.commit(async tx => {
    const document = await tx.doc(works, workId, null);
    if (!document.work) throw new Error('NO_WORK');
    const seeded = readyPublication(workId);
    document.work = {
      ...document.work,
      queue: { ...document.work.queue, pending: false },
      impediments: [],
      execution: basisExecution(),
      publication: seeded,
      pullRequest: { number: seeded.pullRequest!.number, url: seeded.pullRequest!.url },
      dependencies: {
        latest: {
          evaluationId: 'd',
          attemptId: 'p',
          source: 'github-rest',
          observedAt: at,
          evaluatedAt: at,
          principals: [],
          completeness: 'complete',
          conclusion: 'satisfied',
          blockers: [],
          cycles: [],
          shared: [],
          reasons: [],
          limitations: [],
        },
        lastComplete: null,
      },
    };
    change(document.work);
  }, BACKGROUND_CONTEXT);
}
