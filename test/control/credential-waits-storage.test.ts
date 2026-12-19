import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { openStore } from './flow-storage.js';
import { admitTicket, initialize } from '../../src/control/durable/admission.js';
import { readCredentialWaits, registerHarnessFailures, registerHarnessSuccess } from '../../src/control/durable/credential-waits.js';
import { installationIn, readInstallation } from '../../src/control/durable/documents.js';
import { guardedChange, readWorks } from '../../src/control/durable/work-record.js';
import { credentialHold, credentialStatuses } from '../../src/control/rules/credential-waits.js';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { ticket } from './doubles.js';

// Real Pi Durable/SQLite: the waits of the credentials of the Installation, their reading from a storage written before them, and their survival.
const A = 'credentials/a.json';
const at = (hour: number) => `2026-12-04T${String(hour).padStart(2, '0')}:00:00.000Z`;

async function store(t: { after(fn: () => Promise<void>): void }) {
  const dir = await mkdtemp(join(tmpdir(), 'factory-credential-waits-'));
  const path = join(dir, 'c.sqlite');
  let opened = await openStore(path);
  t.after(async () => {
    await opened.close().catch(() => undefined);
    await rm(dir, { recursive: true, force: true });
  });
  await initialize(opened.session);
  const reopen = async () => {
    await opened.close();
    opened = await openStore(path);
    return opened.session;
  };
  return { session: () => opened.session, reopen };
}

test('a storage written before the waits of the credentials reads as none waiting, and the format is the same', async t => {
  const { session } = await store(t);
  const installation = await readInstallation(session());
  assert.deepEqual([installation.credentialWaits, installation.storage.format], [undefined, 10]);
  assert.deepEqual(await readCredentialWaits(session(), []), {});
});

test('a Harness wait a Work recorded before the registry still holds its credential after the update, whichever Work carries it', async t => {
  const { session } = await store(t);
  const admitted = await admitTicket(session(), {
    ticket: ticket(1),
    repository: { repository: 'acme/project', repositoryId: 3, base: 'main' },
    observedAt: at(12),
    label: { id: 55, name: 'ready-for-agent' },
    publication: { observedAt: at(12), limitations: [] },
  });
  assert.equal(admitted.kind, 'admitted');
  // The record an earlier release wrote: the wait on the Work, nothing in the Installation.
  await guardedChange(
    session(),
    admitted.work_id,
    () => true,
    work => {
      work.bootDeferral = {
        code: 'WORKER_HARNESS_QUOTA_LIMIT',
        executionId: 'e-0',
        requestedAt: at(12),
        notBefore: at(14),
        waitSeconds: 7200,
        attempt: 0,
        credential: A,
      };
    },
  );
  const waits = await readCredentialWaits(session(), await readWorks(session()));
  assert.deepEqual(
    credentialStatuses(waits, at(13)).map(item => [item.credential, item.state, item.until, item.waits[0]!.source]),
    [[A, 'exhausted', at(14), 'legacy']],
  );
  assert.equal(credentialHold(waits, ['credentials/other.json', A], at(13))?.notBefore, at(14));
  assert.equal(credentialHold(waits, [A], at(14)), null, 'the deadline came');
  assert.equal((await readInstallation(session())).credentialWaits, undefined, 'reading writes nothing');
});

test('the waits registered survive the storage being closed and opened again, and a later failure never shortens them', async t => {
  const { session, reopen } = await store(t);
  await registerHarnessFailures(session(), [
    { executionId: 'e-1', code: 'WORKER_HARNESS_QUOTA_LIMIT', quota: { resetsAt: at(15), credential: A }, at: at(12) },
    { executionId: 'e-1', code: 'WORKER_HARNESS_RATE_LIMIT', quota: { resetsAt: null, credential: A, streak: 0, sdkError: 'overloaded' }, at: at(12) },
  ]);
  const reopened = await reopen();
  await registerHarnessFailures(reopened, [{ executionId: 'e-2', code: 'WORKER_HARNESS_QUOTA_LIMIT', quota: { resetsAt: at(13), credential: A }, at: at(12) }]);
  const stored = (await readInstallation(reopened)).credentialWaits![A]!;
  assert.deepEqual(
    Object.entries(stored.waits).map(([reason, wait]) => [reason, wait!.notBefore]),
    [
      ['quota', at(15)],
      ['unavailable', '2026-12-04T12:01:00.000Z'],
    ],
  );
  assert.equal(stored.streak, 1);
  // A success starts the sequence over and keeps every wait.
  await reopened.commit(async tx => {
    registerHarnessSuccess(await installationIn(tx), [A, 'credentials/never-seen.json'], at(12));
  }, BACKGROUND_CONTEXT);
  const afterSuccess = (await readInstallation(reopened)).credentialWaits!;
  assert.deepEqual([afterSuccess[A]!.streak, Object.keys(afterSuccess[A]!.waits), Object.keys(afterSuccess)], [0, ['quota', 'unavailable'], [A]]);
});
