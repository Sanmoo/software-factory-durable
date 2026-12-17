// TEST ONLY: an installation whose storage holds the ended Works a Retro chooses from, recorded as the flows leave them.
import { createHash } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { admitTicket, initialize } from '../../src/control/durable/admission.js';
import { openStore } from './flow-storage.js';
import { works, type WorkRecord } from '../../src/control/durable/work-record.js';
import type { TicketRef } from '../../src/issue-tracker/index.js';
import type { TriageRequest } from '../../src/control/types.js';
import { requestTriage, triageRequests, triageVerdicts } from '../../src/control/durable/triage-requests.js';
import { ticket } from './doubles.js';

/** One seeded Work of a repository (default `acme/project`): its Ticket number (or Jira Card) and the record of the flow it stands for. */
export type SeededWork = {
  number: number;
  repository?: string;
  patch?: Partial<WorkRecord>;
  /** Seed the Work as admitted from a Jira Card of this key (site `site-A`, project `10010`) instead of a GitHub issue `number`. */
  jira?: { key: string; issueId?: string };
};

/** Writes the installation's storage under `root` with one Work per entry, in admission order; returns their identities. */
export async function seedRetroWorks(root: string, seeded: readonly SeededWork[]): Promise<string[]> {
  await mkdir(join(root, 'data'), { recursive: true, mode: 0o700 });
  const opened = await openStore(join(root, 'data', 'control.sqlite'));
  try {
    await initialize(opened.session);
    const ids: string[] = [];
    for (const { number, repository: name, patch, jira } of seeded) {
      const repository = name ?? 'acme/project';
      const repositoryId = repository === 'acme/project' ? 3 : 4;
      const admitted = await admitTicket(
        opened.session,
        jira
          ? {
              ticket: {
                tracker: 'jira',
                siteId: 'site-A',
                issueId: jira.issueId ?? String(81000 + number),
                key: jira.key,
                url: `https://equipe.atlassian.net/browse/${jira.key}`,
              },
              repository: { repository, repositoryId, base: 'main' },
              observedAt: 'now',
              authorization: {
                source: 'jira-rest',
                basis: {
                  sourceConfigured: true,
                  siteId: 'site-A',
                  projectId: '10010',
                  label: { name: 'factory-ready' },
                  route: { componentIds: ['10022'], repository },
                },
              },
            }
          : {
              ticket: ticket(number, { repository, repositoryId, url: `https://github.com/${repository}/issues/${number}` }),
              repository: { repository, repositoryId, base: 'main' },
              observedAt: 'now',
              label: { id: 55, name: 'ready-for-agent' },
              publication: { observedAt: 'now', limitations: [] },
            },
      );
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

/**
 * Records one Triage request of `number` with a Verdict text, as the Triage investigation leaves it, in the storage under `root`: the
 * memory of a Retro reads the text of the Parecer from it. The text is removed when the request's details are cleaned.
 */
export async function seedRetroVerdict(root: string, number: number, text: string, repository = 'acme/project'): Promise<void> {
  return seedVerdictFor(
    root,
    ticket(number, { repository, url: `https://github.com/${repository}/issues/${number}` }),
    { tracker: 'github', repository },
    text,
  );
}
/** The same Verdict record for a Jira Card of `key` (site `site-A`, project `10010`): the memory of a Jira source reads its text. */
export async function seedJiraRetroVerdict(root: string, key: string, text: string): Promise<void> {
  const issueId = String(81000 + Number(key.split('-').at(-1) ?? 0));
  return seedVerdictFor(
    root,
    { tracker: 'jira', siteId: 'site-A', issueId, key, url: `https://equipe.atlassian.net/browse/${key}` },
    { tracker: 'jira', siteId: 'site-A', projectId: '10010' },
    text,
  );
}
async function seedVerdictFor(root: string, ticketRef: TicketRef, source: TriageRequest['source'], text: string): Promise<void> {
  const opened = await openStore(join(root, 'data', 'control.sqlite'));
  try {
    await initialize(opened.session);
    const requested = await requestTriage(opened.session, {
      ticket: ticketRef,
      source,
      after: null,
      authorization: { label: 'needs-triage', observedAt: 'now', application: null },
    });
    if (requested.kind !== 'requested') throw new Error('TRIAGE_REQUEST_NOT_CREATED');
    const id = requested.request.triage_request_id;
    await opened.session.commit(async tx => {
      const request = (await tx.doc(triageRequests, id, null)).request!;
      request.verdict = {
        outcome: 'ready-for-human',
        category: 'enhancement',
        component: null,
        attempt: 'seed-1',
        recordedAt: 'now',
        textSha256: createHash('sha256').update(text).digest('hex'),
        textBytes: Buffer.byteLength(text),
      };
      (await tx.doc(triageVerdicts, id, null)).verdict = { triage_request_id: id, text };
    }, BACKGROUND_CONTEXT);
  } finally {
    await opened.close();
  }
}
