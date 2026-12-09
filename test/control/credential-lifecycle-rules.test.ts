import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { BuilderGrant, RevocationResult } from '../../src/contracts/index.js';
import { credentialLifecycle, type CredentialEffects } from '../../src/control/rules/credential-lifecycle.js';

// The credential lifecycle of one Execution through its interface, over doubles of every effect: the initial issuance, the renewals
// before expiry, the withdrawal that revokes every known grant once, and the stop of renewal. The log keeps every call in order.

const now = 1_000_000;
const margin = 600_000;
const grantOf = (token: string, expiresAt = now + margin + 60_000): BuilderGrant => ({
  metadata: { expiresAt: String(expiresAt), purpose: 'builder-start' } as BuilderGrant['metadata'],
  delivery: { token },
});
const coded = (code: string, outcome?: string) => Object.assign(new Error(code), outcome ? { outcome } : {});

type World = {
  /** What each issuance answers, in order: a grant, an error it throws, or a promise the test settles. */
  issues: (BuilderGrant | Error | Promise<BuilderGrant>)[];
  begun?: { kind: 'begun'; sequence: number } | { kind: 'refused'; reasons: string[] } | Error;
  /** Every durable record fails but the renewal intent and the record of an issued renewal (whose failure is `stale`). */
  failedRecords?: boolean;
  /** Runs while the renewal intent is being committed. */
  duringBegin?: () => void;
  /** What the record of an issued renewal answers. */
  recorded?: 'active' | 'withdrawn' | 'stale' | Error;
  delivery?: Awaited<ReturnType<CredentialEffects['deliver']>> | Error;
  /** Runs when a credential is delivered to the worker. */
  onDeliver?: () => void;
  revocation?: RevocationResult | Error;
  /** How many renewal waits end on their own; the next one waits for the signal. */
  sleeps?: number;
  stopping?: AbortSignal;
};

function lifecycleOver(world: World) {
  const log: string[] = [];
  const waits: number[] = [];
  const revocations: RevocationResult[] = [];
  let sleeps = world.sleeps ?? 1;
  let sequence = 0;
  const failing = <T>(value: T) => {
    if (world.failedRecords) throw new Error('commit failed');
    return value;
  };
  const effects: CredentialEffects = {
    issue: async () => {
      log.push('issue');
      const next = world.issues.shift();
      if (next instanceof Error) throw next;
      if (!next) throw new Error('no issuance scripted');
      return next;
    },
    revoke: async grant => {
      log.push(`revoke ${grant.delivery.token}`);
      if (world.revocation instanceof Error) throw world.revocation;
      return world.revocation ?? { kind: 'revoked', nextStep: '' };
    },
    deliver: async (worker, directive) => {
      log.push(`deliver ${worker} ${directive.kind === 'credential' ? directive.credential.token : directive.kind}`);
      if (directive.kind === 'credential') world.onDeliver?.();
      if (world.delivery instanceof Error) throw world.delivery;
      return world.delivery ?? { status: 'delivered' };
    },
    beginRenewal: async () => {
      log.push('begin');
      world.duringBegin?.();
      if (world.begun instanceof Error) throw world.begun;
      return world.begun ?? { kind: 'begun', sequence: ++sequence };
    },
    recordRenewal: async (ref, update) => {
      log.push(`renewal ${ref} ${JSON.stringify(update)}`);
      if ('outcome' in update && update.outcome === 'issued') {
        if (world.recorded instanceof Error) throw world.recorded;
        return world.recorded ?? 'active';
      }
      return failing('active');
    },
    stopRenewal: async code => failing(log.push(`stop ${code}`)),
    withdraw: async reason => failing(log.push(`withdraw ${reason}`)),
    recordRevocationIntent: async ref => failing(log.push(`intent ${ref}`)),
    recordRevocation: async (ref, result) =>
      failing(revocations.push(result) && log.push(`revocation ${ref} ${result.kind}${result.code ? ` ${result.code}` : ''}`)),
    recordWorkerNotice: async notice => failing(log.push(`notice ${notice}`)),
    now: () => now,
    ms: instant => Number(instant),
    sleep: (ms, signal) => {
      waits.push(ms);
      if (sleeps-- > 0) return Promise.resolve();
      return new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true }));
    },
  };
  const lifecycle = credentialLifecycle({ effects, marginMs: margin, stopping: world.stopping ?? new AbortController().signal });
  return { lifecycle, log, waits, revocations };
}
/** Starts the lifecycle with `initial` delivered to worker `w`. */
async function started(world: World, initial = grantOf('t0')) {
  world.issues.unshift(initial);
  const over = lifecycleOver(world);
  await over.lifecycle.issueInitial();
  await over.lifecycle.attach('w');
  over.log.length = 0;
  return over;
}
const never = new Promise<never>(() => {});

