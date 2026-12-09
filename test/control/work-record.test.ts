import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { openStore } from '../../src/control/durable/store.js';
import { admitTicket, initialize, recordDependencies } from '../../src/control/durable/admission.js';
import { admitExecution } from '../../src/control/durable/execution.js';
import { ticketKey } from '../../src/control/rules/admission.js';
import {
  allOf,
  createWork,
  currentExecution,
  currentOfTicket,
  guardedChange,
  loadWork,
  openCurrentWork,
  readWork,
  readTicketIndex,
  reconcilableWork,
  retireWork,
  ticketIndex,
  ticketIndexIn,
  workExists,
  works,
  type WorkRecord,
} from '../../src/control/durable/work-record.js';
import { ticket } from './doubles.js';

// Invariants of the guarded change, proven once here against the real Pi Durable/SQLite store.
async function store(t: { after(fn: () => Promise<void>): void }) {
  const dir = await mkdtemp(join(tmpdir(), 'factory-work-record-'));
  const opened = await openStore(join(dir, 'c.sqlite'));
  t.after(async () => {
    await opened.close();
    await rm(dir, { recursive: true, force: true });
  });
  await initialize(opened.session);
  const admit = async (number: number) => {
    const result = await admitTicket(opened.session, {
      ticket: ticket(number),
      repository: { repository: 'acme/project', repositoryId: 3, base: 'main' },
      observedAt: new Date().toISOString(),
      label: { id: 55, name: 'ready-for-agent' },
      publication: { observedAt: new Date().toISOString(), limitations: [] },
    });
    assert.equal(result.kind, 'admitted');
    return result.work_id;
  };
  return { session: opened.session, admit };
}

/** Reserves an Execution of the Work through Admitir Execução and returns its id. */
async function reserve(session: Awaited<ReturnType<typeof store>>['session'], work_id: string) {
  const at = new Date().toISOString();
  await recordDependencies(session, work_id, {
    evaluationId: 'ev-d1',
    attemptId: 'd1',
    source: 'github-rest',
    observedAt: at,
    evaluatedAt: at,
    access: [],
    completeness: 'complete',
    conclusion: 'satisfied',
    blockers: [],
    reasons: [],
    limitations: [],
  });
  const reserved = await admitExecution(session, {
    work_id,
    attemptId: 'd1',
    adapters: [{ adapter: 'test', capacity: 1 }],
    authorizationObservedAt: 'now',
    request: { ticket: 'https://github.com/acme/project/issues/1', repository: 'acme/project', base: 'main', branch: 'factory/1-x', policies: {} },
  });
  assert.ok(reserved.kind === 'reserved');
  return reserved.execution.executionId;
}

// The change under test records its note on the Work's branch, so what was written is read back through the record's own interface.
const mark = (note: string) => (work: { branch: string | null }) => {
  work.branch = note;
  return note;
};
/** Seeds the Work's result and which Work its Ticket's current one is: states whose own flows are proven elsewhere. */
async function seed(session: Awaited<ReturnType<typeof store>>['session'], work_id: string, facts: { result: WorkRecord['result']; current: string }) {
  await session.commit(async tx => {
    const work = (await tx.doc(works, work_id, null)).work!;
    work.result = facts.result;
    (await tx.doc(ticketIndex)).tickets[ticketKey(work.ticket)]!.current = facts.current;
  }, BACKGROUND_CONTEXT);
}
const branchOf = async (session: Awaited<ReturnType<typeof store>>['session'], work_id: string) => (await readWork(session, work_id))?.branch;

test('a change on a Work that does not exist is stale and writes nothing', async t => {
  const { session } = await store(t);
  let called = false;
  assert.equal(
    await guardedChange(session, 'missing-work', workExists, () => {
      called = true;
      return 'changed';
    }),
    'stale',
  );
  assert.equal(called, false);
  assert.equal(await readWork(session, 'missing-work'), undefined);
});

test('a change that passes is recorded in the same commit and returns its value', async t => {
  const { session, admit } = await store(t);
  const work_id = await admit(1);
  assert.equal(await guardedChange(session, work_id, workExists, mark('one')), 'one');
  assert.equal(await branchOf(session, work_id), 'one');
});

test('only the current Execution of the Work passes: another executionId is stale and writes nothing', async t => {
  const { session, admit } = await store(t);
  const work_id = await admit(1);
  assert.equal(await guardedChange(session, work_id, currentExecution('another-execution'), mark('no Execution yet')), 'stale');
  const executionId = await reserve(session, work_id);
  const reserved = await branchOf(session, work_id);
  assert.equal(await guardedChange(session, work_id, currentExecution('another-execution'), mark('old')), 'stale');
  assert.equal(await branchOf(session, work_id), reserved);
  assert.equal(await guardedChange(session, work_id, currentExecution(executionId), mark('current')), 'current');
  assert.equal(await branchOf(session, work_id), 'current');
});

