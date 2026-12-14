import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  advance,
  durableChangeOf,
  maskedFailureDetail,
  durablePairAccepted,
  durablePairAfter,
  durableWriteOf,
  durableWriteRequired,
  phaseCode,
  type ExecutionPhase,
} from '../../src/control/rules/execution-phases.js';

// The phase machine of one Execution through its interface: from the current phase and an event, the named transition, the next phase
// and the next action. Every expected step is written out by hand, never computed the way the module does.

const phases: ExecutionPhase[] = ['prepare', 'start', 'revalidate', 'credential', 'activate', 'started', 'review', 'swap', 'publish', 'completed', 'stop'];
const refused = { message: 'PHASE_TRANSITION_REFUSED' };

test('a prepared Execution boots: the phase goes from prepare to start', () => {
  assert.deepEqual(advance('prepare', { kind: 'prepared' }), { transition: 'boot', phase: 'start', action: 'start-boot' });
});

test('a booted Execution revalidates its activation, then issues its credential', () => {
  assert.deepEqual(advance('start', { kind: 'booted' }), { transition: 'revalidate', phase: 'revalidate', action: 'revalidate-activation' });
  assert.deepEqual(advance('revalidate', { kind: 'revalidated' }), {
    transition: 'issue-credential',
    phase: 'credential',
    action: 'issue-credential',
  });
});

test('a confirmed credential opens a new session unless the activation resumes the preserved one (ADR-0016)', () => {
  assert.deepEqual(advance('credential', { kind: 'credential-confirmed', resume: false }), {
    transition: 'open-session',
    phase: 'activate',
    action: 'launch-new-session',
  });
  assert.deepEqual(advance('credential', { kind: 'credential-confirmed', resume: true }), {
    transition: 'resume-preserved-session',
    phase: 'activate',
    action: 'launch-preserved-session',
  });
});

test('a preserved session the Workers refuse falls back to a new session in the same activation', () => {
  assert.deepEqual(advance('activate', { kind: 'session-refused' }), {
    transition: 'fall-back-to-new-session',
    phase: 'activate',
    action: 'launch-new-session',
  });
});

test('an activated Builder waits for the start receipt, then works with or without review rounds', () => {
  assert.deepEqual(advance('activate', { kind: 'activated' }), { transition: 'await-start', phase: 'started', action: 'confirm-start' });
  assert.deepEqual(advance('started', { kind: 'working', review: true }), { transition: 'open-review', phase: 'review', action: 'review-handoffs' });
  assert.deepEqual(advance('started', { kind: 'working', review: false }), {
    transition: 'await-completion',
    phase: 'completed',
    action: 'await-completion',
  });
  assert.deepEqual(advance('review', { kind: 'reviewed' }), { transition: 'end-review', phase: 'completed', action: 'await-completion' });
});

test('a planned boot swap goes back to a new activation of the same session', () => {
  assert.deepEqual(advance('completed', { kind: 'boot-swap' }), { transition: 'swap-boot', phase: 'swap', action: 'swap-boot' });
  assert.deepEqual(advance('swap', { kind: 'working', review: true }), {
    transition: 'reactivate-after-swap',
    phase: 'review',
    action: 'review-handoffs',
  });
  assert.deepEqual(advance('swap', { kind: 'working', review: false }), {
    transition: 'reactivate-after-swap',
    phase: 'completed',
    action: 'await-completion',
  });
});

test('a completed Execution publishes in its boot, then ends by stopping the boot', () => {
  assert.deepEqual(advance('completed', { kind: 'publishing' }), { transition: 'publish-in-boot', phase: 'publish', action: 'publish-in-boot' });
  assert.deepEqual(advance('publish', { kind: 'published' }), { transition: 'end-publication', phase: 'completed', action: 'end-execution' });
  assert.deepEqual(advance('completed', { kind: 'ended' }), { transition: 'stop', phase: 'stop', action: 'stop-boot' });
});

test('a Builder that returned control without a publication in its boot records the end of its work, then stops the boot', () => {
  assert.deepEqual(advance('completed', { kind: 'returned' }), { transition: 'end-work', phase: 'completed', action: 'end-execution' });
  assert.deepEqual(advance('completed', { kind: 'ended' }), { transition: 'stop', phase: 'stop', action: 'stop-boot' });
  assert.throws(() => advance('publish', { kind: 'returned' }), refused);
  assert.throws(() => advance('review', { kind: 'returned' }), refused);
});