test('the initial issuance is the grant in force until a withdrawal, which revokes it once after recording its intent', async () => {
  const { lifecycle, log } = lifecycleOver({ issues: [grantOf('t0')] });
  const grant = await lifecycle.issueInitial();
  assert.equal(lifecycle.current, grant);
  assert.equal(lifecycle.withdrawn, false);
  await lifecycle.withdraw('ended', { notifyWorker: true });
  await lifecycle.withdraw('cancelled', { notifyWorker: true });
  assert.equal(lifecycle.current, undefined);
  assert.equal(lifecycle.withdrawn, true);
  // No worker attached: nobody to notify. The second withdrawal is the first one.
  assert.deepEqual(log, ['issue', 'withdraw ended', 'intent initial', 'revoke t0', 'revocation initial revoked']);
});

test('a failed initial issuance rejects with its error and leaves nothing to revoke', async () => {
  const { lifecycle, log } = lifecycleOver({ issues: [coded('ISSUER_DOWN')] });
  await assert.rejects(lifecycle.issueInitial(), /ISSUER_DOWN/);
  assert.equal(lifecycle.current, undefined);
  await lifecycle.withdraw('refused', { notifyWorker: false });
  assert.deepEqual(log, ['issue', 'withdraw refused']);
});

test('a withdrawal while the initial issuance is in flight waits for it and revokes the grant it brings', async () => {
  let resolve!: (grant: BuilderGrant) => void;
  const { lifecycle, log } = lifecycleOver({ issues: [new Promise<BuilderGrant>(done => (resolve = done))] });
  const issuing = lifecycle.issueInitial();
  const withdrawing = lifecycle.withdraw('owner-stopped', { notifyWorker: true });
  await Promise.resolve();
  assert.deepEqual(log, ['issue', 'withdraw owner-stopped']);
  resolve(grantOf('t0'));
  await issuing;
  await withdrawing;
  assert.equal(lifecycle.current, undefined);
  assert.deepEqual(log, ['issue', 'withdraw owner-stopped', 'intent initial', 'revoke t0', 'revocation initial revoked']);
});

test('a withdrawal notifies the attached worker before revoking, and records what the delivery answered', async () => {
  const { lifecycle, log } = await started({ issues: [], delivery: { status: 'withdrawn' } });
  await lifecycle.withdraw('external-wait', { notifyWorker: true });
  assert.deepEqual(log, [
    'withdraw external-wait',
    'deliver w withdraw-credential',
    'notice withdrawn',
    'intent initial',
    'revoke t0',
    'revocation initial revoked',
  ]);
});

test('a withdrawal that does not notify the worker only revokes', async () => {
  const { lifecycle, log } = await started({ issues: [] });
  await lifecycle.withdraw('ended', { notifyWorker: false });
  assert.deepEqual(log, ['withdraw ended', 'intent initial', 'revoke t0', 'revocation initial revoked']);
});

