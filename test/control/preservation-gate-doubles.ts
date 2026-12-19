import type { CheckpointOutcome, PreservationObservation } from '../../src/contracts/index.js';
import type { AcceptedMergeMethods, OriginObservation } from '../../src/control/types.js';
import type { OriginComparison } from '../../src/control/rules/boot-notice.js';
import type { PushActivity } from '../../src/control/rules/publication.js';
import {
  preservationGate,
  type GateCorrected,
  type GateCorrection,
  type GateEffects,
  type GateOriginRead,
  type OwnRange,
  type TipFacts,
} from '../../src/control/rules/preservation-gate.js';

// The preservation gate over doubles of every effect, with no I/O: what the guest shows at each check, what Control's reads of
// `origin` answer, and a log of every call the gate made to its world.

export const head = 'a'.repeat(40),
  other = 'b'.repeat(40);
export const branch = 'factory/3-x',
  base = 'stack-base',
  remote = 'https://github.com/acme/project.git';
export const app = { login: 'factory-app[bot]', id: 42 };
export const guest = (patch: Partial<Extract<PreservationObservation, { status: 'observed' }>> = {}): PreservationObservation => ({
  status: 'observed',
  head,
  branch,
  modified: 0,
  untracked: 0,
  stashes: 0,
  remote: { state: 'present', sha: head },
  ...patch,
});
export const tip = (sha: string): OriginObservation => ({ state: 'present', sha });
export const pushed = (after: string, actor: { login: string; id: number } | null, before = '0'.repeat(40)) => ({
  before,
  after,
  type: 'push',
  actor,
  at: 't',
});
export const activityOf = (entries: ReturnType<typeof pushed>[], truncated = false): PushActivity => ({ state: 'complete', entries, truncated });
export const compared = (from: string, to: string, behindBy: number): OriginComparison => ({
  state: 'complete',
  from,
  to,
  behindBy,
  truncated: false,
  commits: [],
});

type Read = Parameters<GateEffects<string>['readOrigin']>[0];
export type GateWorld = {
  /** What the guest shows, one per check; the last one stays. */
  observations: PreservationObservation[];
  /** What Control's own reads of the Work branch answer, one per read; the last one stays. */
  origins?: OriginObservation[];
  /** Control's comparison of a commit with the branch tip, by the commit compared. */
  comparisons?: Record<string, OriginComparison>;
  /** The push activity a read that asks for it brings. */
  activity?: PushActivity | undefined;
  facts?: Partial<Omit<TipFacts, 'activity'>>;
  /** The merge methods the repository accepts; unknown when absent. */
  methods?: AcceptedMergeMethods;
  /** The merge and automatic checkpoint commits of the Work's own range over its base; none when absent. */
  range?: OwnRange;
  /** The heads the Work verified or published; none when absent. */
  verified?: string[];
  /** Whether a capture of the Execution already went back to the Builder for its merge commit. */
  handoffRefused?: boolean;
  grant?: string | null;
  pullRequest?: boolean;
  /** How a correction ends; it completes with the session unchanged when absent. */
  correct?: (request: GateCorrection<string>) => Partial<GateCorrected>;
  /** The record of the nth check (from 1) answers `stale`. */
  staleCheck?: number;
  /** The record of the nth check (from 1) fails. */
  failedCheck?: number;
  /** The record of a correction's invocation answers `stale`. */
  staleInvocation?: boolean;
  /** How the Factory's checkpoint ends; it is not made when absent. */
  checkpoint?: CheckpointOutcome;
  /** The records of the checkpoint and of the check after it fail. */
  failedRecords?: boolean;
  /** A Publication Execution; an ordinary one when absent. */
  publication?: boolean;
  /** Whether the repository lets the Factory change workflows (`workflows` of its configuration); true when absent. */
  workflows?: boolean;
};