test('an owner stop during a boot swap is an administrative stop that keeps the swap phase', () => {
  assert.deepEqual(advance('swap', { kind: 'owner-stop', activated: true }), {
    transition: 'administrative-stop',
    phase: 'swap',
    action: 'administrative-stop',
  });
});

test('an owner stop during the boot, before any activation, stops without consumption and keeps the start phase', () => {
  assert.deepEqual(advance('start', { kind: 'owner-stop', activated: false }), {
    transition: 'stop-before-activation',
    phase: 'start',
    action: 'stop-before-activation',
  });
});

test('an owner stop at the activation phase is administrative even before the Host confirmed the activation', () => {
  assert.deepEqual(advance('activate', { kind: 'owner-stop', activated: false }), {
    transition: 'administrative-stop',
    phase: 'activate',
    action: 'administrative-stop',
  });
});

test('an owner stop after the start and before the review checks the workspace for a Checkpoint before stopping', () => {
  assert.deepEqual(advance('started', { kind: 'owner-stop', activated: true }), {
    transition: 'administrative-stop',
    phase: 'started',
    action: 'administrative-stop',
  });
});

test('the timeout during the preservation gate ends the Execution by timeout and keeps the completed phase', () => {
  assert.deepEqual(advance('completed', { kind: 'interrupted', by: 'timeout' }), { transition: 'timeout', phase: 'completed', action: 'end-by-timeout' });
});

test('a cancellation, a confirmed delivery and an ended environment each end the Execution in the phase it was in', () => {
  assert.deepEqual(advance('review', { kind: 'interrupted', by: 'cancelled' }), { transition: 'cancel', phase: 'review', action: 'end-cancelled' });
  assert.deepEqual(advance('started', { kind: 'interrupted', by: 'delivered' }), { transition: 'deliver', phase: 'started', action: 'end-delivered' });
  assert.deepEqual(advance('swap', { kind: 'interrupted', by: 'environment-ended' }), {
    transition: 'environment-end',
    phase: 'swap',
    action: 'end-environment-ended',
  });
});

test('every phase accepts an owner stop and an interruption', () => {
  for (const phase of phases) {
    assert.equal(advance(phase, { kind: 'owner-stop', activated: true }).phase, phase);
    assert.equal(advance(phase, { kind: 'interrupted', by: 'timeout' }).phase, phase);
  }
});

test('an event the current phase does not accept is refused', () => {
  assert.throws(() => advance('start', { kind: 'prepared' }), refused);
  assert.throws(() => advance('prepare', { kind: 'booted' }), refused);
  assert.throws(() => advance('start', { kind: 'revalidated' }), refused);
  assert.throws(() => advance('revalidate', { kind: 'credential-confirmed', resume: false }), refused);
  assert.throws(() => advance('revalidate', { kind: 'credential-confirmed', resume: true }), refused);
  assert.throws(() => advance('credential', { kind: 'session-refused' }), refused);
  assert.throws(() => advance('credential', { kind: 'activated' }), refused);
  assert.throws(() => advance('activate', { kind: 'working', review: true }), refused);
  assert.throws(() => advance('review', { kind: 'working', review: false }), refused);
  assert.throws(() => advance('started', { kind: 'reviewed' }), refused);
  assert.throws(() => advance('review', { kind: 'boot-swap' }), refused);
  assert.throws(() => advance('review', { kind: 'publishing' }), refused);
  assert.throws(() => advance('completed', { kind: 'published' }), refused);
  assert.throws(() => advance('publish', { kind: 'ended' }), refused);
});

test('the preparation and the boot declare, for the record, the durable pair they write', () => {
  assert.deepEqual(durableChangeOf('prepare', { kind: 'prepared' }), {
    from: { state: 'reserved', phase: 'reserved' },
    to: { state: 'reserved', phase: 'prepared' },
  });
  assert.deepEqual(durableChangeOf('start', { kind: 'booted' }), {
    from: { state: 'reserved', phase: 'prepared' },
    to: { state: 'reserved', phase: 'booted' },
  });
});

test('the confirmation of the activation declares, for the record, the pair it takes and leaves', () => {
  const activation = { from: { state: 'reserved', phase: 'booted' }, to: { state: 'reserved', phase: 'activation-requested' } };
  assert.deepEqual(durableChangeOf('credential', { kind: 'credential-confirmed', resume: false }), activation);
  assert.deepEqual(durableChangeOf('credential', { kind: 'credential-confirmed', resume: true }), activation);
});

