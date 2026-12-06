import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
// The durable store and the refusals module are used directly: what a polling round records, and how much of it is kept, shows nowhere on
// the controller's public surface.
import { readRefusals, recordRefusals } from '../../src/control/durable/refusals.js';
import { openStore } from '../../src/control/durable/store.js';
import type { CandidateView } from '../../src/control/types.js';
import { ticket } from './doubles.js';

/** The view of a round that held the Ticket because these pull requests claim it. */
const refused = (number: number, pulls: number[], repository = 'acme/project'): CandidateView => ({
  ticket: ticket(number, repository === 'acme/project' ? {} : { repository, repositoryId: 4 }),
  observedAt: '2026-11-14T00:00:00.000Z',
  outcome: 'held',
  holds: [
    {
      code: 'FOREIGN_PULL_REQUEST',
      nextStep: 'Close the pull requests that claim the Ticket.',
      pullRequests: pulls.map(pull => ({
        pullRequestId: 9000 + pull,
        number: pull,
        url: `https://github.com/acme/project/pull/${pull}`,
        state: 'open' as const,
        merged: false,
        association: ['closing-reference'],
      })),
    },
  ],
});
const round = (views: CandidateView[], repository = 'acme/project') => ({ repository, label: 'ready-for-agent', views });

async function withStore(t: { after(fn: () => Promise<void>): void }, use: (session: Awaited<ReturnType<typeof openStore>>['session']) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), 'factory-refusals-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = await openStore(join(dir, 'control.sqlite'));
  try {
    await use(store.session);
  } finally {
    await store.close();
  }
}

test('concurrent rounds that refuse one Ticket record one refusal, and the Ticket is owed one Notice', async t => {
  await withStore(t, async session => {
    await Promise.all(Array.from({ length: 25 }, () => recordRefusals(session, round([refused(1, [41])]))));
    const records = await readRefusals(session);
    assert.deepEqual(
      records.map(record => [record.ticket.number, record.notices.length, record.notices[0]?.publication.state]),
      [[1, 1, 'intended']],
    );
  });
});

test('the refusals kept stay bounded: the last five Notices of a Ticket, and a hundred Tickets once their refusals ended', async t => {
  await withStore(t, async session => {
    // Each set of claiming pull requests is another reason: seven reasons in turn, the Ticket keeps the last five Notices.
    for (const pull of [41, 42, 43, 44, 45, 46, 47]) await recordRefusals(session, round([refused(1, [pull])]));
    const [first] = await readRefusals(session);
    assert.deepEqual(
      first!.notices.map(notice => notice.key),
      [43, 44, 45, 46, 47].map(pull => `FOREIGN_PULL_REQUEST:${pull}`),
    );
    // A refusal that stands is never dropped, however many there are; one that ended leaves once more than a hundred Tickets are kept.
    const numbers = Array.from({ length: 105 }, (_, index) => index + 2);
    await recordRefusals(session, round([refused(1, [47]), ...numbers.map(number => refused(number, [100 + number]))]));
    assert.equal((await readRefusals(session)).length, 106);
    await recordRefusals(session, round([]));
    assert.equal((await readRefusals(session)).length, 100);
  });
});

test('a round that listed one repository ends only the refusals of that repository', async t => {
  await withStore(t, async session => {
    const standing = async () =>
      (await readRefusals(session))
        .filter(record => record.current)
        .map(record => record.ticket.repository)
        .sort();
    await recordRefusals(session, round([refused(1, [41])]));
    await recordRefusals(session, round([refused(1, [42], 'acme/other')], 'acme/other'));
    assert.deepEqual(await standing(), ['acme/other', 'acme/project'], 'a round of one repository leaves the refusals of the other');
    await recordRefusals(session, round([]));
    assert.deepEqual(await standing(), ['acme/other'], 'a round that lists no Ticket ends the refusals of its own repository');
  });
});
