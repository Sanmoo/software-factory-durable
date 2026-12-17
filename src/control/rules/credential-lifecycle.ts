import type { BuilderGrant, RevocationResult } from '../../contracts/index.js';
import type { CredentialGrantRecord, CredentialWithdrawal, ExecutionPorts } from '../types.js';
import { codeOf, quietly } from './effect-failures.js';

// The credential lifecycle of ONE active Execution: its initial issuance, the renewals before expiry, the withdrawal that revokes every
// known grant once, and the stop of renewal. Everything that touches the world is an injected function; no I/O, clock or timer of its own.

/** The largest delay a timer accepts. */
const maxTimer = 2147483647;
/** A known grant: the initial one or the renewal of that sequence. */
type GrantRef = 'initial' | number;
type RenewalUpdate = Partial<CredentialGrantRecord & { delivery: 'delivered' | 'failed' | 'not-delivered' }>;

export type CredentialEffects = {
  /** A new grant for the activity; a failure throws a coded error, `outcome: 'known-rejected'` when the issuer refused it. */
  issue(): Promise<BuilderGrant>;
  revoke(grant: BuilderGrant): Promise<RevocationResult>;
  deliver: ExecutionPorts['workers']['deliver'];
  /** The durable renewal intent, after revalidating that the activity is still authorized. */
  beginRenewal(): Promise<{ kind: 'begun'; sequence: number } | { kind: 'refused'; reasons: string[] }>;
  /** `active` while the lifecycle is not withdrawn. */
  recordRenewal(sequence: number, update: RenewalUpdate): Promise<'active' | 'withdrawn' | 'stale'>;
  stopRenewal(code: string): Promise<unknown>;
  /** The durable withdrawal commit; the first reason is kept. */
  withdraw(reason: CredentialWithdrawal): Promise<unknown>;
  recordRevocationIntent(ref: GrantRef): Promise<unknown>;
  recordRevocation(ref: GrantRef, result: RevocationResult): Promise<unknown>;
  recordWorkerNotice(notice: string): Promise<unknown>;
  /** The calendar's now and the instant of an ISO timestamp, in milliseconds. */
  now(): number;
  ms(instant: string): number;
  /** Waits `ms` and rejects when `signal` aborts. */
  sleep(ms: number, signal: AbortSignal): Promise<void>;
};

/**
 * Credential lifecycle of ONE active Execution, held in the memory of its execution task only. Renewal is a NEW
 * `issue` after the durable revalidation commit, delivered to the worker before expires_at (`marginMs` before it); the wait for it is a
 * deadline inside the Execution's existing task (no scheduler/broker). Withdrawal stops new deliveries/renewals and makes ONE revocation
 * attempt per known grant; outcomes are recorded distinctly and never claim cessation. `stopping`: the owner stop of the Execution.
 */