test('the confirmation of the start declares, for the record, the pair it takes and leaves', () => {
  assert.deepEqual(durableChangeOf('activate', { kind: 'activated' }), {
    from: { state: 'reserved', phase: 'activation-requested' },
    to: { state: 'started', phase: 'started' },
  });
});

test('the refusal of the preserved session guards the activation pair without changing it', () => {
  const requested = { from: { state: 'reserved', phase: 'activation-requested' }, to: { state: 'reserved', phase: 'activation-requested' } };
  assert.deepEqual(durableChangeOf('activate', { kind: 'session-refused' }), requested);
});

test('an event the phase does not accept writes no durable pair', () => {
  assert.throws(() => durableChangeOf('start', { kind: 'prepared' }), refused);
  assert.throws(() => durableChangeOf('prepare', { kind: 'booted' }), refused);
  assert.throws(() => durableChangeOf('revalidate', { kind: 'booted' }), refused);
  assert.throws(() => durableChangeOf('started', { kind: 'activated' }), refused);
  assert.throws(() => durableChangeOf('credential', { kind: 'activated' }), refused);
  assert.throws(() => durableChangeOf('revalidate', { kind: 'credential-confirmed', resume: false }), refused);
  assert.throws(() => durableChangeOf('credential', { kind: 'session-refused' }), refused);
});

test('a record that changed under the Execution ends it in the phase it was in, with nothing recorded but the observation', () => {
  assert.deepEqual(advance('prepare', { kind: 'stale' }), { transition: 'stale', phase: 'prepare', action: 'end-stale' });
  assert.deepEqual(advance('start', { kind: 'stale' }), { transition: 'stale', phase: 'start', action: 'end-stale' });
  assert.deepEqual(advance('credential', { kind: 'stale' }), { transition: 'stale', phase: 'credential', action: 'end-stale' });
  assert.throws(() => advance('started', { kind: 'stale' }), refused);
});

test('a refusal before the start ends the Execution in the phase it was refused at', () => {
  assert.deepEqual(advance('prepare', { kind: 'refused', sandbox: { status: 'failure', code: 'SANDBOX_REFUSED' } }), {
    transition: 'refuse',
    phase: 'prepare',
    action: 'end-refused',
  });
  assert.deepEqual(advance('start', { kind: 'refused', sandbox: { status: 'indeterminate', code: 'BOOT_UNKNOWN' } }), {
    transition: 'refuse',
    phase: 'start',
    action: 'end-refused',
  });
  assert.deepEqual(advance('revalidate', { kind: 'refused', reasons: ['GLOBAL_PAUSE'] }), { transition: 'refuse', phase: 'revalidate', action: 'end-refused' });
  assert.deepEqual(advance('credential', { kind: 'refused', reasons: ['DEPENDENCIES_BLOCKED'] }), {
    transition: 'refuse',
    phase: 'credential',
    action: 'end-refused',
  });
  assert.throws(() => advance('activate', { kind: 'refused', reasons: ['GLOBAL_PAUSE'] }), refused);
});

test('an insufficient recovery context blocks the Execution at its revalidation', () => {
  assert.deepEqual(advance('revalidate', { kind: 'blocked', reasons: ['PROMPT_TOO_LARGE'] }), {
    transition: 'block',
    phase: 'revalidate',
    action: 'end-blocked',
  });
  assert.throws(() => advance('credential', { kind: 'blocked', reasons: ['PROMPT_TOO_LARGE'] }), refused);
});

test('credentials withdrawn before the activation end the Execution before any Builder is activated', () => {
  assert.deepEqual(advance('credential', { kind: 'withdrawn' }), { transition: 'withdraw', phase: 'credential', action: 'end-withdrawn' });
  assert.deepEqual(advance('activate', { kind: 'withdrawn' }), { transition: 'withdraw', phase: 'activate', action: 'end-withdrawn' });
  assert.throws(() => advance('started', { kind: 'withdrawn' }), refused);
});

test('a start receipt that is not consumable holds the Execution in the started phase', () => {
  assert.deepEqual(advance('started', { kind: 'held', receipt: 'conflict' }), { transition: 'hold', phase: 'started', action: 'end-held' });
  assert.throws(() => advance('activate', { kind: 'held', receipt: 'stale' }), refused);
  assert.throws(() => advance('review', { kind: 'held', receipt: 'already-confirmed' }), refused);
});

