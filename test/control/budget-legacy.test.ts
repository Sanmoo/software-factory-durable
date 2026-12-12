import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { openControl } from '../../src/control/index.js';
import type { ControlReceipt, ListView } from '../../src/control/types.js';
import { costSpent } from '../../src/control/rules/budget.js';
import { openStore } from '../../src/control/durable/store.js';
import { readWork, works } from '../../src/control/durable/work-record.js';
import { grantBudget, openCorrection, requestOperationalRecovery } from '../../src/control/durable/budget.js';
import { githubDoubles, manualClock, remoteIssue, scope, type Remote } from './doubles.js';
import { untilHolds } from '../runner/budget.js';

// Ticket 19 regression (real Pi Durable + SQLite): a Work admitted BEFORE budgets existed has no budget record; the first budget commit
// creates it. What that commit writes into the new record (a grant, the exhaustion check of a charge) must be persisted in the document.
/** The spend of a Work whose activities this test cannot measure: nothing measurable, never a zero it did not observe. */
const noSpend = async () => costSpent([]);
async function legacyWork(t: { after(fn: () => Promise<void>): void }) {
  const dir = await mkdtemp(join(tmpdir(), 'factory-budget-legacy-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const storagePath = join(dir, 'control.sqlite');
  const remote: Remote = { pulls: {}, issues: [remoteIssue(3)] };
  const github = githubDoubles(remote);
  const time = manualClock();
  const control = await openControl({
    storagePath,
    runtimeInventory: 'empty',
    access: {
      tracker: github.tracker,
      repository: github.repository,
      repositories: [scope],
      sources: [{ tracker: 'github', repository: scope.repository, discover: true }],
    },
    polling: { intervalSeconds: 60, clock: time.clock },
  });
  const stop = new AbortController();
  const running = control.run(stop.signal);
  let work_id: string | undefined;
  await untilHolds(
    'Work admitted',
    async () => {
      work_id = ((await control.inspect({ kind: 'list' })) as ListView).works[0]?.work_id;
      if (!work_id && time.isSleeping()) time.advance();
      return work_id !== undefined;
    },
    5,
  );
  stop.abort();
  await running;
  assert.ok(work_id, 'admitted');
  const store = await openStore(storagePath);
  t.after(() => store.close().catch(() => {}));
  // The legacy shape: no budget record.
  await store.session.commit(async tx => {
    const document = await tx.doc(works, work_id!, null);
    document.work!.budget = null;
  }, BACKGROUND_CONTEXT);
  assert.equal((await readWork(store.session, work_id))!.budget, null);
  return { session: store.session, work_id };
}

test('ticket 19: an explicit grant on a Work without a budget record is persisted (counter and grant history)', async t => {
  const { session, work_id } = await legacyWork(t);
  const receipt = await grantBudget(
    session,
    { request_id: 'g-1', operation: 'grant', work_id, counter: 'corrections', amount: 2, origin: 'local-cli' },
    () => ({ correctionLimit: 1 }),
    noSpend,
  );
  assert.equal((receipt as { outcome: string }).outcome, 'accepted');
  const budget = (await readWork(session, work_id))!.budget!;
  assert.deepEqual([budget.corrections.limit, budget.corrections.granted, budget.grants.map(item => item.request_id)], [1, 2, ['g-1']]);
});

test('ticket 19: the first correction of a Work without a budget record keeps the exhaustion check of the created record', async t => {
  const { session, work_id } = await legacyWork(t);
  assert.equal(await openCorrection(session, work_id, 'r', () => ({ correctionLimit: 0 })), 'opened');
  const work = (await readWork(session, work_id))!;
  assert.deepEqual([work.budget?.corrections.limit, work.queue.pending, work.impediments.map(item => item.code)], [0, true, ['CORRECTION_LIMIT_REACHED']]);
});

test('ticket 19: the first operational recovery of a Work without a budget record persists the created record and its recovery wait', async t => {
  const { session, work_id } = await legacyWork(t);
  assert.equal(await requestOperationalRecovery(session, work_id, 'r', () => ({ recoveryLimit: 0 })), 'requested');
  const work = (await readWork(session, work_id))!;
  assert.deepEqual(
    [work.budget?.recoveries.limit, work.impediments.map(item => item.code), work.pendingRecovery?.reason],
    [0, ['RECOVERY_LIMIT_REACHED'], 'r'],
  );
});

test('a cost grant on a Work without a ceiling creates it from the limit of its admission plus what was granted', async t => {
  const { session, work_id } = await legacyWork(t);
  const spent = costSpent([{ measurement: 'complete', cost: { total: 3.5 } }]);
  const receipt = (await grantBudget(
    session,
    { request_id: 'g-cost', operation: 'grant', work_id, counter: 'cost', amount: 5, origin: 'local-cli' },
    () => ({ costLimitUsd: 25 }),
    async () => spent,
  )) as Extract<ControlReceipt, { operation: 'grant' }>;
  assert.deepEqual(
    [receipt.outcome, receipt.budget, receipt.cost],
    [
      'accepted',
      null,
      { limitUsd: 25, grantedUsd: 5, ceilingUsd: 30, spentUsd: 3.5, availableUsd: 26.5, measurement: 'complete', ceilingWithoutMeasurement: false },
    ],
  );
  const budget = (await readWork(session, work_id))!.budget!;
  assert.deepEqual(
    [budget.cost!.limitUsd, budget.cost!.grantedUsd, budget.cost!.grants.map(item => [item.request_id, item.origin, item.amountUsd, item.spentUsd])],
    [25, 5, [['g-cost', 'local-cli', 5, 3.5]]],
  );
});