/** The gate of one Execution over `world`, and the log of its calls. */
export function gateOver(world: GateWorld) {
  const log = {
    observed: 0,
    facts: 0,
    methods: 0,
    ranges: [] as string[],
    reads: [] as Read[],
    compares: [] as [string, string][],
    checks: [] as Parameters<GateEffects<string>['recordCheck']>[0][],
    corrections: [] as Parameters<GateEffects<string>['recordCorrection']>[0][],
    /** Each correction launched, with its prompt written for the push the gate allows it (an ordinary Execution's). */
    launched: [] as (Omit<GateCorrection<string>, 'prompt'> & { prompt: string })[],
    checkpoints: [] as Parameters<GateEffects<string>['checkpoint']>[0][],
    checkpointRecords: [] as CheckpointOutcome[],
    sleeps: [] as number[],
    waits: 0,
    stops: 0,
    events: [] as [string, string[]][],
    activities: [] as string[],
  };
  const next = <T>(list: T[], index: number) => list[Math.min(index, list.length - 1)]!;
  let ids = 0;
  const readOrigin = async (read: Read): Promise<GateOriginRead> => {
    log.reads.push(read);
    const origin = next(world.origins ?? [tip(head)], log.reads.length - 1);
    const comparison = read.compareFrom ? (world.comparisons?.[read.compareFrom] ?? null) : null;
    return { origin, comparison, activity: read.activity ? world.activity : undefined };
  };
  const effects: GateEffects<string> = {
    observe: async () => next(world.observations, log.observed++),
    readOrigin,
    compare: async (from, over) => {
      log.compares.push([from, over]);
      return world.comparisons?.[from] ?? null;
    },
    tipFacts: async () => {
      log.facts += 1;
      return { human: [], preserved: [], app, ...world.facts };
    },
    mergeMethods: async () => {
      log.methods += 1;
      return world.methods ?? { state: 'unknown', code: 'MERGE_METHODS_NOT_READ', nextStep: 'read the pull request again' };
    },
    verifiedHeads: async () => world.verified ?? [],
    handoffRefused: async () => world.handoffRefused ?? false,
    ownRange: async commit => {
      log.ranges.push(commit);
      return world.range ?? { merges: { state: 'complete', commits: [] }, checkpoints: { state: 'complete', commits: [] } };
    },
    recordCheck: async check => {
      log.checks.push(check);
      if ((world.failedRecords && check.checkpoint !== undefined) || log.checks.length === world.failedCheck) throw new Error('storage failed');
      return log.checks.length === world.staleCheck ? 'stale' : 'recorded';
    },
    recordCorrection: async correction => {
      log.corrections.push(correction);
      return world.staleInvocation && !correction.status ? 'stale' : 'recorded';
    },
    grant: () => (world.grant === undefined ? 'grant' : world.grant),
    pullRequest: async () => world.pullRequest ?? false,
    checkpoint: async request => {
      log.checkpoints.push(request);
      return world.checkpoint ?? { status: 'unavailable', code: 'CHECKPOINT_NOT_MADE' };
    },
    recordCheckpoint: async outcome => {
      log.checkpointRecords.push(outcome);
      if (world.failedRecords) throw new Error('storage failed');
      return 'recorded';
    },
    correct: async request => {
      log.launched.push({ ...request, prompt: request.prompt(request.pushPolicy) });
      return { status: 'completed', code: null, session: request.session, ...world.correct?.(request) };
    },
    sleep: async ms => {
      log.sleeps.push(ms);
    },
    wait: promise => {
      log.waits += 1;
      return promise;
    },
    checkStop: () => {
      log.stops += 1;
    },
    id: () => `invocation-${++ids}`,
    activity: async event => {
      log.activities.push(event);
    },
    observed: (event, detail) => {
      log.events.push([event, detail]);
    },
  };
  return { log, gate: preservationGate({ branch, base, remote, effects, publication: world.publication ?? false, workflows: world.workflows ?? true }) };
}

/** The decision of one check of what the guest shows, with Control's own read of `origin` answering `origin`, as the single check records it. */
export async function decide(observation: PreservationObservation, origin: OriginObservation = tip(head), world: Partial<GateWorld> = {}) {
  const { log, gate } = gateOver({ observations: [observation], origins: [origin], ...world });
  await gate.checkOnce('boot-end');
  return log.checks[0]!.decision;
}