test('an end the preservation gate or the boot swap already recorded settles the Execution in the phase it was in', () => {
  assert.deepEqual(advance('review', { kind: 'settled' }), { transition: 'settle', phase: 'review', action: 'end-settled' });
  assert.deepEqual(advance('completed', { kind: 'settled' }), { transition: 'settle', phase: 'completed', action: 'end-settled' });
  assert.deepEqual(advance('swap', { kind: 'settled' }), { transition: 'settle', phase: 'swap', action: 'end-settled' });
  assert.throws(() => advance('started', { kind: 'settled' }), refused);
  assert.throws(() => advance('publish', { kind: 'settled' }), refused);
  assert.throws(() => advance('stop', { kind: 'settled' }), refused);
});

test('what origin showed the preparation blocks the Execution before any boot', () => {
  assert.deepEqual(advance('prepare', { kind: 'blocked', origin: { cause: 'base-absent', branch: 'feature', base: 'Base' } }), {
    transition: 'block',
    phase: 'prepare',
    action: 'end-blocked',
  });
});

test('an end the preparation already recorded settles the Execution before any boot', () => {
  assert.deepEqual(advance('prepare', { kind: 'settled', observed: { outcome: 'origin-rewrite-requeued', reasons: ['ORIGIN_HISTORY_REWRITTEN'] } }), {
    transition: 'settle',
    phase: 'prepare',
    action: 'end-settled',
  });
});

test('an unexpected error holds the Execution from any phase, in the phase it happened in', () => {
  for (const phase of ['prepare', 'start', 'revalidate', 'credential', 'activate', 'started', 'review', 'swap', 'publish', 'completed', 'stop'] as const)
    assert.deepEqual(advance(phase, { kind: 'failed', code: 'BOOM', provenNonStart: false, message: 'boom' }), {
      transition: 'fail',
      phase,
      action: 'hold',
    });
});

test('a failure is held under the name of the phase it happened in', () => {
  assert.equal(phaseCode('prepare', 'SANDBOX_REFUSED'), 'PREPARE_SANDBOX_REFUSED');
  assert.equal(phaseCode('activate', 'UNEXPECTED_FAILURE'), 'ACTIVATE_UNEXPECTED_FAILURE');
});

test('the failure detail masks every known credential format and leaves a text without a token intact', () => {
  const body = 'aB3_'.repeat(12);
  for (const issuer of ['ghp_', 'gho_', 'ghs_', 'github_pat_']) {
    assert.equal(maskedFailureDetail(`boom: ${issuer}${body} (read failed)`), 'boom: *** (read failed)', issuer);
    assert.equal(maskedFailureDetail(`${issuer}${body}`), '***', issuer);
  }
  assert.equal(maskedFailureDetail('boom: Authorization: Bearer abc.def-123 retry'), 'boom: Authorization: Bearer *** retry');
  assert.equal(maskedFailureDetail('boom: Bearer  two-spaces'), 'boom: Bearer ***', 'any space after Bearer is consumed');
  assert.equal(maskedFailureDetail('boom: Bearer'), 'boom: Bearer');
  assert.equal(maskedFailureDetail('boom: Bearer '), 'boom: Bearer ');
  assert.equal(maskedFailureDetail('boom: xBearer abc'), 'boom: xBearer abc', 'Bearer inside a word is not a credential');
  assert.equal(maskedFailureDetail('boom: xghp_abcdef'), 'boom: xghp_abcdef', 'a token glued to a word is not a credential');
  assert.equal(maskedFailureDetail('boom: ghp_abc ghs_def'), 'boom: *** ***', 'every occurrence is masked');
  assert.equal(maskedFailureDetail('plain: nothing to hide'), 'plain: nothing to hide');
});

test('the failure detail is cut at 512 characters after the mask', () => {
  assert.equal(maskedFailureDetail('x'.repeat(600)), 'x'.repeat(512));
  assert.equal(maskedFailureDetail('x'.repeat(512)), 'x'.repeat(512));
  const token = 'ghp_' + 'b'.repeat(100);
  assert.equal(maskedFailureDetail('x'.repeat(500) + ' ' + token), 'x'.repeat(500) + ' ***', 'the token is masked before the cut');
});

test('the end declares the pair it accepts and the pair it leaves: only a started Execution ends', () => {
  assert.deepEqual(durableWriteOf({ kind: 'end' }, { state: 'started', phase: 'started' }), {
    from: { state: 'started', phase: 'started' },
    to: { state: 'ended', phase: 'completed' },
  });
  const others = [
    { state: 'started', phase: 'completed' },
    { state: 'reserved', phase: 'activation-requested' },
    { state: 'reserved', phase: 'booted' },
    { state: 'ended', phase: 'completed' },
    { state: 'held', phase: 'started' },
    { state: 'released', phase: 'prepared' },
  ] as const;
  for (const pair of others) assert.equal(durableWriteOf({ kind: 'end' }, pair), null, `a record ${pair.state}/${pair.phase} never ends`);
});

