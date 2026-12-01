// TEST ONLY. Seeds a Work whose own draft pull request ticket 14 linked, as a typed ticket 14 `PublicationView`, directly in a real Pi
// Durable/SQLite store: the storage-real tracker tests need many Works in exact publication states. The real ticket 14 flow that produces
// this record is exercised end to end by test/entrypoints/github-checks-composed.test.ts.
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { works } from '../../src/control/durable/admission.js';
import type { Session } from '../../src/control/durable/store.js';

import { publication } from './readiness-fixtures.js';
export { ownHead, publication } from './readiness-fixtures.js';
/** Marks the Work published (ticket 14 shape) and not pending in its queue. */
export async function seedPublished(session: Session, workId: string, overrides: Parameters<typeof publication>[1] = {}) {
  await session.commit(async tx => {
    const document = await tx.doc(works, workId, null);
    if (!document.work) throw new Error('NO_WORK');
    const seeded = publication(workId, overrides);
    document.work = {
      ...document.work,
      queue: { ...document.work.queue, pending: false },
      publication: seeded,
      pullRequest: { number: seeded.pullRequest.number, url: seeded.pullRequest.url },
    };
  }, BACKGROUND_CONTEXT);
}