test('a failed notice is recorded under its code, and an unanswered one as uncertain', async () => {
  const refused = await started({ issues: [], delivery: { status: 'failure', code: 'CHANNEL_CLOSED' } });
  await refused.lifecycle.withdraw('held', { notifyWorker: true });
  assert.ok(refused.log.includes('notice CHANNEL_CLOSED'));
  const thrown = await started({ issues: [], delivery: new Error('boom') });
  await thrown.lifecycle.withdraw('held', { notifyWorker: true });
  assert.ok(thrown.log.includes('notice CREDENTIAL_WITHDRAWAL_UNCERTAIN'));
});

test('a revocation call that fails is recorded as an unknown outcome, never retried', async () => {
  const { lifecycle, log, revocations } = await started({ issues: [], revocation: new Error('network') });
  await lifecycle.withdraw('ended', { notifyWorker: false });
  await lifecycle.withdraw('ended', { notifyWorker: false });
  assert.deepEqual(log, ['withdraw ended', 'intent initial', 'revoke t0', 'revocation initial unknown REVOCATION_CALL_FAILED']);
  assert.deepEqual(revocations, [{ kind: 'unknown', code: 'REVOCATION_CALL_FAILED', nextStep: 'Revocation call failed; outcome unknown.' }]);
});

test('a worker attached after a withdrawal is notified once that withdrawal ends', async () => {
  const { lifecycle, log } = lifecycleOver({ issues: [grantOf('t0')] });
  await lifecycle.issueInitial();
  await lifecycle.withdraw('refused', { notifyWorker: false });
  log.length = 0;
  await lifecycle.attach('w');
  assert.deepEqual(log, ['deliver w withdraw-credential', 'notice delivered']);
});

test('a worker attached with no withdrawal is not notified', async () => {
  const { lifecycle, log } = lifecycleOver({ issues: [grantOf('t0')] });
  await lifecycle.issueInitial();
  await lifecycle.attach('w');
  assert.deepEqual(log, ['issue']);
});

test('a renewal waits until the margin before expiry, then issues, records and delivers the new grant, which comes into force', async () => {
  const renewed = grantOf('t1', now + margin + 120_000);
  const { lifecycle, log, waits } = await started({ issues: [renewed], sleeps: 1 });
  void lifecycle.renewWhile(never);
  await settle();
  assert.equal(lifecycle.current, renewed);
  // The second wait is for the renewed grant; it lasts until the Execution ends.
  assert.deepEqual(waits, [60_000, 120_000]);
  assert.deepEqual(log, [
    'begin',
    'issue',
    `renewal 1 {"outcome":"issued","metadata":${JSON.stringify(renewed.metadata)}}`,
    'deliver w t1',
    'renewal 1 {"delivery":"delivered"}',
  ]);
});

test('renewal ends with the activity: the wait is cut and what it waited for is returned', async () => {
  let finish!: (value: string) => void;
  const { lifecycle, log, waits } = await started({ issues: [], sleeps: 0 });
  const done = lifecycle.renewWhile(new Promise<string>(resolve => (finish = resolve)));
  finish('ended');
  assert.equal(await done, 'ended');
  assert.deepEqual(waits, [60_000]);
  assert.deepEqual(log, []);
});

test('a rejected activity also ends renewal, and its rejection is returned', async () => {
  const { lifecycle } = await started({ issues: [], sleeps: 0 });
  await assert.rejects(lifecycle.renewWhile(Promise.reject(new Error('worker failed'))), /worker failed/);
});

test('renewal does not wait when the owner is already stopping, nor once withdrawn', async () => {
  const owner = new AbortController();
  owner.abort();
  const stopped = await started({ issues: [], stopping: owner.signal });
  assert.equal(await stopped.lifecycle.renewWhile(Promise.resolve('x')), 'x');
  assert.deepEqual(stopped.waits, []);
  const withdrawn = await started({ issues: [] });
  await withdrawn.lifecycle.withdraw('ended', { notifyWorker: false });
  assert.equal(await withdrawn.lifecycle.renewWhile(Promise.resolve('x')), 'x');
  assert.deepEqual(withdrawn.waits, []);
});