export function credentialLifecycle({ effects, marginMs, stopping }: { effects: CredentialEffects; marginMs: number; stopping: AbortSignal }) {
  const known: { ref: GrantRef; grant: BuilderGrant; revoked: boolean }[] = [];
  const withdrawn = new AbortController();
  let current: BuilderGrant | undefined;
  let worker: string | undefined;
  let issuing: Promise<unknown> | undefined;
  let renewing: Promise<boolean> | undefined;
  let withdrawing: Promise<void> | undefined;
  let renewal = true;
  const notify = async (to: string) => {
    const result = await effects
      .deliver(to, { kind: 'withdraw-credential' })
      .catch(() => ({ status: 'failure' as const, code: 'CREDENTIAL_WITHDRAWAL_UNCERTAIN' }));
    await quietly(effects.recordWorkerNotice(result.status === 'failure' ? result.code : result.status));
  };
  const revoke = async (entry: (typeof known)[number]) => {
    if (entry.revoked) return;
    entry.revoked = true; // one attempt per grant; never repeated automatically
    // Durable intent BEFORE the request: a crash meanwhile is later reported as attempted with unknown outcome, not as a lost value.
    await quietly(effects.recordRevocationIntent(entry.ref));
    const result = await effects
      .revoke(entry.grant)
      .catch(() => ({ kind: 'unknown' as const, code: 'REVOCATION_CALL_FAILED', nextStep: 'Revocation call failed; outcome unknown.' }));
    await quietly(effects.recordRevocation(entry.ref, result));
  };
  const stop = async (code: string) => {
    renewal = false;
    await quietly(effects.stopRenewal(code));
  };
  /** The renewed grant, or undefined once its failed issuance was recorded and renewal stopped. */
  async function issueRenewal(sequence: number): Promise<BuilderGrant | undefined> {
    try {
      return await effects.issue();
    } catch (error) {
      const code = codeOf(error, 'CREDENTIAL_ISSUANCE_FAILED');
      await quietly(effects.recordRenewal(sequence, { outcome: (error as { outcome?: string }).outcome === 'known-rejected' ? 'failed' : 'unknown', code }));
      await stop(code);
      return undefined;
    }
  }
  /** Whether the issued renewal reached the worker; one that did not is revoked. */
  async function deliverRenewal(entry: (typeof known)[number] & { ref: number }): Promise<boolean> {
    const recorded = await effects.recordRenewal(entry.ref, { outcome: 'issued', metadata: entry.grant.metadata }).catch(() => 'stale' as const);
    if (recorded !== 'active' || withdrawn.signal.aborted || !worker) {
      await quietly(effects.recordRenewal(entry.ref, { delivery: 'not-delivered' }));
      await revoke(entry);
      return false;
    }
    const delivered = await effects
      .deliver(worker, { kind: 'credential', credential: entry.grant.delivery })
      .catch(() => ({ status: 'failure' as const, code: 'CREDENTIAL_DELIVERY_UNCERTAIN' }));
    if (delivered.status !== 'delivered') {
      await quietly(effects.recordRenewal(entry.ref, { delivery: 'failed' }));
      await revoke(entry);
      await stop('code' in delivered ? delivered.code : 'CREDENTIAL_DELIVERY_FAILED');
      return false;
    }
    await quietly(effects.recordRenewal(entry.ref, { delivery: 'delivered' }));
    return true;
  }
  /** Whether the delivered grant can be renewed again before its expiry. */
  async function renewable(grant: BuilderGrant): Promise<boolean> {
    const expiry = effects.ms(grant.metadata.expiresAt);
    if (!Number.isFinite(expiry)) {
      await stop('GRANT_EXPIRY_INVALID');
      return false;
    }
    // A renewal that is already due again would loop: renewal stops, visibly, instead of hammering the issuer.
    if (expiry - marginMs <= effects.now()) {
      await stop('GRANT_LIFETIME_BELOW_RENEWAL_MARGIN');
      return false;
    }
    return true;
  }
  async function renew(): Promise<boolean> {
    const begun = await effects.beginRenewal();
    if (begun.kind !== 'begun') {
      if (!withdrawn.signal.aborted) await stop(`RENEWAL_REFUSED_${begun.reasons[0]}`);
      return false;
    }
    // A withdrawal or owner stop that began while the intent was committed: nothing is issued.
    if (withdrawn.signal.aborted || stopping.aborted) {
      await quietly(effects.recordRenewal(begun.sequence, { outcome: 'not-attempted', code: 'CREDENTIALS_WITHDRAWN' }));
      return false;
    }
    const grant = await issueRenewal(begun.sequence);
    if (!grant) return false;
    const entry = { ref: begun.sequence, grant, revoked: false };
    known.push(entry); // known BEFORE any await: a concurrent withdrawal revokes it
    if (!(await deliverRenewal(entry))) return false;
    current = grant;
    return renewable(grant);
  }

  return {
    get withdrawn() {
      return withdrawn.signal.aborted;
    },
    /** The grant in force (the same-boot publication activation is launched with it; never after a withdrawal). */
    get current() {
      return withdrawn.signal.aborted ? undefined : current;
    },
    /** Initial issuance, visible to a concurrent withdrawal while in flight (its grant is then revoked, never delivered). */
    async issueInitial(): Promise<BuilderGrant> {
      const pending = effects.issue().then(grant => {
        known.push({ ref: 'initial', grant, revoked: false });
        current = grant;
        return grant;
      });
      issuing = pending.catch(() => {
        // The issuance failure reaches the caller of `issueInitial`; a withdrawal only waits for it to settle.
      });
      return pending;
    },
    /** The live recipient, set once the Builder was activated. A withdrawal that already ran reaches it immediately. */
    async attach(name: string) {
      worker = name;
      if (withdrawing) {
        await withdrawing;
        await notify(name);
      }
    },
    /** Waits for `done` while renewing the current grant before its expiry, as long as the activity stays authorized. */
    async renewWhile<T>(done: Promise<T>): Promise<T> {
      const finished = new AbortController();
      void done.then(
        () => finished.abort(),
        () => finished.abort(),
      );
      const signal = AbortSignal.any([finished.signal, withdrawn.signal, stopping]);
      while (renewal && !signal.aborted && current) {
        const expiry = effects.ms(current.metadata.expiresAt);
        if (!Number.isFinite(expiry)) {
          await stop('GRANT_EXPIRY_INVALID');
          break;
        }
        const wait = Math.min(maxTimer, Math.max(0, expiry - marginMs - effects.now()));
        try {
          await effects.sleep(wait, signal);
        } catch {
          break;
        }
        renewing = renew();
        const continued = await renewing.catch(() => false);
        renewing = undefined;
        if (!continued) break;
      }
      return done;
    },
    /** Withdraws the activity's credentials once (first reason kept) and tries to revoke every known grant exactly once. */
    withdraw(reason: CredentialWithdrawal, options: { notifyWorker: boolean }) {
      return (withdrawing ??= (async () => {
        withdrawn.abort(); // also ends renewal: its wait and its loop watch this signal
        await quietly(effects.withdraw(reason));
        await issuing;
        await renewing?.catch(() => {
          // A renewal records its own outcome; the withdrawal only waits for it to settle.
        });
        // New commands of a still-running Builder lose the credential before the revocation attempts.
        if (options.notifyWorker && worker) await notify(worker);
        for (const entry of known) await revoke(entry);
      })());
    },
  };
}
