// The pure rules of the Retro: which Works a Retro may take at all (eligible), which of the ones it may take are difficult, the order and the
// fixed ceiling of what one Retro hands to the Retrospector, and what a Retro settles when nothing is investigated. Every fact of a Work
// arrives by parameter; the clock, the storage and the agent are the callers'.

import type { RetroWorkState } from './retro-result.js';

/** The two Retro outputs of the definition, with the defaults of an absent block: both on. */
export const retroOutputs = (settings: { repository?: boolean; factory?: boolean } | undefined) => ({
  repository: settings?.repository ?? true,
  factory: settings?.factory ?? true,
});

/** Whether at least one Retro output is on: with both off no repository has a Retro, and neither the schedule nor `retro run` takes one. */
export const retroEnabled = (outputs: { repository: boolean; factory: boolean }) => outputs.repository || outputs.factory;

/** A signal that makes a Work difficult, as the operator reads it in `factory retro <id>`. */
export const retroSignals = [
  'correction',
  'loss',
  'recovery',
  'question',
  'budget-exhausted',
  'preservation-gate-refused',
  'description-gate-refused',
  'human-commit',
  'cancelled',
] as const;
export type RetroSignal = (typeof retroSignals)[number];

/**
 * What one Work tells a Retro, taken from its record alone: how it ended, whether its details still exist, whether a completed Retro
 * already passed it, the count behind each signal and the cost it spent (the tie-break of the order).
 */
export type RetroWorkFacts = {
  work_id: string;
  /** How the Work's Ticket is shown (`#12`, `PAG-1`). */
  ticket: string;
  result: 'open' | 'cancelled' | 'closed-unmerged' | 'delivered';
  /** Its logs and sessions still exist: the retention or an explicit cleanup did not remove them. */
  details: boolean;
  /** A completed Retro already passed it. */
  passed: boolean;
  corrections: number;
  losses: number;
  /** The Executions the Factory started alone after a failure: a Recovery, not every earlier Execution of the Work. */
  recoveries: number;
  questions: number;
  budgetExhausted: boolean;
  preservationGateRefusals: number;
  descriptionGateRefusals: number;
  humanCommits: number;
  /** What the Work spent, in dollars of the SDK's estimate: the tie-break between Works with the same number of signals. */
  costUsd: number;
};

/** The fixed ceiling of Works one Retro hands to the Retrospector. */
export const difficultWorksCeiling = 20;

/**
 * Whether a Work of a recorded result passes (leaves the Retro queue): `investigated` and `addressed` pass; `not-reached` stays eligible
 * for the next Retro.
 */
export function retroWorkPasses(state: RetroWorkState): boolean {
  return state === 'investigated' || state === 'addressed';
}

/** The signals this Work carries, in the order the operator reads them; a Work without one is not difficult. */
export function difficultWorkSignals(work: RetroWorkFacts): RetroSignal[] {
  return retroSignals.filter(signal => holdsSignal(work, signal));
}

function holdsSignal(work: RetroWorkFacts, signal: RetroSignal): boolean {
  switch (signal) {
    case 'correction':
      return work.corrections > 0;
    case 'loss':
      return work.losses > 0;
    case 'recovery':
      return work.recoveries > 0;
    case 'question':
      return work.questions > 0;
    case 'budget-exhausted':
      return work.budgetExhausted;
    case 'preservation-gate-refused':
      return work.preservationGateRefusals > 0;
    case 'description-gate-refused':
      return work.descriptionGateRefusals > 0;
    case 'human-commit':
      return work.humanCommits > 0;
    case 'cancelled':
      return work.result === 'cancelled';
  }
}

/**
 * Whether a Retro may take this Work at all: it ended (Delivered or Cancelled), its details still exist and no completed Retro passed it yet.
 */
export function retroEligible(work: RetroWorkFacts): boolean {
  const ended = work.result === 'delivered' || work.result === 'cancelled';
  return ended && work.details && !work.passed;
}

/** The signals of the Work when it is a difficult one; none when a Retro would simply pass it. */
const difficultOf = (work: RetroWorkFacts) => (retroEligible(work) ? difficultWorkSignals(work) : []);

/**
 * The difficult Works of a repository, in the order the Retrospector receives them: the most signals first, then the costlier, then the Work
 * identity, so the same Works are always chosen in the same order; never more than {@link difficultWorksCeiling}.
 */
export function difficultWorks(works: readonly RetroWorkFacts[]): RetroWorkFacts[] {
  return works
    .flatMap(work => {
      const signals = difficultOf(work);
      return signals.length ? [{ work, signals }] : [];
    })
    .sort((a, b) => b.signals.length - a.signals.length || b.work.costUsd - a.work.costUsd || a.work.work_id.localeCompare(b.work.work_id))
    .slice(0, difficultWorksCeiling)
    .map(item => item.work);
}

/** What a Retro settles when it leaves the queue: the Works it hands over (or none) and the Works it already passes. */
export type RetroSettlement = {
  /** `investigating`: the Retrospector is launched with the chosen Works; `completed`: nothing is investigated. */
  state: 'investigating' | 'completed';
  chosen: RetroWorkFacts[];
  /** The eligible Works that pass without investigation: only a Retro that chose nothing and completed registers any. */
  passing: string[];
};

/**
 * What a Retro settles over the Works of its repository when it leaves the queue. With a difficult Work it hands the chosen ones (at most the
 * ceiling) to the Retrospector and nothing passes before that investigation ends; without one no agent is launched, and the eligible Works
 * that are not difficult pass at once.
 */
export function retroSettlement(works: readonly RetroWorkFacts[]): RetroSettlement {
  const chosen = difficultWorks(works);
  if (chosen.length) return { state: 'investigating', chosen, passing: [] };
  return {
    state: 'completed',
    chosen: [],
    passing: works.filter(work => retroEligible(work) && difficultWorkSignals(work).length === 0).map(work => work.work_id),
  };
}