test('the hold declares the states it accepts and keeps the phase the record holds', () => {
  for (const state of ['reserved', 'started', 'held'] as const) {
    const change = durableWriteOf({ kind: 'hold' }, { state, phase: 'booted' });
    assert.deepEqual(change, { from: { state, phase: 'kept' }, to: { state: 'held', phase: 'kept' } });
    assert.deepEqual(durablePairAfter(change!, { state, phase: 'booted' }), { state: 'held', phase: 'booted' });
  }
  // An Execution that already ended keeps it, in the phase the hold copies to its own record.
  const ended = durableWriteOf({ kind: 'hold' }, { state: 'ended', phase: 'started' });
  assert.deepEqual(durablePairAfter(ended!, { state: 'ended', phase: 'started' }), { state: 'ended', phase: 'started' });
  assert.equal(durableWriteOf({ kind: 'hold' }, { state: 'released', phase: 'booted' }), null);
});

test('the release before the start declares the reservation it releases and keeps its phase', () => {
  const change = durableWriteOf({ kind: 'release-before-start' }, { state: 'reserved', phase: 'prepared' });
  assert.deepEqual(change, { from: { state: 'reserved', phase: 'kept' }, to: { state: 'released', phase: 'kept' } });
  assert.deepEqual(durablePairAfter(change!, { state: 'reserved', phase: 'prepared' }), { state: 'released', phase: 'prepared' });
  const others = [
    { state: 'started', phase: 'started' },
    { state: 'held', phase: 'booted' },
    { state: 'ended', phase: 'completed' },
    { state: 'released', phase: 'booted' },
  ] as const;
  for (const pair of others) assert.equal(durableWriteOf({ kind: 'release-before-start' }, pair), null);
});

test('a side accepts the state it names and the phase it names, or every phase it keeps', () => {
  assert.equal(durablePairAccepted({ state: 'started', phase: 'started' }, { state: 'started', phase: 'started' }), true);
  assert.equal(durablePairAccepted({ state: 'started', phase: 'started' }, { state: 'started', phase: 'completed' }), false);
  assert.equal(durablePairAccepted({ state: 'reserved', phase: 'kept' }, { state: 'reserved', phase: 'booted' }), true);
  assert.equal(durablePairAccepted({ state: 'reserved', phase: 'kept' }, { state: 'released', phase: 'booted' }), false);
});

test('the cessation leaves the ended record stopped, whatever phase it carries', () => {
  for (const phase of ['completed', 'activation-requested', 'stopped'] as const) {
    const change = durableWriteRequired({ kind: 'cessation-release' }, { state: 'ended', phase });
    assert.deepEqual(change, { from: { state: 'ended', phase: 'kept' }, to: { state: 'ended', phase: 'stopped' } });
    assert.deepEqual(durablePairAfter(change, { state: 'ended', phase }), { state: 'ended', phase: 'stopped' });
  }
  // The confirmed cessation the boot reconciliation shares with the live release writes the same pair.
  assert.deepEqual(durableWriteRequired({ kind: 'cessation-confirmed' }, { state: 'ended', phase: 'completed' }), {
    from: { state: 'ended', phase: 'kept' },
    to: { state: 'ended', phase: 'stopped' },
  });
});

test('the Recovery writes the state of an interrupted Execution and keeps the phase the record carries', () => {
  const kept = (kind: 'recovery-held' | 'recovery-released' | 'recovery-ended', from: 'reserved' | 'started' | 'held' | 'ended', to: string) => {
    const change = durableWriteRequired({ kind }, { state: from, phase: 'activation-requested' });
    assert.deepEqual(change, { from: { state: from, phase: 'kept' }, to: { state: to, phase: 'kept' } });
    assert.deepEqual(durablePairAfter(change, { state: from, phase: 'activation-requested' }), { state: to, phase: 'activation-requested' });
  };
  kept('recovery-held', 'reserved', 'held');
  kept('recovery-held', 'started', 'held');
  kept('recovery-released', 'reserved', 'released');
  kept('recovery-released', 'held', 'released');
  kept('recovery-released', 'ended', 'released');
  kept('recovery-ended', 'reserved', 'ended');
  kept('recovery-ended', 'held', 'ended');
  kept('recovery-ended', 'started', 'ended');
  // The end whose cessation the host confirmed is stopped, whatever phase it carries.
  const stopped = durableWriteRequired({ kind: 'recovery-stopped' }, { state: 'ended', phase: 'activation-requested' });
  assert.deepEqual(stopped, { from: { state: 'ended', phase: 'kept' }, to: { state: 'ended', phase: 'stopped' } });
});