test('a wait never exceeds the largest timer, and a grant already inside the margin is renewed at once', async () => {
  const far = await started({ issues: [], sleeps: 0 }, grantOf('t0', now + margin + 2 ** 40));
  void far.lifecycle.renewWhile(never);
  await settle();
  assert.deepEqual(far.waits, [2147483647]);
  const due = await started({ issues: [], sleeps: 0 }, grantOf('t0', now));
  void due.lifecycle.renewWhile(never);
  await settle();
  assert.deepEqual(due.waits, [0]);
});

test('a refused renewal stops renewal under the first reason the revalidation gave, and issues nothing', async () => {
  const { lifecycle, log } = await started({ issues: [], begun: { kind: 'refused', reasons: ['WORK_NOT_OPEN', 'RENEWAL_STOPPED'] } });
  assert.equal(await lifecycle.renewWhile(settled('x')), 'x');
  assert.deepEqual(log, ['begin', 'stop RENEWAL_REFUSED_WORK_NOT_OPEN']);
  assert.equal(lifecycle.withdrawn, false);
});

test('a renewal refused because a withdrawal began meanwhile does not stop renewal again', async () => {
  const world: World = { issues: [], begun: { kind: 'refused', reasons: ['CREDENTIALS_WITHDRAWN'] } };
  const { lifecycle, log } = await started(world);
  world.duringBegin = () => void lifecycle.withdraw('cancelled', { notifyWorker: false });
  await lifecycle.renewWhile(settled('x'));
  await lifecycle.withdraw('cancelled', { notifyWorker: false });
  assert.deepEqual(log, ['begin', 'withdraw cancelled', 'intent initial', 'revoke t0', 'revocation initial revoked']);
});

test('a renewal intent committed while the owner was stopping is recorded as not attempted, and nothing is issued', async () => {
  const owner = new AbortController();
  const { lifecycle, log } = await started({ issues: [], stopping: owner.signal, duringBegin: () => owner.abort() });
  await lifecycle.renewWhile(settled('x'));
  assert.deepEqual(log, ['begin', 'renewal 1 {"outcome":"not-attempted","code":"CREDENTIALS_WITHDRAWN"}']);
});

test('a renewal intent committed while a withdrawal began is recorded as not attempted, and nothing is issued', async () => {
  const world: World = { issues: [] };
  const { lifecycle, log } = await started(world);
  world.duringBegin = () => void lifecycle.withdraw('held', { notifyWorker: false });
  await lifecycle.renewWhile(settled('x'));
  assert.deepEqual(log.slice(0, 3), ['begin', 'withdraw held', 'renewal 1 {"outcome":"not-attempted","code":"CREDENTIALS_WITHDRAWN"}']);
  assert.ok(!log.includes('issue'));
});

test('a renewal whose issuer refuses it is recorded as failed and stops renewal under its code; an unknown failure is unknown', async () => {
  const refused = await started({ issues: [coded('ISSUER_REFUSED', 'known-rejected')] });
  await refused.lifecycle.renewWhile(settled('x'));
  assert.deepEqual(refused.log, ['begin', 'issue', 'renewal 1 {"outcome":"failed","code":"ISSUER_REFUSED"}', 'stop ISSUER_REFUSED']);
  // Only a message that is a code is one; anything else is the fallback.
  for (const message of ['fail: ISSUER_DOWN', 'ISSUER_DOWN: fail']) {
    const uncoded = await started({ issues: [coded(message, 'known-rejected')] });
    await uncoded.lifecycle.renewWhile(settled('x'));
    assert.equal(uncoded.log.at(-1), 'stop CREDENTIAL_ISSUANCE_FAILED');
  }
  const unknown = await started({ issues: [new Error('socket hang up')] });
  await unknown.lifecycle.renewWhile(settled('x'));
  assert.deepEqual(unknown.log, ['begin', 'issue', 'renewal 1 {"outcome":"unknown","code":"CREDENTIAL_ISSUANCE_FAILED"}', 'stop CREDENTIAL_ISSUANCE_FAILED']);
});

