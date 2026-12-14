// TEST ONLY: an installation whose storage holds the ended Works a Retro chooses from, recorded as the flows leave them.
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { admitTicket, initialize } from '../../src/control/durable/admission.js';
import { openStore } from './flow-storage.js';
import { works, type WorkRecord } from '../../src/control/durable/work-record.js';
import { ticket } from './doubles.js';

/** One seeded Work of a repository (default `acme/project`): its Ticket number and the record of the flow it stands for. */
export type SeededWork = { number: number; repository?: string; patch?: Partial<WorkRecord> };

/** Writes the installation's storage under `root` with one Work per entry, in admission order; returns their identities. */
export async function seedRetroWorks(root: string, seeded: readonly SeededWork[]): Promise<string[]> {
  await mkdir(join(root, 'data'), { recursive: true, mode: 0o700 });
  const opened = await openStore(join(root, 'data', 'control.sqlite'));
  try {
    await initialize(opened.session);
    const ids: string[] = [];
    for (const { number, repository: name, patch } of seeded) {
      const repository = name ?? 'acme/project';
      const repositoryId = repository === 'acme/project' ? 3 : 4;
      const admitted = await admitTicket(opened.session, {
        ticket: ticket(number, { repository, repositoryId, url: `https://github.com/${repository}/issues/${number}` }),
        repository: { repository, repositoryId, base: 'main' },
        observedAt: 'now',
        label: { id: 55, name: 'ready-for-agent' },
        publication: { observedAt: 'now', limitations: [] },
      });
      if (admitted.kind !== 'admitted') throw new Error('NOT_ADMITTED');
      await opened.session.commit(async tx => {
        Object.assign((await tx.doc(works, admitted.work_id, null)).work!, patch ?? {});
      }, BACKGROUND_CONTEXT);
      ids.push(admitted.work_id);
    }
    return ids;
  } finally {
    await opened.close();
  }
}