test('a record outside the pair a write of the cessation or of the Recovery accepts is refused, never left stale', () => {
  const unexpected = { message: 'DURABLE_PAIR_UNEXPECTED' };
  // A running Execution is not the ended record the cessation writes, and the table answers `stale` for it.
  assert.equal(durableWriteOf({ kind: 'cessation-release' }, { state: 'started', phase: 'started' }), null);
  assert.throws(() => durableWriteRequired({ kind: 'cessation-release' }, { state: 'started', phase: 'started' }), unexpected);
  assert.throws(() => durableWriteRequired({ kind: 'cessation-confirmed' }, { state: 'released', phase: 'booted' }), unexpected);
  // The Recovery never holds a finished nor a released Execution, and never releases one that started.
  assert.throws(() => durableWriteRequired({ kind: 'recovery-held' }, { state: 'ended', phase: 'completed' }), unexpected);
  assert.throws(() => durableWriteRequired({ kind: 'recovery-held' }, { state: 'released', phase: 'booted' }), unexpected);
  assert.throws(() => durableWriteRequired({ kind: 'recovery-released' }, { state: 'started', phase: 'started' }), unexpected);
  assert.throws(() => durableWriteRequired({ kind: 'recovery-ended' }, { state: 'released', phase: 'booted' }), unexpected);
  assert.throws(() => durableWriteRequired({ kind: 'recovery-stopped' }, { state: 'started', phase: 'started' }), unexpected);
});

test('the grant of the activation is recorded in the pair of the credential phase, which the write leaves as it is', () => {
  const booted = { state: 'reserved', phase: 'booted' } as const;
  const change = durableWriteOf({ kind: 'credential-issuance' }, booted);
  assert.deepEqual(change, { from: booted, to: booted });
  assert.deepEqual(durablePairAfter(change!, booted), booted);
  assert.equal(durableWriteOf({ kind: 'credential-issuance' }, { state: 'reserved', phase: 'prepared' }), null, 'no grant before the boot');
  assert.equal(durableWriteOf({ kind: 'credential-issuance' }, { state: 'started', phase: 'started' }), null, 'no grant of the activation once started');
});

test('a renewal of the grant is recorded only while the record is the started pair the activity stands for', () => {
  const started = { state: 'started', phase: 'started' } as const;
  const change = durableWriteOf({ kind: 'credential-renewal' }, started);
  assert.deepEqual(change, { from: started, to: started });
  assert.equal(durableWriteOf({ kind: 'credential-renewal' }, { state: 'reserved', phase: 'activation-requested' }), null);
  assert.equal(durableWriteOf({ kind: 'credential-renewal' }, { state: 'held', phase: 'started' }), null);
  assert.equal(durableWriteOf({ kind: 'credential-renewal' }, { state: 'ended', phase: 'completed' }), null);
});

test('the record of a grant already issued is written from the boot on, in the phase the record carries', () => {
  const keeps = (pair: {
    state: 'reserved' | 'started' | 'held' | 'ended' | 'released';
    phase: 'booted' | 'activation-requested' | 'started' | 'completed' | 'stopped';
  }) => {
    const change = durableWriteOf({ kind: 'credential-grant' }, pair);
    assert.deepEqual(durablePairAfter(change!, pair), pair, `a grant is recorded while the record is ${pair.state}/${pair.phase}`);
  };
  keeps({ state: 'reserved', phase: 'booted' });
  keeps({ state: 'reserved', phase: 'activation-requested' });
  keeps({ state: 'started', phase: 'started' });
  keeps({ state: 'held', phase: 'started' });
  keeps({ state: 'ended', phase: 'completed' });
  keeps({ state: 'ended', phase: 'stopped' });
  keeps({ state: 'released', phase: 'booted' });
  assert.equal(durableWriteOf({ kind: 'credential-grant' }, { state: 'reserved', phase: 'reserved' }), null, 'no grant before the boot');
  assert.equal(durableWriteOf({ kind: 'credential-grant' }, { state: 'reserved', phase: 'prepared' }), null);
});