test('a withdrawal concurrent with a renewal in flight revokes the renewed grant and never delivers it', async () => {
  let resolve!: (grant: BuilderGrant) => void;
  const { lifecycle, log } = await started({ issues: [new Promise<BuilderGrant>(done => (resolve = done))], recorded: 'withdrawn' });
  void lifecycle.renewWhile(never);
  await settle();
  assert.deepEqual(log, ['begin', 'issue']);
  const withdrawing = lifecycle.withdraw('cancelled', { notifyWorker: true });
  await settle();
  resolve(grantOf('t1'));
  await withdrawing;
  assert.equal(lifecycle.current, undefined);
  const issued = log.findIndex(entry => entry.startsWith('renewal 1 {"outcome":"issued"'));
  assert.deepEqual(log.slice(issued + 1), [
    'renewal 1 {"delivery":"not-delivered"}',
    'intent 1',
    'revoke t1',
    'revocation 1 revoked',
    'deliver w withdraw-credential',
    'notice delivered',
    'intent initial',
    'revoke t0',
    'revocation initial revoked',
  ]);
  assert.deepEqual(log.slice(0, 3), ['begin', 'issue', 'withdraw cancelled']);
  assert.ok(!log.includes('deliver w t1'));
});

test('a renewed grant is not delivered when its record is stale or failed, and is revoked', async () => {
  for (const recorded of ['stale' as const, new Error('commit failed')]) {
    const { lifecycle, log } = await started({ issues: [grantOf('t1')], recorded, sleeps: 5 });
    await lifecycle.renewWhile(settled('x'));
    // Renewal ends there: no second intent.
    assert.deepEqual(log, ['begin', 'issue', log[2], 'renewal 1 {"delivery":"not-delivered"}', 'intent 1', 'revoke t1', 'revocation 1 revoked']);
    assert.notEqual(lifecycle.current?.delivery.token, 't1');
  }
});

test('a renewed grant with no worker attached is not delivered, and is revoked', async () => {
  const over = lifecycleOver({ issues: [grantOf('t0'), grantOf('t1')] });
  await over.lifecycle.issueInitial();
  over.log.length = 0;
  await over.lifecycle.renewWhile(settled('x'));
  assert.deepEqual(over.log.slice(3), ['renewal 1 {"delivery":"not-delivered"}', 'intent 1', 'revoke t1', 'revocation 1 revoked']);
});

test('a renewed grant the worker did not receive is revoked and stops renewal under the delivery code', async () => {
  const failed = await started({ issues: [grantOf('t1')], delivery: { status: 'failure', code: 'CHANNEL_CLOSED' } });
  await failed.lifecycle.renewWhile(settled('x'));
  assert.deepEqual(failed.log.slice(3), [
    'deliver w t1',
    'renewal 1 {"delivery":"failed"}',
    'intent 1',
    'revoke t1',
    'revocation 1 revoked',
    'stop CHANNEL_CLOSED',
  ]);
  assert.equal(failed.lifecycle.current?.delivery.token, 't0');
  const thrown = await started({ issues: [grantOf('t1')], delivery: new Error('boom') });
  await thrown.lifecycle.renewWhile(settled('x'));
  assert.equal(thrown.log.at(-1), 'stop CREDENTIAL_DELIVERY_UNCERTAIN');
  const withdrawn = await started({ issues: [grantOf('t1')], delivery: { status: 'withdrawn' } });
  await withdrawn.lifecycle.renewWhile(settled('x'));
  assert.equal(withdrawn.log.at(-1), 'stop CREDENTIAL_DELIVERY_FAILED');
});