test('only the current Work of its Ticket, while open, passes: a replaced or ended Work is stale and writes nothing', async t => {
  const { session, admit } = await store(t);
  const work_id = await admit(1);
  for (const [result, current] of [
    ['open', 'another-work'],
    ['cancelled', work_id],
    ['closed-unmerged', work_id],
    ['delivered', work_id],
  ] as const) {
    await seed(session, work_id, { result, current });
    assert.equal(await guardedChange(session, work_id, openCurrentWork, mark(`${result} ${current}`)), 'stale', `${result} ${current}`);
  }
  assert.equal(await branchOf(session, work_id), null);
  await seed(session, work_id, { result: 'open', current: work_id });
  assert.equal(await guardedChange(session, work_id, openCurrentWork, mark('open current')), 'open current');
  assert.equal(await branchOf(session, work_id), 'open current');
});

test('the current Work of its Ticket passes whatever its result; a replaced one is stale', async t => {
  const { session, admit } = await store(t);
  const work_id = await admit(1);
  await seed(session, work_id, { result: 'closed-unmerged', current: work_id });
  assert.equal(await guardedChange(session, work_id, currentOfTicket, mark('current')), 'current');
  await seed(session, work_id, { result: 'open', current: 'another-work' });
  assert.equal(await guardedChange(session, work_id, currentOfTicket, mark('replaced')), 'stale');
  assert.equal(await branchOf(session, work_id), 'current');
});

test('reconciliation also passes a Work cancelled (even when replaced) or closed without merge, never a delivered or replaced one', async t => {
  const { session, admit } = await store(t);
  const work_id = await admit(1);
  for (const [result, current, expected] of [
    ['open', 'another-work', 'stale'],
    ['closed-unmerged', 'another-work', 'stale'],
    ['delivered', work_id, 'stale'],
    ['open', work_id, 'passed'],
    ['closed-unmerged', work_id, 'passed'],
    ['cancelled', work_id, 'passed'],
    ['cancelled', 'another-work', 'passed'],
  ] as const) {
    await seed(session, work_id, { result, current });
    const before = await branchOf(session, work_id);
    const outcome = await guardedChange(session, work_id, reconcilableWork, mark(`${result} ${current}`));
    assert.equal(outcome === 'stale' ? 'stale' : 'passed', expected, `${result} ${current}`);
    assert.equal(await branchOf(session, work_id), expected === 'stale' ? before : `${result} ${current}`);
  }
});

test('a failing domain predicate combined with a general one is stale and writes nothing', async t => {
  const { session, admit } = await store(t);
  const work_id = await admit(1);
  const executionId = await reserve(session, work_id);
  const reserved = await branchOf(session, work_id);
  assert.equal(
    await guardedChange(
      session,
      work_id,
      allOf(currentExecution(executionId), () => false),
      mark('refused'),
    ),
    'stale',
  );
  assert.equal(
    await guardedChange(
      session,
      work_id,
      allOf(currentExecution('another-execution'), () => true),
      mark('old'),
    ),
    'stale',
  );
  assert.equal(await branchOf(session, work_id), reserved);
  assert.equal(
    await guardedChange(
      session,
      work_id,
      allOf(currentExecution(executionId), work => work.result === 'open'),
      mark('both'),
    ),
    'both',
  );
  assert.equal(await branchOf(session, work_id), 'both');
});

test('a command that already opened its commit loads the Work there: missing is null, and its change is recorded with the commit', async t => {
  const { session, admit } = await store(t);
  const work_id = await admit(1);
  assert.equal(await session.commit(async tx => loadWork(tx, 'missing-work'), BACKGROUND_CONTEXT), null);
  await session.commit(async tx => {
    mark('in the command')((await loadWork(tx, work_id))!);
  }, BACKGROUND_CONTEXT);
  assert.equal(await branchOf(session, work_id), 'in the command');
});

test('a commit over more than one Work reads, creates and retires Works and the Ticket index through the record', async t => {
  const { session, admit } = await store(t);
  const work_id = await admit(1);
  const copy = 'copy-of-' + work_id;
  await session.commit(async tx => {
    const work = (await loadWork(tx, work_id))!;
    work.branch = 'read in the commit';
    await createWork(tx, { ...JSON.parse(JSON.stringify(work)), work_id: copy });
    (await ticketIndexIn(tx)).order.push(copy);
  }, BACKGROUND_CONTEXT);
  assert.equal(await branchOf(session, work_id), 'read in the commit');
  assert.equal((await readWork(session, copy))?.work_id, copy);
  assert.deepEqual((await readTicketIndex(session))?.order, [work_id, copy]);
  await assert.rejects(
    session.commit(async tx => createWork(tx, (await loadWork(tx, copy))!), BACKGROUND_CONTEXT),
    /WORK_IDENTITY_COLLISION/,
  );
  await session.commit(async tx => {
    await retireWork(tx, copy);
    const index = await ticketIndexIn(tx);
    index.order = index.order.filter(id => id !== copy);
  }, BACKGROUND_CONTEXT);
  assert.equal(await readWork(session, copy), undefined);
  assert.equal(await session.commit(async tx => loadWork(tx, copy), BACKGROUND_CONTEXT), null);
});