test('a delivered grant whose expiry cannot be read, or that is already due again, stops renewal', async () => {
  const invalid = await started({ issues: [grantOf('t1', Number.NaN)], sleeps: 5 });
  await invalid.lifecycle.renewWhile(settled('x'));
  assert.equal(invalid.lifecycle.current?.delivery.token, 't1');
  assert.deepEqual(invalid.log.slice(-2), ['renewal 1 {"delivery":"delivered"}', 'stop GRANT_EXPIRY_INVALID']);
  const due = await started({ issues: [grantOf('t1', now + margin)], sleeps: 5 });
  await due.lifecycle.renewWhile(settled('x'));
  assert.deepEqual(due.log.slice(-2), ['renewal 1 {"delivery":"delivered"}', 'stop GRANT_LIFETIME_BELOW_RENEWAL_MARGIN']);
  assert.equal(due.log.filter(entry => entry === 'begin').length, 1);
});

test('a grant in force whose expiry cannot be read stops renewal before any wait', async () => {
  const { lifecycle, log, waits } = await started({ issues: [] }, grantOf('t0', Number.NaN));
  await lifecycle.renewWhile(settled('x'));
  assert.deepEqual(log, ['stop GRANT_EXPIRY_INVALID']);
  assert.deepEqual(waits, []);
});

test('once renewal stopped, a later renewWhile neither waits nor renews', async () => {
  const { lifecycle, log, waits } = await started({ issues: [], begun: { kind: 'refused', reasons: ['RENEWAL_STOPPED'] } });
  await lifecycle.renewWhile(settled('x'));
  await lifecycle.renewWhile(settled('y'));
  assert.deepEqual(waits, [60_000]);
  assert.deepEqual(log, ['begin', 'stop RENEWAL_REFUSED_RENEWAL_STOPPED']);
});

test('a revalidation that throws ends renewal without stopping it', async () => {
  const { lifecycle, log } = await started({ issues: [], begun: new Error('store failed'), sleeps: 5 });
  await lifecycle.renewWhile(settled('x'));
  assert.deepEqual(log, ['begin']);
});

test('a delivered renewal is a known grant: a later withdrawal revokes it with the initial one', async () => {
  const { lifecycle, log } = await started({ issues: [grantOf('t1', now + margin + 120_000)] });
  void lifecycle.renewWhile(never);
  await settle();
  log.length = 0;
  await lifecycle.withdraw('ended', { notifyWorker: false });
  assert.deepEqual(log, ['withdraw ended', 'intent initial', 'revoke t0', 'revocation initial revoked', 'intent 1', 'revoke t1', 'revocation 1 revoked']);
});

test('a delivered grant whose expiry cannot be read stops renewal even when the activity ended meanwhile', async () => {
  let finish!: (value: string) => void;
  const world: World = { issues: [grantOf('t1', Number.NaN)], onDeliver: () => finish('ended') };
  const { lifecycle, log } = await started(world);
  assert.equal(await lifecycle.renewWhile(new Promise<string>(resolve => (finish = resolve))), 'ended');
  assert.equal(log.at(-1), 'stop GRANT_EXPIRY_INVALID');
});

test('a durable record that fails never interrupts the lifecycle', async () => {
  const { lifecycle, log } = await started({ issues: [grantOf('t1')], delivery: { status: 'failure', code: 'CHANNEL_CLOSED' } });
  await lifecycle.renewWhile(settled('x'));
  const failed = await started({ issues: [grantOf('t1')], delivery: { status: 'failure', code: 'CHANNEL_CLOSED' }, failedRecords: true });
  await failed.lifecycle.renewWhile(settled('x'));
  await failed.lifecycle.withdraw('ended', { notifyWorker: true });
  await lifecycle.withdraw('ended', { notifyWorker: true });
  // The same steps, in the same order, whether their records succeed or fail.
  assert.deepEqual(failed.log, log);
});

/** Lets every pending effect run. */
const settle = () => new Promise(resolve => setImmediate(resolve));
/** An activity that ends only after the renewal loop had its turn. */
const settled = <T>(value: T) => new Promise<T>(resolve => setImmediate(() => setImmediate(() => resolve(value))));
