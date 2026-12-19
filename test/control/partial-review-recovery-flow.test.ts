import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openControl } from './flow-storage.js';
import type { Control, AdapterExecutionPorts, ControlStatus, ExecutionView, ListView, ReviewerView, WorkView } from '../../src/control/types.js';
import { pendingReviewerReservations, settleReviewerReservations } from '../../src/control/durable/review-recovery.js';
import type { WorkRecord } from '../../src/control/durable/work-record.js';
import type {
  CheckpointOutcome,
  PreservationObservation,
  ProposalHandoff,
  ProposalIdentity,
  ReviewOpinion,
  UsageQueryResult,
} from '../../src/contracts/index.js';
import type { BuilderDirective, HandoffEvent, Invocation, OpinionObservation } from '../../src/workers/index.js';
import { lambdaSandbox, comment, foreignPull, githubDoubles, manualClock, remoteIssue, scope, type Remote, writtenContext } from './doubles.js';
import { until } from '../runner/budget.js';

// Flow level (S): real Control + Pi Durable + temporary SQLite. Doubled: GitHub, clocks, Sandbox lifecycle/identity, Workers (a scripted
// suspended Builder, scripted reviewers per attempt, a scripted Records opinion facet) and credentials. Partial review recovery inside
// the Execution: a failed or lost reviewer is re-obtained alone, the valid opinion is kept. Not evidence of a real VM, worker, model, reviewer, Records discovery or crash.
const summary = (round: number, content: string): ProposalHandoff => ({
  version: 1,
  round,
  index: `/artifacts/review/r${round}/index.json`,
  indexSha256: `${round}${content}`.padEnd(64, '0'),
  head: 'b'.repeat(40),
  branch: 'factory/3-x',
  base: 'a'.repeat(40),
  mergeBase: 'a'.repeat(40),
  counts: { entries: 1, committed: 0, staged: 0, unstaged: 1, untracked: 0, removed: 0 },
  patches: {
    committed: { path: `/artifacts/review/r${round}/committed.patch`, bytes: 0, sha256: 'c'.repeat(64) },
    staged: { path: `/artifacts/review/r${round}/staged.patch`, bytes: 0, sha256: 'c'.repeat(64) },
    unstaged: { path: `/artifacts/review/r${round}/unstaged.patch`, bytes: 4, sha256: 'c'.repeat(64) },
  },
  spec: { version: 'v1', sources: '/artifacts/spec/v1/sources.json', sha256: '1'.repeat(64) },
  instructions: { version: 'v1', sources: '/artifacts/instructions/v1/sources.json', sha256: '2'.repeat(64) },
  changed: ['/workspace/checkout/docs/a.md'],
  changedTruncated: false,
  content: { sha256: content.repeat(64), clean: false, headMatches: false },
});
const capture = (round: number, content: string, closing = false): HandoffEvent => ({
  round,
  status: 'captured',
  summary: summary(round, content),
  ...(closing ? { closing: true as const } : {}),
});
/** Reviewer behaviour of ONE attempt: a verdict, a transient failure, a completion whose opinion is only in Records, or a config refusal. */
type Behaviour =
  | 'clean'
  | 'fail'
  | 'budget'
  | 'invalid'
  | 'credential'
  | 'quota'
  | 'credits'
  | 'rate'
  | 'model'
  | 'lost'
  | 'lost-unreadable'
  | 'config'
  | 'rate-limited'
  | 'unread'
  | 'limited'
  | string[];
type Role = 'standards' | 'spec';

function opinionOf(invocation: Invocation, findings: string[], conclusion?: ReviewOpinion['conclusion'], code: string | null = null): ReviewOpinion {
  const role = invocation.context.role as Role;
  return {
    version: 1,
    role,
    round: invocation.review!.round,
    attempt: invocation.review!.attempt,
    invocationId: invocation.context.invocationId,
    reference: { workId: invocation.context.workId, id: '88888888-2222-4333-8444-555555555555' },
    session: { file: `/sessions/${invocation.context.invocationId}.jsonl`, mode: 'new', from: null, code: null },
    model: { providerId: 'openai', modelId: 'gpt-6-luna' },
    profile: { id: 'p', modelBudget: 'reviewer-v1' },
    input: { handoffIndexSha256: invocation.review!.handoffIndexSha256, required: [...invocation.review!.required], missing: [...invocation.review!.missing] },
    conclusion: conclusion ?? (findings.length ? 'findings' : 'clean'),
    code,
    coverage: conclusion === 'failure' ? null : { scope: 'broad', justification: 'all', examined: [] },
    findings: findings.map(id => ({
      id,
      basis: role === 'spec' ? ('requirement' as const) : ('heuristic' as const),
      reference: 'r',
      location: { path: '/workspace/checkout/docs/a.md' },
      summary: 's',
    })),
    limitations: [],
    hostChecks: { reads: 1, failedReads: [], requiredNotFullyRead: [], downgraded: [] },
    finalMessageSha256: null,
    recordedAt: new Date().toISOString(),
  };
}

/** The window a rate-limited launch is told to wait. */
const rateWindowSeconds = 420;

function doubles(
  world: Remote,
  script: {
    captures: HandoffEvent[];
    /** The captures of the n-th Builder activation (1-based) when a later Execution hands off again; default `captures`. */
    capturesOf?: (activation: number) => HandoffEvent[];
    /** The code the n-th Builder activation (1-based) fails with before handing anything off (absent: it hands off its captures). */
    builderFailure?: (activation: number) => string | undefined;
    behaviour: (role: Role, round: number, attempt: number) => Behaviour;
    /** The Host identity of round N at its k-th observation (default: the capture's content). */ identity?: (round: number, call: number) => string | null;
    /** A retry wait (ms) that never ends before an interruption, or that fails. Other durations (the Execution timer) sleep briefly for real. */
    clock?: { hang?: number; reject?: number };
    /** The reset a reviewer's Harness gives with a `quota` behaviour (one for both roles, or each role's own). */
    quotaResetsAt?: string | ((role: Role) => string);
    /** The wait a reviewer's provider asks for (`Retry-After`) with a `rate` behaviour. */
    retryAfterSeconds?: number;
    /** The 429's provider refusal a `quota` or `rate` behaviour carries. */
    providerRefusal?: { status: number; message: string };
    /** The usage endpoint's answer a `quota` or `rate` behaviour carries. */
    usageQuery?: UsageQueryResult;
    credentials?: Pick<AdapterExecutionPorts, 'builderCredential' | 'reviewerCredentials'>;
    /**
     * The guest workspace the preservation gate observes, and the Factory's checkpoint of it: the Work branch is absent on `origin` until
     * that checkpoint publishes HEAD there. Absent: the double's published gate, a clean guest at the Work branch tip.
     */
    guest?: { head: string; modified?: number; untracked?: number; stashes?: number };
  },
) {
  const directives: BuilderDirective[] = [];
  const resetOf = (role: Role) => (typeof script.quotaResetsAt === 'function' ? script.quotaResetsAt(role) : script.quotaResetsAt!);
  /** The Factory's checkpoints of this world, in order: the grant each ran with, and what it was given to publish. */
  const checkpoints: { credential: { readonly token: string }; branch: string; lease: string | null; published: string | null }[] = [];
  const invocations: Invocation[] = [];
  /** The review contexts the Builder host wrote, in order. */
  const contexts: { round: number; attempt: number; content: string }[] = [];
  const kinds: string[] = [];
  const sleeps: number[] = [];
  let now = 0;
  const timers: (() => void)[] = [];
  const records = new Map<string, ReviewOpinion>();
  const observations = new Map<number, number>();
  /** The captures the Builder activations already handed off: the Host observes the index of whichever round it is asked about. */
  const served: HandoffEvent[] = [];
  const identity = (round: number): ProposalIdentity => {
    const call = (observations.get(round) ?? 0) + 1;
    observations.set(round, call);
    const event = [...script.captures, ...served].find(item => item.round === round);
    const content = script.identity?.(round, call) ?? (event?.status === 'captured' ? (event.summary.content?.sha256 ?? 'x') : 'x');
    return {
      status: 'observed',
      sha256: content.slice(0, 64),
      indexSha256: event?.status === 'captured' ? event.summary.indexSha256 : '',
      entries: 1,
      consistent: true,
      observedAt: new Date().toISOString(),
    };
  };
  const receipt = (invocation: Invocation) => ({
    receipt: { workId: invocation.context.workId, id: '99999999-2222-4333-8444-555555555555' },
    invocation: { executionId: invocation.context.executionId, invocationId: invocation.context.invocationId },
  });
  let delivered: ((directive: BuilderDirective) => void) | undefined;
  const { guest } = script;
  /** The guest's fixed programs as the real ones answer: what the workspace holds, and the checkpoint that publishes HEAD on the Work branch. */
  const guestProgram = guest
    ? {
        async preservationGate(input: { branch: string }): Promise<PreservationObservation> {
          const tip = world.refs?.[input.branch];
          const remote =
            tip === undefined ? { state: 'absent' as const } : tip === 'unknown' ? { state: 'unavailable' as const } : { state: 'present' as const, sha: tip };
          return {
            status: 'observed',
            head: guest.head,
            branch: input.branch,
            modified: guest.modified ?? 0,
            untracked: guest.untracked ?? 0,
            stashes: guest.stashes ?? 0,
            remote,
          };
        },
        async checkpoint(input: {
          branch: string;
          lease: string | null;
          published: string | null;
          credential: { readonly token: string };
        }): Promise<CheckpointOutcome> {
          checkpoints.push({ credential: input.credential, branch: input.branch, lease: input.lease, published: input.published });
          (world.refs ??= {})[input.branch] = guest.head;
          const automatic = (guest.modified ?? 0) + (guest.untracked ?? 0) + (guest.stashes ?? 0) > 0;
          return { status: 'pushed', commit: guest.head, ...(automatic ? { automatic: true as const } : {}) };
        },
      }
    : {};
  // Calendar of the persisted recovery waits, jumped by the test (never slept).
  let calendarOffsetMs = 0;
  const prepared = new Set<string>();
  const ports: AdapterExecutionPorts = {
    calendar: { now: () => Date.now() + calendarOffsetMs },
    builder: { skillPack: 'factory-skills-v3', modelBudget: 'builder-v1', copyOutput: true },
    reviews: { reviewer: { modelBudget: 'reviewer-v1', imageSourceMaxBytes: 5242880 }, rounds: { max: 4 }, partialRecovery: true },
    ...script.credentials,
    // Retry waits are recorded, not slept: the persisted 5/15/45 s schedule is asserted on the requested durations.
    // Fake monotonic clock, no real timer: the Execution timer (any non-retry duration) waits until a provoked hanging retry wait begins,
    // then the clock jumps past it, so the timeout fires exactly DURING that wait.
    clock: {
      monotonic: () => now,
      sleep(ms, signal) {
        const retryWait = [5000, 15000, 45000, rateWindowSeconds * 1000].includes(ms);
        if (!retryWait)
          return new Promise<void>(resolve => {
            timers.push(() => {
              now += ms;
              resolve();
            });
            signal.addEventListener('abort', () => resolve(), { once: true });
          });
        sleeps.push(ms);
        kinds.push(`sleep-${ms}`);
        if (script.clock?.reject === ms) return Promise.reject(new Error('CLOCK_FAILED'));
        if (script.clock?.hang === ms)
          return new Promise<void>(resolve => {
            if (signal.aborted) {
              resolve();
              return;
            }
            signal.addEventListener('abort', () => resolve(), { once: true });
            for (const fire of timers.splice(0)) fire();
          });
        return Promise.resolve();
      },
    },
    sandboxes: [
      {
        adapter: 'sandbox',
        capacity: 1,
        configuration: { schemaVersion: 1 },
        sandbox: {
          ...lambdaSandbox(world),
          ...guestProgram,
          async prepare(input) {
            // A later Execution of the same Work reuses its preserved environment (required by a recovery's continuation context).
            const reused = prepared.has(input.workId);
            prepared.add(input.workId);
            return {
              status: 'success',
              environment: `env-${'c'.repeat(64)}` as never,
              seeds: [{ name: 'factory/skill-pack/factory-skills-v3', manifestSha256: 'f'.repeat(64), reused }],
              checkout: {
                path: '/workspace/checkout',
                repository: input.checkout.repository,
                repositoryId: input.checkout.repositoryId,
                base: 'main',
                branch: input.checkout.branch,
                baseCommit: 'a'.repeat(40),
                origin: 'https://github.com/acme/project.git',
                reused,
                preparedAt: new Date().toISOString(),
              },
            };
          },
          async start() {
            return { status: 'success', boot: 'boot-11111111-2222-4333-8444-555555555555' as never };
          },
          async stop() {
            kinds.push('stop');
            return { status: 'success', cessationConfirmed: true, termination: 'unconfirmed', guestFinalization: 'observed' };
          },
          async observeProposal(input) {
            kinds.push(`observe-r${input.round}`);
            return identity(input.round);
          },
        },
      },
    ],
    credentials: {
      async issue(input) {
        return {
          delivery: { token: 'ghs_synthetic' },
          metadata: {
            role: 'builder',
            purpose: input.purpose ?? 'builder-start',
            repository: 'acme/project',
            repositoryId: 3,
            installationId: 2,
            permissions: { metadata: 'read' },
            issuedAt: new Date().toISOString(),
            expiresAt: new Date(Date.now() + 3600000).toISOString(),
          },
        };
      },
      async revoke() {
        return { kind: 'not-attempted', nextStep: 'revoke the credentials' };
      },
    },
    workers: {
      async observeOpinion(input): Promise<OpinionObservation> {
        kinds.push(`records-find-${input.invocationId.split('-')[0]}`);
        const found = records.get(input.invocationId);
        return found ? { kind: 'opinion', opinion: found } : { kind: 'uncertain', code: 'OPINION_RECORD_INCOMPLETE' };
      },
      async writeReviewContext(worker, input) {
        kinds.push(`write-context-r${input.round}a${input.attempt}`);
        contexts.push(input);
        return writtenContext(worker, input);
      },
      async deliver(_worker, directive) {
        if (directive.kind !== 'review-results') return { status: 'failure', code: 'DELIVERY_NOT_APPLICABLE' };
        kinds.push(`deliver-r${directive.round}${directive.end ? '-end' : ''}`);
        directives.push(directive);
        delivered?.(directive);
        return { status: 'delivered' as const };
      },
      async activate(invocation) {
        invocations.push(invocation);
        const role = invocation.context.role;
        if (role === 'builder') {
          kinds.push('activate-builder');
          const queue = [...(script.capturesOf?.(invocations.filter(item => item.context.role === 'builder').length) ?? script.captures)];
          served.push(...queue);
          const failure = script.builderFailure?.(invocations.filter(item => item.context.role === 'builder').length);
          if (failure)
            return {
              worker: invocation.context.invocationId,
              started: Promise.resolve(receipt(invocation)),
              completed: Promise.resolve({ status: 'failure' as const, code: failure }),
              handoffs: { next: async () => null },
              close() {
                kinds.push('close-builder');
              },
            };
          let finish!: () => void;
          const done = new Promise<void>(resolve => {
            finish = resolve;
          });
          let waiting: Promise<BuilderDirective> | null = null;
          return {
            worker: invocation.context.invocationId,
            started: Promise.resolve(receipt(invocation)),
            completed: done.then(() => ({ status: 'success' as const, receipt: receipt(invocation).receipt })),
            handoffs: {
              async next() {
                if (waiting) {
                  const directive = await waiting;
                  if (directive.end) {
                    finish();
                    return null;
                  }
                }
                const event = queue.shift();
                if (!event) {
                  finish();
                  return null;
                }
                waiting = new Promise(resolve => {
                  delivered = resolve;
                });
                return event;
              },
            },
            close() {
              kinds.push('close-builder');
            },
          };
        }
        const { round, attempt } = invocation.review!;
        kinds.push(`activate-${role}-r${round}a${attempt}`);
        const behaviour = script.behaviour(role as Role, round, attempt);
        if (behaviour === 'config') throw new Error('WORKER_PROFILE_NOT_CONFIGURED');
        // GitHub's rate limit refused the launch, with the window it gave (as the GitHub adapter throws it).
        if (behaviour === 'rate-limited') throw Object.assign(new Error('GITHUB_RATE_LIMITED'), { waitSeconds: rateWindowSeconds });
        const completed = Promise.resolve().then(() => {
          kinds.push(`end-${role}-r${round}a${attempt}`);
          if (behaviour === 'fail') return { status: 'failure' as const, code: 'WORKER_INTERRUPTED' };
          // The reviewer's own request budget closed its session (as a Spec reviewer did in a pilot): a recorded cancellation with its cause.
          if (behaviour === 'budget')
            return {
              status: 'success' as const,
              receipt: receipt(invocation).receipt,
              opinion: opinionOf(invocation, [], 'cancelled', 'REVIEWER_BUDGET_EXHAUSTED'),
            };
          if (behaviour === 'quota')
            return {
              status: 'success' as const,
              receipt: receipt(invocation).receipt,
              opinion: {
                ...opinionOf(invocation, [], 'failure', 'WORKER_HARNESS_QUOTA_LIMIT'),
                quotaResetsAt: resetOf(role as Role),
                providerRefusal: script.providerRefusal ?? { status: 429, message: 'Usage limit reached' },
                usageQuery: script.usageQuery ?? { kind: 'exhausted', resetsAt: resetOf(role as Role) },
              },
            };
          if (behaviour === 'credits')
            return {
              status: 'success' as const,
              receipt: receipt(invocation).receipt,
              opinion: opinionOf(invocation, [], 'failure', 'WORKER_HARNESS_CREDITS_EXHAUSTED'),
            };
          if (behaviour === 'model')
            return {
              status: 'success' as const,
              receipt: receipt(invocation).receipt,
              opinion: opinionOf(invocation, [], 'failure', 'WORKER_MODEL_NOT_FOUND'),
            };
          if (behaviour === 'rate')
            return {
              status: 'success' as const,
              receipt: receipt(invocation).receipt,
              opinion: {
                ...opinionOf(invocation, [], 'failure', 'WORKER_HARNESS_RATE_LIMIT'),
                ...(script.retryAfterSeconds === undefined ? {} : { retryAfterSeconds: script.retryAfterSeconds }),
                providerRefusal: script.providerRefusal ?? {
                  status: 429,
                  message: '[rate_limit_exceeded] Rate limit exceeded. Please retry after a brief wait.',
                },
                usageQuery: script.usageQuery ?? { kind: 'not-exhausted' },
                sdkError: 'overloaded' as const,
              },
            };
          if (behaviour === 'invalid' || behaviour === 'credential')
            return {
              status: 'success' as const,
              receipt: receipt(invocation).receipt,
              opinion:
                behaviour === 'invalid'
                  ? {
                      ...opinionOf(invocation, [], 'failure', 'REVIEW_VERDICT_INVALID'),
                      overLimit: [{ path: 'findings[0].summary', limit: 800, size: 1302, unit: 'characters' as const }],
                    }
                  : opinionOf(invocation, [], 'failure', 'WORKER_CREDENTIAL_REFUSED'),
            };
          // The worker preserved the complete opinion before notifying; the notification arrives without it (or the record is unreadable).
          if (behaviour === 'lost') {
            records.set(invocation.context.invocationId, opinionOf(invocation, []));
            return { status: 'success' as const, receipt: receipt(invocation).receipt };
          }
          if (behaviour === 'lost-unreadable') return { status: 'success' as const, receipt: receipt(invocation).receipt };
          // A clean verdict the Host downgraded: one required patch was not read to the end in THIS invocation (or the reviewer declared a limitation).
          if (behaviour === 'unread' || behaviour === 'limited') {
            const opinion = opinionOf(invocation, [], 'incomplete');
            const unread = behaviour === 'unread' ? [`/artifacts/review/r${round}/unstaged.patch`] : [];
            opinion.hostChecks = {
              reads: 1,
              failedReads: [],
              requiredNotFullyRead: unread,
              downgraded: [unread.length ? 'REQUIRED_INPUT_NOT_FULLY_READ' : 'REVIEWER_DECLARED_LIMITATION'],
            };
            if (behaviour === 'limited') opinion.limitations = [{ code: 'OTHER', detail: 'the ticket names a design file that is not attached' }];
            return { status: 'success' as const, receipt: receipt(invocation).receipt, opinion };
          }
          return { status: 'success' as const, receipt: receipt(invocation).receipt, opinion: opinionOf(invocation, behaviour === 'clean' ? [] : behaviour) };
        });
        return {
          worker: invocation.context.invocationId,
          started: Promise.resolve(receipt(invocation)),
          completed,
          close() {
            kinds.push(`close-${role}`);
          },
        };
      },
    },
  };
  return {
    ports,
    directives,
    invocations,
    kinds,
    sleeps,
    contexts,
    checkpoints,
    jumpCalendar: (ms: number) => {
      calendarOffsetMs += ms;
    },
  };
}

async function harness(
  t: { after(fn: () => Promise<void>): void },
  script: Parameters<typeof doubles>[1],
  limits: { recoveryLimit?: number; timeoutSeconds?: number } = {},
  world: { remote?: Remote; ticket?: number } = {},
) {
  const dir = await mkdtemp(join(tmpdir(), 'factory-review28-'));
  const remote: Remote = world.remote ?? { pulls: {}, issues: [remoteIssue(3)], comments: { 3: [] } };
  const github = githubDoubles(remote);
  const execution = doubles(remote, script);
  const time = manualClock();
  const control: Control = await openControl({
    storagePath: join(dir, 'control.sqlite'),
    runtimeInventory: 'empty',
    execution: execution.ports,
    access: {
      tracker: github.tracker,
      repository: github.repository,
      repositories: [{ ...scope, ...limits }],
      sources: [{ tracker: 'github', repository: scope.repository, discover: true }],
    },
    polling: { intervalSeconds: 60, clock: time.clock },
  });
  const stop = new AbortController();
  const running = control.run(stop.signal);
  // `after` hooks run in the order they were added: the directory goes only once the controller writing in it has stopped.
  t.after(async () => {
    stop.abort();
    await running;
    await rm(dir, { recursive: true, force: true });
  });
  const list = async () => (await control.inspect({ kind: 'list' })) as ListView;
  const work = async () => (await list()).works.find(item => item.ticket.number === (world.ticket ?? 3)) as WorkView | undefined;
  const current = await until(
    'Execution ended or held',
    async () => {
      const value = await work();
      return value?.execution?.slot.held === false || value?.execution?.state === 'held' ? value : undefined;
    },
    5,
  );
  const shown = await control.inspect({ kind: 'show', work_id: current.work_id });
  /** Waits for a later state, advancing the polling clock while the owner sleeps (bounded by the runner budget). */
  let lastSeen: WorkView | undefined;
  const settle = (stage: string, probe: (value: WorkView) => boolean) =>
    until(
      () =>
        `${stage}; last: ${JSON.stringify({
          execution: lastSeen?.execution && {
            id: lastSeen.execution.executionId,
            state: lastSeen.execution.state,
            held: lastSeen.execution.held,
            end: lastSeen.execution.end,
            phase: lastSeen.execution.dispatch.phase,
          },
          impediments: lastSeen?.impediments.map(item => item.code),
          pending: lastSeen?.pendingRecovery,
          queue: lastSeen?.queue,
          kinds: execution.kinds.slice(-8),
        })}`,
      async () => {
        const value = (lastSeen = await work());
        if (value && probe(value)) return value;
        if (time.isSleeping()) time.advance();
        return undefined;
      },
      5,
    );
  return { execution, work: current, shown: 'work' in shown ? shown.work : undefined, list: await list(), control, settle, remote, time };
}
const activations = (kinds: string[]) => kinds.filter(kind => kind.startsWith('activate-'));

test('a failed Spec reviewer is re-obtained alone in the same round; the valid Standards opinion is kept; the 5 s wait, no recovery unit', async t => {
  const h = await harness(t, {
    captures: [capture(1, '1', true)],
    behaviour: (role, _round, attempt) => (role === 'spec' && attempt === 1 ? 'fail' : 'clean'),
  });
  const round = h.work.execution!.review!.rounds[0]!;
  assert.deepEqual(
    activations(h.execution.kinds),
    ['activate-builder', 'activate-standards-r1a1', 'activate-spec-r1a1', 'activate-spec-r1a2'],
    'Standards is never rerun',
  );
  assert.deepEqual([round.conclusion, round.applicability, round.reasons], ['clean', 'current', []]);
  const spec = round.reviewers.spec;
  assert.deepEqual(
    [spec.attempt, spec.invocationId, spec.opinion?.attempt, spec.opinion?.invocationId, spec.source],
    [2, `spec-${h.work.execution!.executionId}-r1a2`, 2, spec.invocationId, 'notification'],
  );
  assert.deepEqual(
    spec.attempts?.map(item => [item.attempt, item.invocationId.endsWith('-r1a1'), item.state, item.failure?.code, item.cessation]),
    [[1, true, 'failed', 'WORKER_INTERRUPTED', 'completion-observed']],
  );
  assert.deepEqual([spec.charge, spec.retry?.waitSeconds, spec.retry?.after], [null, 5, 'WORKER_INTERRUPTED']);
  assert.doesNotMatch(h.execution.invocations.at(-1)!.prompt, /verdict was refused/, 'a non-format failure adds no note to the retry');
  assert.deepEqual(
    [round.reviewers.standards.attempt, round.reviewers.standards.attempts, round.reviewers.standards.opinion?.attempt],
    [undefined, undefined, 1],
  );
  assert.deepEqual(h.execution.sleeps, [5000], 'the persisted wait of the first retry of this role in this round');
  // The new attempt writes its own review context, before its launch, and its reviewer reads that file.
  const order = h.execution.kinds;
  assert.deepEqual(
    order.filter(kind => kind.startsWith('write-context')),
    ['write-context-r1a1', 'write-context-r1a2'],
  );
  assert.ok(order.indexOf('write-context-r1a2') < order.indexOf('activate-spec-r1a2'));
  const retried = h.execution.invocations.at(-1)!;
  assert.ok(
    retried.review!.required.includes('/artifacts/review/r1/context-a2.md') && !retried.review!.required.includes('/artifacts/review/r1/context-a1.md'),
  );
  assert.ok(retried.prompt.includes('Review context of this attempt: /artifacts/review/r1/context-a2.md.'));
  assert.equal(spec.input.contextSha256, (await writtenContext('', h.execution.contexts[1]!)).sha256, 'the recorded plan names the file of attempt 2');
  const budget = h.shown!.budget!.recoveries;
  assert.deepEqual([budget.consumed, budget.reserved, budget.limit], [0, null, 3], 'a reviewer retry never charges the Work recoveries');
  assert.ok(
    h.shown!.history.some(
      item => item.event === 'reviewer-retried' && 'detail' in item && item.detail === 'r1:spec:a2:after:WORKER_INTERRUPTED:wait:5s:retry:1/2',
    ),
  );
  assert.equal(
    h.shown!.history.some(item => item.event.startsWith('budget-')),
    false,
  );
  // The Builder stays suspended until BOTH reviewers' activity ended: the only delivery follows the retried Spec's end.
  assert.ok(order.indexOf('deliver-r1') > order.indexOf('end-spec-r1a2') && order.indexOf('deliver-r1') > order.indexOf('end-standards-r1a1'));
  assert.equal(h.execution.directives.length, 1);
  assert.match(h.execution.directives[0]!.prompt, /Round conclusion: clean/);
  assert.equal(
    h.work.execution!.review!.verification!.reasons.some(reason => reason.includes('NOT_CORRELATED')),
    false,
    'the attempt-2 opinion correlates',
  );
});

test('a complete opinion whose notification was lost is located in Records and incorporated once, without rerunning; an unreadable record is a failure, then re-obtained', async t => {
  const h = await harness(t, { captures: [capture(1, '1', true)], behaviour: role => (role === 'standards' ? 'lost' : 'clean') });
  const round = h.work.execution!.review!.rounds[0]!;
  assert.deepEqual(
    activations(h.execution.kinds),
    ['activate-builder', 'activate-standards-r1a1', 'activate-spec-r1a1'],
    'never rerun for a lost notification',
  );
  assert.deepEqual(
    [round.reviewers.standards.state, round.reviewers.standards.source, round.reviewers.standards.cessation, round.conclusion],
    ['ended', 'records-discovery', 'completion-observed', 'clean'],
  );
  assert.equal(h.execution.kinds.filter(kind => kind === 'records-find-standards').length, 1, 'located once');
  assert.equal(h.shown!.budget!.recoveries.consumed, 0, 'incorporating a preserved opinion charges nothing');
  assert.ok(h.shown!.history.some(item => item.event === 'reviewer-ended' && item.detail === 'r1:standards:clean'));

  const partial = await harness(t, {
    captures: [capture(1, '1', true)],
    behaviour: (role, _round, attempt) => (role === 'standards' && attempt === 1 ? 'lost-unreadable' : 'clean'),
  });
  const first = partial.work.execution!.review!.rounds[0]!;
  assert.deepEqual(
    first.reviewers.standards.attempts?.map(item => item.failure?.code),
    ['OPINION_MISSING'],
    'an incomplete/unreadable record is never an opinion or zero findings',
  );
  assert.deepEqual([first.reviewers.standards.attempt, first.reviewers.standards.opinion?.conclusion, first.conclusion], [2, 'clean', 'clean']);
});

test('a changed proposal is never retried on the old input; the round is invalidated and the next capture gets new opinions of BOTH reviewers', async t => {
  const h = await harness(t, {
    captures: [capture(1, '1'), capture(2, '2', true)],
    behaviour: (role, round) => (role === 'spec' && round === 1 ? 'fail' : 'clean'),
    // Round 1: observed '1' at the handoff, then '9' when the failed Spec would be retried (the content changed meanwhile).
    identity: (round, call) => (round === 1 && call >= 2 ? '9' : null),
  });
  const [first, second] = h.work.execution!.review!.rounds;
  assert.deepEqual(
    [first!.reviewers.spec.notRetried?.code, first!.reviewers.spec.attempt, first!.conclusion, first!.applicability],
    ['PROPOSAL_CHANGED', undefined, 'incomplete', 'invalidated'],
  );
  assert.ok(first!.reasons.includes('SPEC_NOT_RETRIED:PROPOSAL_CHANGED') && first!.reasons.includes('PROPOSAL_CHANGED_DURING_REVIEW'));
  assert.deepEqual(activations(h.execution.kinds), [
    'activate-builder',
    'activate-standards-r1a1',
    'activate-spec-r1a1',
    'activate-standards-r2a1',
    'activate-spec-r2a1',
  ]);
  assert.deepEqual([second!.conclusion, second!.reviewers.standards.source, second!.reviewers.spec.source], ['clean', 'notification', 'notification']);
  assert.equal(h.shown!.budget!.recoveries.consumed, 0);
  assert.match(h.execution.directives[0]!.prompt, /"code": "WORKER_INTERRUPTED"/, 'the real failure reaches the Builder, never zero findings');
});

test("retries draw on the round's own limit, never on the Work recoveries; non-transient failures stay explicit failures", async t => {
  // One recovery unit only: two Spec retries in the round still run, and the Work keeps its unit for a Builder interruption.
  const h = await harness(
    t,
    {
      captures: [capture(1, '1', true)],
      behaviour: (role, _round, attempt) => (role === 'spec' && attempt < 3 ? 'invalid' : role === 'spec' ? 'clean' : ['H1']),
    },
    { recoveryLimit: 1 },
  );
  const round = h.work.execution!.review!.rounds[0]!;
  assert.deepEqual(activations(h.execution.kinds), [
    'activate-builder',
    'activate-standards-r1a1',
    'activate-spec-r1a1',
    'activate-spec-r1a2',
    'activate-spec-r1a3',
  ]);
  assert.deepEqual([round.reviewers.spec.attempt, round.reviewers.spec.opinion?.conclusion, round.reviewers.spec.notRetried ?? null], [3, 'clean', null]);
  assert.deepEqual([round.conclusion, round.reasons], ['findings', []]);
  assert.deepEqual([h.shown!.budget!.recoveries.consumed, h.shown!.budget!.recoveries.reserved], [0, null]);
  assert.equal(round.reviewers.standards.opinion?.findings[0]?.id, 'H1', 'the valid opinion with findings is preserved as is');
  // Each Spec retry is told its previous verdict was refused and why; the first attempt and Standards are not.
  const specPrompts = h.execution.invocations.filter(item => item.context.role === 'spec').map(item => item.prompt);
  assert.deepEqual(
    specPrompts.map(prompt => /previous attempt's verdict was refused \(REVIEW_VERDICT_INVALID\)/.test(prompt)),
    [false, true, true],
  );
  assert.ok(specPrompts.slice(1).every(prompt => prompt.includes('Fields over their limit: findings[0].summary: 1302 > 800 characters.')));
  assert.ok(h.execution.invocations.every(item => item.context.role === 'spec' || !/verdict was refused/.test(item.prompt)));
  assert.equal(
    h.shown!.history.some(item => item.event.startsWith('budget-')),
    false,
    'nothing reserved, consumed or exhausted',
  );

  const config = await harness(t, { captures: [capture(1, '1', true)], behaviour: role => (role === 'spec' ? 'config' : 'clean') });
  const refused = config.work.execution!.review!.rounds[0]!;
  assert.deepEqual(
    [refused.reviewers.spec.failure, refused.reviewers.spec.cessation, refused.reviewers.spec.notRetried?.code],
    [{ code: 'REVIEWER_UNAVAILABLE', launch: { code: 'WORKER_PROFILE_NOT_CONFIGURED' } }, 'never-started', 'REVIEWER_FAILURE_NOT_TRANSIENT'],
    'the concrete launch error is kept behind REVIEWER_UNAVAILABLE',
  );
  assert.deepEqual(activations(config.execution.kinds), ['activate-builder', 'activate-standards-r1a1', 'activate-spec-r1a1']);
  assert.equal(config.shown!.budget!.recoveries.consumed, 0);
});

test("a launch GitHub's rate limit refused waits the window and launches again in the same round, outside the retry limit", async t => {
  // Three refused launches in a row would exceed the 2 retries of a round: waiting for GitHub is not a reviewer failure.
  const h = await harness(t, {
    captures: [capture(1, '1', true)],
    behaviour: (role, _round, attempt) => (role === 'spec' && attempt < 4 ? 'rate-limited' : 'clean'),
  });
  const round = h.work.execution!.review!.rounds[0]!;
  const spec = round.reviewers.spec;
  assert.deepEqual(h.execution.sleeps, [420000, 420000, 420000], 'each wait is the window GitHub gave');
  assert.deepEqual([spec.attempt, spec.opinion?.conclusion, spec.notRetried ?? null], [4, 'clean', null]);
  assert.deepEqual(
    spec.attempts?.map(item => [item.failure, item.cessation]),
    Array.from({ length: 3 }, () => [{ code: 'REVIEWER_UNAVAILABLE', launch: { code: 'GITHUB_RATE_LIMITED', waitSeconds: 420 } }, 'never-started']),
  );
  assert.deepEqual([round.conclusion, round.reasons], ['clean', []], 'the round is not concluded incomplete');
  const details = (event: string) => h.shown!.history.filter(item => item.event === event).map(item => ('detail' in item ? item.detail : null));
  assert.deepEqual(
    details('reviewer-ended').filter(detail => detail?.includes(':spec:')),
    [
      'r1:spec:REVIEWER_UNAVAILABLE:GITHUB_RATE_LIMITED',
      'r1:spec:REVIEWER_UNAVAILABLE:GITHUB_RATE_LIMITED',
      'r1:spec:REVIEWER_UNAVAILABLE:GITHUB_RATE_LIMITED',
      'r1:spec:clean',
    ],
  );
  assert.deepEqual(details('reviewer-retried'), [
    'r1:spec:a2:after:REVIEWER_UNAVAILABLE:GITHUB_RATE_LIMITED:wait:420s:retry:0/2',
    'r1:spec:a3:after:REVIEWER_UNAVAILABLE:GITHUB_RATE_LIMITED:wait:420s:retry:0/2',
    'r1:spec:a4:after:REVIEWER_UNAVAILABLE:GITHUB_RATE_LIMITED:wait:420s:retry:0/2',
  ]);
});

test('a long Ticket travels in the review prompt only as its summary: both reviewers are launched with it', async t => {
  // The issue body at its own bound and two comments of the repository's owner: the reviewers read them whole with read_ticket.
  const remote: Remote = {
    pulls: {},
    issues: [remoteIssue(3, { title: 'A long Ticket', body: 'x'.repeat(8000) })],
    associations: { operator: 'OWNER' },
    comments: { 3: [comment('y'.repeat(5000)), comment('z'.repeat(5000))] },
  };
  const h = await harness(t, { captures: [capture(1, '1', true)], behaviour: () => 'clean' }, {}, { remote });
  const round = h.work.execution!.review!.rounds[0]!;
  for (const role of ['standards', 'spec'] as const) assert.equal(round.reviewers[role].failure ?? null, null, role);
  assert.deepEqual(activations(h.execution.kinds).sort(), ['activate-builder', 'activate-spec-r1a1', 'activate-standards-r1a1']);
  for (const invocation of h.execution.invocations.filter(item => item.context.role !== 'builder')) {
    assert.doesNotMatch(invocation.prompt, /y{1001}|z{1001}/, 'no comment text in the prompt');
  }
  assert.equal(round.conclusion, 'clean');
});

test('a review context that made the prompt pass 16384 characters goes to its file: both reviewers launch with a short prompt, and the round concludes as usual', async t => {
  const changed = Array.from({ length: 400 }, (_, i) => `/workspace/checkout/src/a-long-module-path/file-${i}.ts`);
  const captured = capture(1, '1', true);
  if (captured.status === 'captured') captured.summary.changed = changed;
  const h = await harness(t, { captures: [captured], behaviour: () => 'clean' });
  const round = h.work.execution!.review!.rounds[0]!;
  for (const role of ['standards', 'spec'] as const) assert.equal(round.reviewers[role].failure ?? null, null, role);
  assert.deepEqual(activations(h.execution.kinds).sort(), ['activate-builder', 'activate-spec-r1a1', 'activate-standards-r1a1']);
  assert.ok(h.execution.contexts[0]!.content.length > 16384 && h.execution.contexts[0]!.content.includes(changed.at(-1)!));
  for (const invocation of h.execution.invocations.filter(item => item.context.role !== 'builder'))
    assert.ok(invocation.prompt.length < 16384 && !invocation.prompt.includes('file-0.ts'), invocation.context.role);
  assert.equal(round.conclusion, 'clean');
});

test('the persisted waits follow the retries of the role in the round (5 then 15 s); a second failure of the same role is retried again within the limit', async t => {
  const h = await harness(t, { captures: [capture(1, '1', true)], behaviour: (role, _round, attempt) => (role === 'spec' && attempt < 3 ? 'fail' : 'clean') });
  const spec = h.work.execution!.review!.rounds[0]!.reviewers.spec;
  assert.deepEqual(h.execution.sleeps, [5000, 15000]);
  assert.deepEqual([spec.attempt, spec.attempts?.map(item => item.charge), spec.charge], [3, [null, null], null]);
  assert.equal(h.shown!.budget!.recoveries.consumed, 0);
  assert.equal(h.work.execution!.review!.rounds[0]!.conclusion, 'clean');
});

test('Spec reviewers closed by their own budget are retried in each round without touching the Work recoveries', async t => {
  // Round 1: a1 and a2 budget-closed, a3 concludes; round 2: a1 budget-closed, a2 concludes (a pilot once spent 3/3 Work recoveries on these).
  const h = await harness(
    t,
    {
      captures: [capture(1, '1'), capture(2, '2', true)],
      behaviour: (role, round, attempt) => (role === 'spec' && ((round === 1 && attempt < 3) || (round === 2 && attempt === 1)) ? 'budget' : 'clean'),
    },
    { recoveryLimit: 3 },
  );
  const [first, second] = h.work.execution!.review!.rounds;
  assert.deepEqual(
    [first!.reviewers.spec.attempts?.map(item => item.opinion?.code), first!.reviewers.spec.attempt, first!.conclusion],
    [['REVIEWER_BUDGET_EXHAUSTED', 'REVIEWER_BUDGET_EXHAUSTED'], 3, 'clean'],
  );
  assert.deepEqual(
    [second!.reviewers.spec.attempts?.map(item => item.opinion?.code), second!.reviewers.spec.attempt, second!.conclusion],
    [['REVIEWER_BUDGET_EXHAUSTED'], 2, 'clean'],
  );
  assert.deepEqual(h.execution.sleeps, [5000, 15000, 5000], 'the wait restarts with each round (it follows the round, not the Work)');
  const recoveries = h.shown!.budget!.recoveries;
  assert.deepEqual([recoveries.consumed, recoveries.reserved, recoveries.limit], [0, null, 3], 'all three units stay for a Builder interruption');
  assert.deepEqual(
    h.shown!.history.filter(item => item.event === 'reviewer-retried').map(item => ('detail' in item ? item.detail : null)),
    [
      'r1:spec:a2:after:REVIEWER_BUDGET_EXHAUSTED:wait:5s:retry:1/2',
      'r1:spec:a3:after:REVIEWER_BUDGET_EXHAUSTED:wait:15s:retry:2/2',
      'r2:spec:a2:after:REVIEWER_BUDGET_EXHAUSTED:wait:5s:retry:1/2',
    ],
  );
  assert.equal(
    h.shown!.history.some(item => item.event.startsWith('budget-')),
    false,
  );
});

test('review HIGH 1: an Execution interrupted during the persisted wait records the retry as a proven non-start, never left requested', async t => {
  const h = await harness(
    t,
    { captures: [capture(1, '1', true)], behaviour: (role, _round, attempt) => (role === 'spec' && attempt === 1 ? 'fail' : 'clean'), clock: { hang: 5000 } },
    { timeoutSeconds: 1 },
  );
  const spec = h.work.execution!.review!.rounds[0]!.reviewers.spec;
  assert.equal(h.work.execution!.end?.code, 'EXECUTION_TIMEOUT');
  assert.deepEqual(
    [spec.attempt, spec.state, spec.failure?.code, spec.cessation, spec.charge, spec.notRetried?.code],
    [2, 'failed', 'RETRY_NOT_LAUNCHED', 'never-started', null, 'RETRY_NOT_LAUNCHED'],
  );
  assert.deepEqual([h.shown!.budget!.recoveries.reserved, h.shown!.budget!.recoveries.consumed], [null, 0]);
  assert.deepEqual(activations(h.execution.kinds), ['activate-builder', 'activate-standards-r1a1', 'activate-spec-r1a1'], 'never launched');
});

test('both reviewers failing at once are BOTH re-obtained, each with its own first-retry wait (5 s), never dropped', async t => {
  const h = await harness(t, { captures: [capture(1, '1', true)], behaviour: (_role, _round, attempt) => (attempt === 1 ? 'fail' : 'clean') });
  const round = h.work.execution!.review!.rounds[0]!;
  assert.deepEqual(
    [round.reviewers.standards.attempt, round.reviewers.spec.attempt, round.reviewers.standards.notRetried ?? null, round.reviewers.spec.notRetried ?? null],
    [2, 2, null, null],
  );
  assert.deepEqual([round.conclusion, h.shown!.budget!.recoveries.consumed, h.shown!.budget!.recoveries.reserved], ['clean', 0, null]);
  assert.deepEqual(h.execution.sleeps, [5000, 5000]);
});

test('review LOW: the proposal is re-observed right before the launch; a change during the wait is recorded and never reviewed', async t => {
  // Round 1 observations: 1 handoff, 2 retry decision, 3 right before the launch (changed), 4 conclusion.
  const h = await harness(t, {
    captures: [capture(1, '1', true)],
    behaviour: (role, _round, attempt) => (role === 'spec' && attempt === 1 ? 'fail' : 'clean'),
    identity: (round, call) => (round === 1 && call >= 3 ? '9' : null),
  });
  const round = h.work.execution!.review!.rounds[0]!;
  assert.deepEqual([round.reviewers.spec.notRetried?.code, round.reviewers.spec.charge, round.applicability], ['PROPOSAL_CHANGED', null, 'invalidated']);
  assert.deepEqual([h.shown!.budget!.recoveries.reserved, h.shown!.budget!.recoveries.consumed], [null, 0]);
  assert.deepEqual(activations(h.execution.kinds), ['activate-builder', 'activate-standards-r1a1', 'activate-spec-r1a1']);
});

test("a failure inside one role's recovery never abandons the sibling: all roles settle, the retry is recorded not launched and the Execution is held", async t => {
  const h = await harness(t, {
    captures: [capture(1, '1', true)],
    behaviour: (role, _round, attempt) => (role === 'spec' && attempt === 1 ? 'fail' : 'clean'),
    clock: { reject: 5000 },
  });
  const round = h.work.execution!.review!.rounds[0]!;
  assert.deepEqual([h.work.execution!.state, h.work.execution!.held?.code], ['held', 'REVIEWER_RECOVERY_FAILED']);
  assert.deepEqual(
    [round.reviewers.standards.state, round.reviewers.spec.charge, round.reviewers.spec.notRetried?.code],
    ['ended', null, 'RETRY_NOT_LAUNCHED'],
  );
  assert.equal(h.shown!.budget!.recoveries.reserved, null);
  assert.equal(h.execution.directives.length, 0, 'nothing is delivered to the suspended Builder');
});

/** The Execution a reviewer stop settled, once its own boot was stopped and the Execution settled (Slot released). */
const stoppedByReview = (h: Awaited<ReturnType<typeof harness>>) =>
  h.settle('reviewer stop settled', value => value.execution?.state === 'ended' && value.execution.slot.held === false);

test('after 2 failed retries of the same role in the round the Execution stops REVIEWER_RETRY_LIMIT, even with budget left, and the Factory opens a new review round by itself', async t => {
  const h = await harness(t, { captures: [capture(1, '1', true)], behaviour: role => (role === 'spec' ? 'fail' : 'clean') }, { recoveryLimit: 10 });
  const work = await stoppedByReview(h);
  const round = work.execution!.review!.rounds[0]!;
  assert.deepEqual(activations(h.execution.kinds), [
    'activate-builder',
    'activate-standards-r1a1',
    'activate-spec-r1a1',
    'activate-spec-r1a2',
    'activate-spec-r1a3',
  ]);
  assert.deepEqual([round.reviewers.spec.attempt, round.reviewers.spec.notRetried?.code, work.budget!.recoveries.consumed], [3, 'REVIEWER_RETRY_LIMIT', 0]);
  assert.equal(h.execution.directives.length, 0, 'nothing is delivered: the unverified round never reaches the Builder as results');
  // It never stays held. The own boot (the suspended Builder) is stopped and the Execution settled at once: Slot released.
  assert.deepEqual(
    [work.execution!.held?.code, work.execution!.end?.outcome, work.execution!.end?.code, work.execution!.end?.cessation],
    ['REVIEWER_RETRY_LIMIT', 'failure', 'REVIEWER_RETRY_LIMIT', 'confirmed'],
  );
  assert.ok(h.execution.kinds.indexOf('stop') > h.execution.kinds.indexOf('end-spec-r1a3'), 'the own boot is stopped after the last reviewer ended');
  assert.equal(
    work.impediments.some(item => item.code === 'RECOVERY_BLOCKED'),
    false,
    'no block waits for anyone',
  );
  assert.deepEqual(
    [work.execution!.reviewRetryLimit?.decision, work.execution!.reviewRetryLimit?.operator, work.pendingRecovery?.reason, work.pendingRecovery?.waitSeconds],
    ['new-review-round', { kind: 'factory' }, 'self-recovery:RECOVERY_BLOCKED', 5],
  );
});

/** The two stops of a review round that settle the Execution, which enter through the same settle. */
const reviewerStops: { code: string; behaviour: (role: Role, round: number, attempt: number) => Behaviour }[] = [
  { code: 'REVIEWER_RETRY_LIMIT', behaviour: role => (role === 'spec' ? 'fail' : 'clean') },
  { code: 'REVIEWER_CREDENTIAL_REFUSED', behaviour: role => (role === 'spec' ? 'credential' : 'clean') },
];

for (const stop of reviewerStops)
  test(`a reviewer stop ${stop.code} checks the workspace of the boot with the grant still in force: the Factory checkpoint publishes the work nobody published, and nothing is lost`, async t => {
    const head = '7'.repeat(40);
    const h = await harness(t, { captures: [capture(1, '1', true)], behaviour: stop.behaviour, guest: { head } }, { recoveryLimit: 10 });
    const work = await stoppedByReview(h);
    assert.deepEqual([work.execution!.held?.code, work.execution!.end?.code], [stop.code, stop.code], 'held for the operator, never left running');
    // The Work branch does not exist on origin: the check of the boot refuses the HEAD and the Factory publishes it with the Builder's grant.
    const [checkpoint, ...others] = h.execution.checkpoints;
    assert.deepEqual(others, [], 'one checkpoint for the boot');
    assert.equal(checkpoint!.credential.token, 'ghs_synthetic', 'the checkpoint ran with the Builder grant still in force');
    assert.deepEqual(
      [checkpoint!.branch, checkpoint!.lease, checkpoint!.published],
      [work.execution!.request.branch, null, null],
      'nothing on origin to lease or to scan from',
    );
    assert.deepEqual([h.remote.refs?.[checkpoint!.branch], work.preservation?.commit], [head, head], 'the work is on the Work branch and confirmed');
    assert.deepEqual([work.preservation?.occasion, work.losses ?? []], ['boot-end', []]);
    assert.deepEqual([work.execution!.bootEndCheck?.outcome, work.execution!.bootEndCheck?.reason], ['published', null]);
    assert.deepEqual(
      work.execution!.preservationGate?.attempts.map(item => [item.outcome, item.code, item.commit ?? item.checkpoint?.commit]),
      [
        ['refused', 'HEAD_NOT_PUBLISHED', head],
        ['accepted', null, head],
      ],
      'the Factory accepted exactly the commit its checkpoint published',
    );
    // The credentials are withdrawn and revoked after it, and the Slot is released once the cessation is confirmed.
    assert.deepEqual([work.execution!.credentialLifecycle.state, work.execution!.credentialLifecycle.reason], ['withdrawn', 'held']);
    assert.ok(work.execution!.credentialIssuance!.revocationAttemptedAt, 'the revocation of the grant was attempted');
    assert.deepEqual([work.execution!.end?.cessation, work.execution!.slot.held], ['confirmed', false]);
  });

test('a reviewer stop at the retry limit with nothing but its clone in the workspace records nothing-unpublished and makes no checkpoint', async t => {
  const h = await harness(
    t,
    { captures: [capture(1, '1', true)], behaviour: role => (role === 'spec' ? 'fail' : 'clean'), guest: { head: 'b'.repeat(40) } },
    { recoveryLimit: 10 },
  );
  const work = await stoppedByReview(h);
  assert.deepEqual(h.execution.checkpoints, [], 'nothing to publish');
  assert.deepEqual([work.execution!.bootEndCheck?.outcome, work.execution!.bootEndCheck?.reason], ['nothing-unpublished', null]);
  assert.deepEqual([work.preservation ?? null, work.losses ?? []], [null, []]);
  assert.deepEqual([work.execution!.credentialLifecycle.state, work.execution!.credentialLifecycle.reason], ['withdrawn', 'held']);
});

test('the recovery after a round stopped at the retry limit carries the preserved review state and long scope changes whole, over 15.000 bytes', async t => {
  const h = await harness(
    t,
    {
      captures: [capture(1, '1', true)],
      capturesOf: activation => [capture(activation, '1', true)],
      behaviour: (role, round) => (role === 'spec' && round === 1 ? 'fail' : 'clean'),
    },
    { recoveryLimit: 10 },
  );
  const work = await stoppedByReview(h);
  // The operator authorizes long scope changes while the Work waits for its recovery: they travel whole, next to the review state.
  for (let n = 0; n < 4; n++) {
    const receipt = (await h.control.accept({
      request_id: `big-review28-${n}`,
      operation: 'update-scope',
      work_id: work.work_id,
      reason: `Concrete change number ${n}: ${'€'.repeat(1900)}`,
      origin: 'local-cli',
    })) as { outcome?: string };
    assert.equal(receipt.outcome, 'accepted');
  }
  h.execution.jumpCalendar(60000);
  const after = await h.settle(
    'recovery reviewed and completed',
    value => value.execution?.executionId !== work.execution!.executionId && value.execution?.end?.outcome === 'completed',
  );
  const recovery = h.execution.invocations.filter(item => item.context.role === 'builder' && item.prompt.includes('Factory recovery instruction')).at(-1)!;
  assert.ok(new TextEncoder().encode(recovery.prompt).length > 15000, 'the instruction is over the removed budget');
  assert.match(recovery.prompt, /PRESERVED REVIEW STATE of the previous Execution — round 1/);
  assert.match(recovery.prompt, /"role":"standards","conclusion":"clean"/);
  for (let n = 0; n < 4; n++) assert.ok(recovery.prompt.includes(`Concrete change number ${n}: ${'€'.repeat(1900)}`), `scope change ${n}`);
  assert.deepEqual(
    after.impediments.map(item => item.code),
    ['PUBLICATION_NOT_PUBLISHABLE'],
    'nothing about the instruction stops the Work',
  );
  assert.deepEqual(after.questions, [], 'no Question');
});

test('the new review round the Factory opened comes back through ONE operational recovery that reviews again; the operator command has nothing to do', async t => {
  const h = await harness(
    t,
    {
      captures: [capture(1, '1', true)],
      capturesOf: activation => [capture(activation, '1', true)],
      behaviour: (role, round) => (role === 'spec' && round === 1 ? 'fail' : 'clean'),
    },
    { recoveryLimit: 10 },
  );
  const work = await stoppedByReview(h);
  const again = await h.control.accept({ request_id: 'r51-again', operation: 'resume', work_id: work.work_id, new_review_round: true, origin: 'local-cli' });
  assert.deepEqual(['outcome' in again && again.outcome, 'reason' in again && again.reason], ['already-satisfied', 'NEW_REVIEW_ROUND_ALREADY_DECIDED']);
  // The persisted wait (5 s: the reviewer retries consumed no recovery) runs on the calendar; then the recovery Execution hands off and is reviewed again.
  h.execution.jumpCalendar(60000);
  const after = await h.settle(
    'recovery reviewed and completed',
    value => value.execution?.executionId !== work.execution!.executionId && value.execution?.end?.outcome === 'completed',
  );
  assert.deepEqual(
    [after.execution!.interruption, after.execution!.charge!.kind, after.budget!.recoveries.consumed],
    [{ previousExecutionId: work.execution!.executionId, reason: 'OPERATIONAL_RECOVERY', code: 'REVIEWER_RETRY_LIMIT' }, 'recovery', 1],
  );
  const round = after.execution!.review!.rounds[0]!;
  assert.deepEqual([round.round, round.conclusion, round.reviewers.spec.opinion?.conclusion], [2, 'clean', 'clean']);
  assert.ok(activations(h.execution.kinds).includes('activate-spec-r2a1'), 'Spec reviews again in the new round');
  assert.match(h.execution.directives.at(-1)!.prompt, /Round conclusion: clean/);
});

test('a cancel during the wait of that new review round cancels the Work at once (nothing held, no Slot, no restart)', async t => {
  const h = await harness(t, { captures: [capture(1, '1', true)], behaviour: role => (role === 'spec' ? 'fail' : 'clean') }, { recoveryLimit: 10 });
  const work = await stoppedByReview(h);
  const receipt = await h.control.accept({ request_id: 'r51-cancel', operation: 'cancel', work_id: work.work_id, origin: 'local-cli' });
  assert.equal('outcome' in receipt && receipt.outcome, 'accepted');
  const after = await h.settle('cancellation ceased', value => value.cancellation?.state === 'ceased');
  assert.deepEqual([after.result, after.pendingRecovery], ['cancelled', null]);
  const round = await h.control.accept({ request_id: 'r51-late', operation: 'resume', work_id: work.work_id, new_review_round: true, origin: 'local-cli' });
  assert.equal('reason' in round && round.reason, 'WORK_CANCELLED', 'a cancel is final');
  h.execution.jumpCalendar(60000);
  assert.equal(activations(h.execution.kinds).filter(kind => kind === 'activate-builder').length, 1, 'nothing runs again');
});

test('a credential the Harness refused to a reviewer blocks the Work at once, names its login and spends no retry and no recovery', async t => {
  const h = await harness(
    t,
    {
      captures: [capture(1, '1', true)],
      capturesOf: activation => [capture(activation, '1', true)],
      behaviour: (role, round) => (role === 'spec' && round === 1 ? 'credential' : 'clean'),
    },
    { recoveryLimit: 10 },
  );
  const work = await h.settle('credential block settled', value => value.execution?.state === 'ended' && value.execution.slot.held === false);
  const round = work.execution!.review!.rounds[0]!;
  assert.deepEqual(activations(h.execution.kinds), ['activate-builder', 'activate-standards-r1a1', 'activate-spec-r1a1'], 'never retried');
  assert.deepEqual([round.reviewers.spec.attempt ?? 1, work.budget!.recoveries.consumed, work.pendingRecovery], [1, 0, null]);
  assert.equal(h.execution.directives.length, 0, 'the unverified round never reaches the Builder');
  assert.deepEqual(
    [work.execution!.end?.outcome, work.execution!.end?.code, work.execution!.end?.cessation],
    ['failure', 'REVIEWER_CREDENTIAL_REFUSED', 'confirmed'],
  );
  const blocked = work.impediments.filter(item => item.code === 'RECOVERY_BLOCKED');
  assert.equal(blocked.length, 1);
  assert.ok(
    blocked[0]!.nextStep.includes('credential of the spec reviewer (the `credentialFile` of `models.spec`)') &&
      !blocked[0]!.nextStep.includes('models.standards') &&
      blocked[0]!.nextStep.includes('`factory login --harness claude-code`') &&
      blocked[0]!.nextStep.includes(`factory resume ${work.work_id} --new-review-round --request-id <id>`),
    blocked[0]!.nextStep,
  );
  // Once the operator fixed the credential, a new review round reviews again.
  const receipt = await h.control.accept({
    request_id: 'cc-review-credential',
    operation: 'resume',
    work_id: work.work_id,
    new_review_round: true,
    origin: 'local-cli',
  });
  assert.deepEqual(['outcome' in receipt && receipt.outcome, 'reason' in receipt && receipt.reason], ['accepted', null]);
  h.execution.jumpCalendar(60000);
  const after = await h.settle(
    'reviewed again',
    value => value.execution?.executionId !== work.execution!.executionId && value.execution?.end?.outcome === 'completed',
  );
  assert.deepEqual(after.execution!.interruption?.code, 'REVIEWER_CREDENTIAL_REFUSED');
  assert.equal(after.execution!.review!.rounds[0]!.reviewers.spec.opinion?.conclusion, 'clean');
});

test('the Harness quota of a reviewer makes the Work wait for its reset, charges nothing, then reviews only the missing role by itself', async t => {
  const resetsAt = new Date(Date.now() + 2 * 3600_000).toISOString();
  const h = await harness(t, {
    captures: [capture(1, '1', true)],
    capturesOf: activation => [capture(activation, '1', true)],
    behaviour: (role, round) => (role === 'spec' && round === 1 ? 'quota' : 'clean'),
    quotaResetsAt: resetsAt,
    credentials: { builderCredential: 'credentials/builder.json', reviewerCredentials: { spec: 'credentials/spec.json' } },
  });
  const work = await h.settle('quota wait settled', value => value.execution?.state === 'ended' && value.execution.slot.held === false);
  assert.deepEqual(activations(h.execution.kinds), ['activate-builder', 'activate-standards-r1a1', 'activate-spec-r1a1'], 'never retried');
  assert.deepEqual(
    [work.execution!.end?.code, work.impediments, work.pendingRecovery, work.budget!.recoveries.consumed],
    ['WORKER_HARNESS_QUOTA_LIMIT', [], null, 0],
    'neither a Blocker nor a recovery',
  );
  assert.deepEqual(work.bootDeferral && [work.bootDeferral.code, work.bootDeferral.notBefore], ['WORKER_HARNESS_QUOTA_LIMIT', resetsAt]);
  const quotaDetail = work.history.flatMap(item => (item.event === 'harness-quota-wait' ? [item.detail] : []))[0]!;
  assert.equal(
    quotaDetail,
    `WORKER_HARNESS_QUOTA_LIMIT; the Harness quota of credentials/spec.json waits until ${resetsAt}; ` +
      `source usage-reset; provider status 429, message "Usage limit reached"; usage query medidor esgotado até ${resetsAt}; nothing charged`,
  );
  const shown = await h.control.inspect({ kind: 'show', work_id: work.work_id });
  assert.ok('work' in shown && shown.work.dispatch.reasons.includes('HARNESS_QUOTA_WAIT'), JSON.stringify('work' in shown && shown.work.dispatch));
  assert.deepEqual(
    'work' in shown && shown.work.dispatch.quotaWait,
    { code: 'WORKER_HARNESS_QUOTA_LIMIT', until: resetsAt, credential: 'credentials/spec.json' },
    'the Reviewer credential',
  );
  // Before the reset nothing starts; at the reset the round is redone alone, the valid Standards opinion carried.
  h.execution.jumpCalendar(3600_000);
  assert.equal(activations(h.execution.kinds).length, 3);
  h.execution.jumpCalendar(3600_000);
  const after = await h.settle(
    'reviewed again',
    value => value.execution?.executionId !== work.execution!.executionId && value.execution?.end?.outcome === 'completed',
  );
  assert.deepEqual(activations(h.execution.kinds), [
    'activate-builder',
    'activate-standards-r1a1',
    'activate-spec-r1a1',
    'activate-builder',
    'activate-spec-r2a1',
  ]);
  assert.deepEqual(
    [after.execution!.mode, after.execution!.interruption?.code, after.budget!.recoveries.consumed],
    ['recovery', 'WORKER_HARNESS_QUOTA_LIMIT', 0],
  );
  const round = after.execution!.review!.rounds[0]!;
  assert.deepEqual([round.reviewers.standards.source, round.reviewers.spec.opinion?.conclusion], ['carried', 'clean']);
});

test("a reviewer's failed usage query is recorded as such in the wait's history, never as no meter exhausted", async t => {
  const resetsAt = new Date(Date.now() + 2 * 3600_000).toISOString();
  const h = await harness(t, {
    captures: [capture(1, '1', true)],
    capturesOf: activation => [capture(activation, '1', true)],
    behaviour: (role, round) => (role === 'spec' && round === 1 ? 'quota' : 'clean'),
    quotaResetsAt: resetsAt,
    usageQuery: { kind: 'failed', reason: 'invalid body' },
    credentials: { builderCredential: 'credentials/builder.json', reviewerCredentials: { spec: 'credentials/spec.json' } },
  });
  const work = await h.settle('quota wait settled', value => value.execution?.state === 'ended' && value.execution.slot.held === false);
  const detail = work.history.flatMap(item => (item.event === 'harness-quota-wait' ? [item.detail] : []))[0]!;
  assert.equal(
    detail,
    `WORKER_HARNESS_QUOTA_LIMIT; the Harness quota of credentials/spec.json waits until ${resetsAt}; ` +
      'source usage-reset; provider status 429, message "Usage limit reached"; usage query consulta falhou: invalid body; nothing charged',
  );
  assert.doesNotMatch(detail, /sem medidor esgotado/);
});

test("a reviewer's rate limit stops the round with the same wait: 60 s of its credential, nothing charged, then only the missing role reviews again", async t => {
  const h = await harness(t, {
    captures: [capture(1, '1', true)],
    capturesOf: activation => [capture(activation, '1', true)],
    behaviour: (role, round) => (role === 'spec' && round === 1 ? 'rate' : 'clean'),
    credentials: { builderCredential: 'credentials/builder.json', reviewerCredentials: { spec: 'credentials/spec.json' } },
  });
  const work = await h.settle('rate wait settled', value => value.execution?.state === 'ended' && value.execution.slot.held === false);
  assert.deepEqual(activations(h.execution.kinds), ['activate-builder', 'activate-standards-r1a1', 'activate-spec-r1a1'], 'never retried');
  assert.deepEqual(
    [work.execution!.held?.code, work.execution!.end?.code, work.impediments, work.pendingRecovery, work.budget!.recoveries.consumed],
    ['WORKER_HARNESS_RATE_LIMIT', 'WORKER_HARNESS_RATE_LIMIT', [], null, 0],
    'neither a Blocker nor a recovery',
  );
  const deferral = work.bootDeferral!;
  assert.deepEqual([deferral.code, deferral.waitSeconds, deferral.credential], ['WORKER_HARNESS_RATE_LIMIT', 60, 'credentials/spec.json']);
  const rateDetail = work.history.flatMap(item => (item.event === 'harness-rate-wait' ? [item.detail] : []))[0]!;
  assert.equal(
    rateDetail,
    `WORKER_HARNESS_RATE_LIMIT; the provider's rate limit of credentials/spec.json waits until ${deferral.notBefore}; ` +
      'source rate-backoff (60 s, rate limit 1 in a row; SDK error overloaded); provider status 429, message "[rate_limit_exceeded] Rate limit exceeded. ' +
      'Please retry after a brief wait."; usage query sem medidor esgotado; nothing charged',
  );
  const shown = await h.control.inspect({ kind: 'show', work_id: work.work_id });
  assert.ok('work' in shown && shown.work.dispatch.reasons.includes('HARNESS_RATE_WAIT'), JSON.stringify('work' in shown && shown.work.dispatch));
  assert.deepEqual(
    'work' in shown && shown.work.dispatch.quotaWait,
    { code: 'WORKER_HARNESS_RATE_LIMIT', until: deferral.notBefore, credential: 'credentials/spec.json' },
    'the Reviewer credential',
  );
  h.execution.jumpCalendar(61_000);
  const after = await h.settle(
    'reviewed again',
    value => value.execution?.executionId !== work.execution!.executionId && value.execution?.end?.outcome === 'completed',
  );
  assert.deepEqual(activations(h.execution.kinds).slice(3), ['activate-builder', 'activate-spec-r2a1']);
  assert.deepEqual(
    [after.execution!.mode, after.execution!.interruption?.code, after.budget!.recoveries.consumed],
    ['recovery', 'WORKER_HARNESS_RATE_LIMIT', 0],
  );
});

test("a reviewer's rate limit with the provider's Retry-After waits that long, not the rate wait", async t => {
  const h = await harness(t, {
    captures: [capture(1, '1', true)],
    capturesOf: activation => [capture(activation, '1', true)],
    behaviour: (role, round) => (role === 'spec' && round === 1 ? 'rate' : 'clean'),
    retryAfterSeconds: 200,
    credentials: { builderCredential: 'credentials/builder.json', reviewerCredentials: { spec: 'credentials/spec.json' } },
  });
  const work = await h.settle('rate wait settled', value => value.execution?.state === 'ended' && value.execution.slot.held === false);
  const deferral = work.bootDeferral!;
  assert.deepEqual([deferral.code, deferral.waitSeconds, deferral.credential], ['WORKER_HARNESS_RATE_LIMIT', 200, 'credentials/spec.json']);
  assert.match(work.execution!.held!.nextStep, /redone by itself after the wait its provider asked for, charging nothing/);
  const retryDetail = work.history.flatMap(item => (item.event === 'harness-rate-wait' ? [item.detail] : []))[0]!;
  assert.equal(
    retryDetail,
    `WORKER_HARNESS_RATE_LIMIT; the provider's rate limit of credentials/spec.json waits until ${deferral.notBefore}; ` +
      'source retry-after (Retry-After: 200 s); provider status 429, message "[rate_limit_exceeded] Rate limit exceeded. ' +
      'Please retry after a brief wait."; usage query sem medidor esgotado; nothing charged',
  );
});

const notPublishable = (h: Awaited<ReturnType<typeof harness>>) =>
  h.settle('incomplete review blocked', value => value.impediments.some(item => item.code === 'PUBLICATION_NOT_PUBLISHABLE'));
const questionsOf = async (h: Awaited<ReturnType<typeof harness>>, work_id: string) => {
  const shown = await h.control.inspect({ kind: 'show', work_id });
  return 'work' in shown ? shown.questions.filter(item => item.stop?.code === 'PUBLICATION_NOT_PUBLISHABLE') : [];
};
/** The Question about the not-publishable result, and the comment that asks it on the Ticket. */
async function askedAboutNotPublishable(h: Awaited<ReturnType<typeof harness>>) {
  const work = await h.settle('asked about the not-publishable result', value => value.impediments.some(item => item.code === 'QUESTION_PENDING'));
  const [question] = await questionsOf(h, work.work_id);
  const posted = h.remote.comments?.[3]?.find(item => item.body.includes(`software-factory:question:${question!.questionId}`))?.body ?? '';
  return { questionId: question!.questionId, posted };
}

test('a reviewer that does not read again, in a continued session, a required input it already read gets ONE new attempt in a new session; the verification follows', async t => {
  const h = await harness(t, {
    captures: [capture(1, '1'), capture(2, '2', true)],
    behaviour: (role, round, attempt) => (role === 'spec' && round === 2 && attempt === 1 ? 'unread' : 'clean'),
  });
  const executionId = h.work.execution!.executionId;
  assert.deepEqual(activations(h.execution.kinds), [
    'activate-builder',
    'activate-standards-r1a1',
    'activate-spec-r1a1',
    'activate-standards-r2a1',
    'activate-spec-r2a1',
    'activate-spec-r2a2',
  ]);
  const spec = (attempt: number) => h.execution.invocations.find(item => item.context.invocationId === `spec-${executionId}-r2a${attempt}`)!;
  assert.equal(spec(1).review!.continueFrom, `/sessions/spec-${executionId}-r1a1.jsonl`, 'round 2 continued the round 1 session');
  assert.equal(spec(2).review!.continueFrom, undefined, 'the new attempt starts a new session, which reads its inputs again');
  const round = h.work.execution!.review!.rounds[1]!;
  assert.deepEqual([round.conclusion, round.reviewers.spec.attempt, round.reviewers.spec.retry?.after], ['clean', 2, 'REQUIRED_INPUT_NOT_FULLY_READ']);
  assert.deepEqual(
    round.reviewers.spec.attempts?.map(item => [item.attempt, item.opinion?.conclusion]),
    [[1, 'incomplete']],
  );
  assert.ok(
    h.shown!.history.some(
      item => item.event === 'reviewer-retried' && 'detail' in item && item.detail === 'r2:spec:a2:after:REQUIRED_INPUT_NOT_FULLY_READ:wait:5s:retry:1/2',
    ),
  );
  assert.equal(h.work.execution!.review!.verification!.reasons.includes('REVIEW_INCOMPLETE'), false, 'the verification follows on the complete round');
});

test('incomplete twice for an unread input: no further retry, a visible block names the reviewer, the file and the next step; a new review round reviews again', async t => {
  const h = await harness(
    t,
    {
      captures: [capture(1, '1'), capture(2, '2', true)],
      capturesOf: activation => (activation === 1 ? [capture(1, '1'), capture(2, '2', true)] : [capture(3, '2', true)]),
      behaviour: (role, round) => (role === 'spec' && round === 2 ? 'unread' : 'clean'),
    },
    { recoveryLimit: 10 },
  );
  const work = await notPublishable(h);
  assert.deepEqual(
    activations(h.execution.kinds).filter(kind => kind.includes('spec-r2')),
    ['activate-spec-r2a1', 'activate-spec-r2a2'],
  );
  assert.ok(work.execution!.review!.verification!.reasons.includes('REVIEW_INCOMPLETE'));
  const blocked = work.impediments.find(item => item.code === 'PUBLICATION_NOT_PUBLISHABLE')!;
  for (const expected of [
    'REVIEW_INCOMPLETE',
    'spec reviewer: REQUIRED_INPUT_NOT_FULLY_READ (/artifacts/review/r2/unstaged.patch)',
    `factory resume ${work.work_id} --new-review-round --request-id <id>`,
    `factory update-scope ${work.work_id}`,
  ])
    assert.ok(blocked.nextStep.includes(expected), `${expected} in: ${blocked.nextStep}`);
  const asked = (await askedAboutNotPublishable(h)).questionId;
  const receipt = await h.control.accept({
    request_id: 'incomplete-round',
    operation: 'resume',
    work_id: work.work_id,
    new_review_round: true,
    origin: 'local-cli',
  });
  assert.deepEqual(['outcome' in receipt && receipt.outcome, 'reason' in receipt && receipt.reason], ['accepted', null]);
  assert.equal((await questionsOf(h, work.work_id)).find(item => item.questionId === asked)!.state, 'withdrawn', 'the command decided it');
  h.execution.jumpCalendar(60000);
  const after = await h.settle(
    'recovery reviewed and completed',
    value => value.execution?.executionId !== work.execution!.executionId && value.execution?.end?.outcome === 'completed',
  );
  assert.deepEqual(after.execution!.interruption, {
    previousExecutionId: work.execution!.executionId,
    reason: 'OPERATIONAL_RECOVERY',
    code: 'REVIEW_INCOMPLETE',
  });
  assert.deepEqual(
    [after.execution!.review!.rounds[0]!.conclusion, after.execution!.review!.verification!.reasons.includes('REVIEW_INCOMPLETE')],
    ['clean', false],
  );
});

test('an opinion incomplete for another reason is not retried automatically; the developer is asked, and continue reviews again in a new round', async t => {
  const h = await harness(
    t,
    {
      captures: [capture(1, '1', true)],
      capturesOf: activation => (activation === 1 ? [capture(1, '1', true)] : [capture(2, '1', true)]),
      behaviour: (role, round) => (role === 'spec' && round === 1 ? 'limited' : 'clean'),
    },
    { recoveryLimit: 0 },
  );
  const work = await notPublishable(h);
  assert.deepEqual(activations(h.execution.kinds), ['activate-builder', 'activate-standards-r1a1', 'activate-spec-r1a1']);
  const blocked = work.impediments.find(item => item.code === 'PUBLICATION_NOT_PUBLISHABLE')!;
  assert.ok(blocked.nextStep.includes('spec reviewer: REVIEWER_DECLARED_LIMITATION'), blocked.nextStep);
  assert.ok(blocked.nextStep.includes('--new-review-round'), blocked.nextStep);
  const { questionId, posted } = await askedAboutNotPublishable(h);
  assert.match(posted, /nothing was published: the result of its Execution is not verified \(.*VERIFICATION:REVIEW_INCOMPLETE/);
  assert.match(posted, /continue\n  reviews the work again in a new review round/);
  assert.doesNotMatch(posted, /factory resume/, 'the Ticket names only the tracker act');
  h.remote.comments![3]!.push(comment(`/factory answer ${questionId} continue`, { id: 501, login: 'operator-one', type: 'User' }));
  h.execution.jumpCalendar(60000);
  const after = await h.settle(
    'reviewed again after continue',
    value => value.execution?.executionId !== work.execution!.executionId && value.execution?.end?.outcome === 'completed',
  );
  assert.deepEqual(after.execution!.interruption, {
    previousExecutionId: work.execution!.executionId,
    reason: 'OPERATIONAL_RECOVERY',
    code: 'PUBLICATION_NOT_PUBLISHABLE',
  });
  assert.deepEqual(
    [after.execution!.review!.verification!.reasons.includes('REVIEW_INCOMPLETE'), after.budget!.recoveries.granted],
    [false, 1],
    'a new round with complete opinions; the same answer granted the recovery it needed',
  );
});

test('issue #3 (labeled, with a foreign draft PR attached) is held FOREIGN_PULL_REQUEST — no Work, no Slot — and only #6 runs', async t => {
  const remote: Remote = { issues: [remoteIssue(3), remoteIssue(6)], pulls: { 3: [foreignPull(5, { state: 'open' })] } };
  const h = await harness(
    t,
    { captures: [capture(1, '1', true)], behaviour: (role, _round, attempt) => (role === 'spec' && attempt === 1 ? 'fail' : 'clean') },
    {},
    { remote, ticket: 6 },
  );
  assert.deepEqual(
    h.list.works.map(item => item.ticket.number),
    [6],
    'the held Ticket never becomes a Work (nothing reserved, no Slot)',
  );
  const held = h.list.polling.repositories[0]!.candidates!.find(item => item.ticket.number === 3)!;
  assert.deepEqual([held.outcome, held.outcome === 'held' && held.holds[0]!.code], ['held', 'FOREIGN_PULL_REQUEST']);
  assert.deepEqual([h.work.execution!.state, h.work.execution!.slot.held, h.work.execution!.review!.rounds[0]!.reviewers.spec.attempt], ['ended', false, 2]);
});

test('reconciliation settles an outstanding reviewer retry reservation recorded before retries left the Work recoveries: receipt consumes once, proven absence releases, uncertainty keeps', () => {
  const make = () => {
    const reviewer = (role: 'standards' | 'spec', attempt: number) => ({
      invocationId: `${role}-e1-r1a${attempt}`,
      state: 'started',
      receiptId: 'r',
      opinion: null,
      cessation: null,
    });
    const spec = { ...reviewer('spec', 2), charge: { counter: 'recoveries', state: 'reserved', settledAt: null } } as ReviewerView;
    const execution = {
      executionId: 'e1',
      review: { rounds: [{ round: 1, reviewers: { standards: reviewer('standards', 1), spec } }] },
    } as unknown as ExecutionView;
    const work = { budget: { recoveries: { limit: 3, granted: 0, consumed: 0, reserved: 'spec-e1-r1a2' } }, history: [] } as unknown as WorkRecord;
    return { execution, work, reviewer: spec };
  };
  const consumed = make();
  assert.deepEqual(pendingReviewerReservations(consumed.execution), [{ round: 1, role: 'spec', invocationId: 'spec-e1-r1a2' }]);
  assert.deepEqual(settleReviewerReservations(consumed.work, consumed.execution, { cessation: 'confirmed', receipt: () => ({ kind: 'receipt', id: 'r9' }) }), [
    { invocationId: 'spec-e1-r1a2', outcome: 'consumed' },
  ]);
  assert.deepEqual(
    [consumed.work.budget!.recoveries.consumed, consumed.work.budget!.recoveries.reserved, consumed.reviewer.charge?.state, consumed.reviewer.receiptId],
    [1, null, 'consumed', 'r'],
  );
  assert.deepEqual(
    settleReviewerReservations(consumed.work, consumed.execution, { cessation: 'confirmed', receipt: () => ({ kind: 'receipt', id: 'r9' }) }),
    [],
    'consumed once',
  );
  const released = make();
  settleReviewerReservations(released.work, released.execution, { cessation: 'confirmed', receipt: () => ({ kind: 'absent' }) });
  assert.deepEqual(
    [released.work.budget!.recoveries.consumed, released.work.budget!.recoveries.reserved, released.reviewer.charge?.state],
    [0, null, 'released'],
  );
  for (const input of [
    { cessation: 'confirmed' as const, receipt: () => ({ kind: 'uncertain' as const, code: 'X' }) },
    { cessation: 'unconfirmed' as const, receipt: () => ({ kind: 'absent' as const }) },
  ]) {
    const kept = make();
    assert.deepEqual(settleReviewerReservations(kept.work, kept.execution, input), [{ invocationId: 'spec-e1-r1a2', outcome: 'kept' }]);
    assert.deepEqual([kept.work.budget!.recoveries.reserved, kept.reviewer.charge?.state], ['spec-e1-r1a2', 'reserved'], 'never settled by guess');
  }
});

const credentialWaitsOf = async (control: Control) =>
  ((await control.inspect({ kind: 'status' })) as ControlStatus).credentialWaits?.map(item => [item.credential, item.state, item.until]) ?? [];

test('two reviewers that exhaust A and B in the same round leave two waits, each with its own deadline, and the round redoes only after both', async t => {
  const aUntil = new Date(Date.now() + 2 * 3600_000).toISOString();
  const bUntil = new Date(Date.now() + 3 * 3600_000).toISOString();
  const h = await harness(t, {
    captures: [capture(1, '1', true)],
    capturesOf: activation => [capture(activation, '1', true)],
    behaviour: (_role, round) => (round === 1 ? 'quota' : 'clean'),
    quotaResetsAt: role => (role === 'standards' ? aUntil : bUntil),
    credentials: { builderCredential: 'credentials/builder.json', reviewerCredentials: { standards: 'credentials/a.json', spec: 'credentials/b.json' } },
  });
  const work = await h.settle('both waits settled', value => value.execution?.state === 'ended' && value.execution.slot.held === false);
  assert.deepEqual(activations(h.execution.kinds), ['activate-builder', 'activate-standards-r1a1', 'activate-spec-r1a1'], 'neither is retried');
  assert.deepEqual([work.impediments, work.pendingRecovery, work.budget!.recoveries.consumed], [[], null, 0], 'neither a Blocker nor a recovery');
  assert.deepEqual(await credentialWaitsOf(h.control), [
    ['credentials/a.json', 'exhausted', aUntil],
    ['credentials/b.json', 'exhausted', bUntil],
  ]);
  // Only the wait of the reviewer that stopped the round is the Work's own; the other is the credential's, whoever its Work is.
  assert.equal(work.bootDeferral?.credential, 'credentials/a.json');
  const status = (await h.control.inspect({ kind: 'status' })) as ControlStatus;
  assert.deepEqual(
    status.credentialWaits![1]!.waits.map(item => [item.reason, item.until, item.source]),
    [['quota', bUntil, 'usage-reset']],
  );
  // At the deadline of A the Work still waits for B: the latest end of the credentials of the Builder and both Reviewers holds the dispatch.
  h.execution.jumpCalendar(2 * 3600_000 + 1000);
  const shown = await h.control.inspect({ kind: 'show', work_id: work.work_id });
  assert.deepEqual('work' in shown && shown.work.dispatch.quotaWait, { code: 'WORKER_HARNESS_QUOTA_LIMIT', until: bUntil, credential: 'credentials/b.json' });
  assert.deepEqual(await credentialWaitsOf(h.control), [['credentials/b.json', 'exhausted', bUntil]]);
  assert.equal(activations(h.execution.kinds).length, 3, 'nothing starts while B waits');
  h.execution.jumpCalendar(3600_000);
  const after = await h.settle(
    'reviewed again',
    value => value.execution?.executionId !== work.execution!.executionId && value.execution?.end?.outcome === 'completed',
  );
  assert.deepEqual([after.budget!.recoveries.consumed, after.execution!.review!.rounds[0]!.reviewers.standards.opinion?.conclusion], [0, 'clean']);
  assert.deepEqual(await credentialWaitsOf(h.control), []);
});

test('a credential the Harness refused to Standards blocks the Work but erases no wait: the quota of Spec stays, and another Work sees it', async t => {
  const resetsAt = new Date(Date.now() + 2 * 3600_000).toISOString();
  const remote: Remote = { pulls: {}, issues: [remoteIssue(3)], comments: { 3: [] } };
  const h = await harness(
    t,
    {
      captures: [capture(1, '1', true)],
      capturesOf: activation => [capture(activation, '1', true)],
      behaviour: (role, round) => (round === 1 ? (role === 'standards' ? 'credential' : 'quota') : 'clean'),
      quotaResetsAt: resetsAt,
      credentials: { builderCredential: 'credentials/builder.json', reviewerCredentials: { standards: 'credentials/a.json', spec: 'credentials/b.json' } },
    },
    {},
    { remote },
  );
  const work = await h.settle(
    'credential refused',
    value => value.execution?.end?.code === 'REVIEWER_CREDENTIAL_REFUSED' && value.execution.slot.held === false,
  );
  assert.deepEqual(
    [work.execution!.end?.code, work.impediments.map(item => item.code), work.pendingRecovery, work.budget!.recoveries.consumed],
    ['REVIEWER_CREDENTIAL_REFUSED', ['RECOVERY_BLOCKED'], null, 0],
    'the Block of Standards is the reaction of the Work',
  );
  assert.deepEqual(await credentialWaitsOf(h.control), [['credentials/b.json', 'exhausted', resetsAt]], 'the wait of Spec stays');
  // Another request of the Installation uses the same credentials: it sees the wait of Spec and starts nothing.
  remote.issues.push(remoteIssue(4));
  const other = await until(
    'the other request held by the wait of Spec',
    async () => {
      if (h.time.isSleeping()) h.time.advance();
      const value = ((await h.control.inspect({ kind: 'list' })) as ListView).works.find(item => item.ticket.number === 4);
      return value?.dispatch.reasons.includes('HARNESS_QUOTA_WAIT') ? value : undefined;
    },
    5,
  );
  assert.deepEqual(other.dispatch.quotaWait, { code: 'WORKER_HARNESS_QUOTA_LIMIT', until: resetsAt, credential: 'credentials/b.json' });
  assert.equal(activations(h.execution.kinds).length, 3, 'the other request started nothing');
});

const creditsCode = 'WORKER_HARNESS_CREDITS_EXHAUSTED';
const reviewers = {
  builderCredential: 'credentials/builder.json',
  reviewerCredentials: { standards: 'credentials/a.json', spec: 'credentials/b.json' },
} as const;

test('a reviewer without credits waits the fixed hour of its credential, charges no retry nor recovery, and the redone round reviews only the missing role', async t => {
  const h = await harness(t, {
    captures: [capture(1, '1', true)],
    capturesOf: activation => [capture(activation, '1', true)],
    behaviour: (role, round) => (role === 'spec' && round === 1 ? 'credits' : 'clean'),
    credentials: reviewers,
  });
  const work = await h.settle('credits wait settled', value => value.execution?.state === 'ended' && value.execution.slot.held === false);
  assert.deepEqual(activations(h.execution.kinds), ['activate-builder', 'activate-standards-r1a1', 'activate-spec-r1a1'], 'never retried');
  assert.deepEqual([work.execution!.end?.code, work.impediments, work.pendingRecovery, work.budget!.recoveries.consumed], [creditsCode, [], null, 0]);
  const deferral = work.bootDeferral!;
  assert.deepEqual([deferral.code, deferral.waitSeconds, deferral.credential], [creditsCode, 3600, 'credentials/b.json']);
  assert.match(work.execution!.held!.nextStep, /redone by itself after the fixed wait, charging nothing/);
  assert.deepEqual(
    (await credentialWaitsOf(h.control)).map(item => [item[0], item[1]]),
    [['credentials/b.json', 'exhausted']],
  );
  h.execution.jumpCalendar(3600_000 + 1000);
  const after = await h.settle(
    'reviewed again',
    value => value.execution?.executionId !== work.execution!.executionId && value.execution?.end?.outcome === 'completed',
  );
  assert.deepEqual(activations(h.execution.kinds).slice(3), ['activate-builder', 'activate-spec-r2a1']);
  const round = after.execution!.review!.rounds[0]!;
  assert.deepEqual([after.budget!.recoveries.consumed, round.reviewers.standards.source, round.reviewers.spec.attempt ?? 1], [0, 'carried', 1]);
});

test('a reviewer limited by the provider again and again waits longer each time, past its two automatic retries, and the valid Standards opinion survives them', async t => {
  const h = await harness(
    t,
    {
      captures: [capture(1, '1', true)],
      capturesOf: activation => [capture(activation, '1', true)],
      behaviour: (role, round) => (role === 'spec' && round <= 7 ? 'rate' : 'clean'),
      credentials: reviewers,
    },
    { recoveryLimit: 1 },
  );
  let work = await h.settle('the first rate wait', value => value.execution?.state === 'ended' && value.execution.slot.held === false);
  const waited: number[] = [];
  for (let round = 1; round <= 7; round++) {
    const deferral = work.bootDeferral!;
    waited.push(deferral.waitSeconds);
    assert.deepEqual([work.execution!.end?.code, work.impediments, work.budget!.recoveries.consumed], ['WORKER_HARNESS_RATE_LIMIT', [], 0], `round ${round}`);
    const failedExecution = work.execution!.executionId;
    h.execution.jumpCalendar(deferral.waitSeconds * 1000 + 1000);
    work = await h.settle(
      `round ${round + 1}`,
      value => value.execution?.executionId !== failedExecution && value.execution?.state === 'ended' && value.execution.slot.held === false,
    );
  }
  assert.deepEqual(waited, [60, 120, 240, 480, 960, 3600, 3600]);
  assert.equal(work.execution!.end?.outcome, 'completed');
  assert.deepEqual([work.budget!.recoveries.consumed, work.impediments.filter(item => item.code !== 'PUBLICATION_NOT_PUBLISHABLE')], [0, []]);
  const attempts = activations(h.execution.kinds).filter(kind => kind.startsWith('activate-spec'));
  assert.deepEqual(
    attempts,
    [1, 2, 3, 4, 5, 6, 7, 8].map(round => `activate-spec-r${round}a1`),
    'a first attempt every time: the provider never spent a retry',
  );
  assert.equal(work.execution!.review!.rounds[0]!.reviewers.standards.source, 'carried');
});

test('a model the Harness does not know stops the round for the Operator: no retry, no wait, no switch, nothing charged', async t => {
  const h = await harness(t, {
    captures: [capture(1, '1', true)],
    capturesOf: activation => [capture(activation, '1', true)],
    behaviour: role => (role === 'spec' ? 'model' : 'clean'),
    credentials: reviewers,
  });
  const work = await h.settle(
    'stopped for the Operator',
    value => value.execution?.end?.code === 'REVIEWER_MODEL_NOT_FOUND' && value.execution.slot.held === false,
  );
  h.execution.jumpCalendar(24 * 3600_000);
  await h.settle('a day later', value => value.impediments.length > 0);
  assert.deepEqual(activations(h.execution.kinds), ['activate-builder', 'activate-standards-r1a1', 'activate-spec-r1a1'], 'never retried nor started again');
  assert.deepEqual([work.pendingRecovery, work.budget!.recoveries.consumed, work.bootDeferral ?? null], [null, 0, null]);
  assert.deepEqual(await credentialWaitsOf(h.control), [], 'no wait is recorded for a model that does not exist');
  const [blocked] = work.impediments;
  assert.deepEqual([work.impediments.length, blocked!.code, blocked!.owner], [1, 'RECOVERY_BLOCKED', 'developer']);
  assert.match(
    blocked!.nextStep,
    /does not know the model of the spec reviewer \(`models.spec`\) \(REVIEWER_MODEL_NOT_FOUND\).*nothing is retried and no other model is tried/,
  );
  assert.ok(blocked!.nextStep.includes(`factory resume ${work.work_id} --new-review-round --request-id <id>`), blocked!.nextStep);
});

test('after the wait of Spec, a changed proposal is reviewed again by both roles: the Standards opinion of the old one is not carried', async t => {
  const resetsAt = new Date(Date.now() + 2 * 3600_000).toISOString();
  const h = await harness(t, {
    captures: [capture(1, '1', true)],
    capturesOf: activation => [capture(activation, activation === 1 ? '1' : '2', true)],
    behaviour: (role, round) => (role === 'spec' && round === 1 ? 'quota' : 'clean'),
    quotaResetsAt: resetsAt,
    credentials: reviewers,
  });
  const work = await h.settle('quota wait settled', value => value.execution?.state === 'ended' && value.execution.slot.held === false);
  h.execution.jumpCalendar(2 * 3600_000 + 1000);
  const after = await h.settle(
    'reviewed again',
    value => value.execution?.executionId !== work.execution!.executionId && value.execution?.end?.outcome === 'completed',
  );
  assert.deepEqual(
    activations(h.execution.kinds).slice(3),
    ['activate-builder', 'activate-standards-r2a1', 'activate-spec-r2a1'],
    'both roles review the new proposal',
  );
  assert.deepEqual([after.budget!.recoveries.consumed, after.execution!.review!.rounds[0]!.reviewers.standards.source], [0, 'notification']);
});

test('the Builder wait between two rounds does not lose the valid Standards opinion: the round after it carries it from the Execution that reviewed', async t => {
  const h = await harness(t, {
    captures: [capture(1, '1', true)],
    capturesOf: activation => [capture(activation === 1 ? 1 : 2, '1', true)],
    behaviour: (role, round) => (role === 'spec' && round === 1 ? 'rate' : 'clean'),
    builderFailure: activation => (activation === 2 ? 'WORKER_HARNESS_RATE_LIMIT' : undefined),
    credentials: reviewers,
  });
  const first = await h.settle('Spec limited', value => value.execution?.state === 'ended' && value.execution.slot.held === false);
  h.execution.jumpCalendar(61_000);
  const second = await h.settle(
    'the Builder limited',
    value => value.execution?.executionId !== first.execution!.executionId && value.execution?.state === 'ended' && value.execution.slot.held === false,
  );
  assert.equal(second.execution!.end?.code, 'WORKER_HARNESS_RATE_LIMIT');
  assert.deepEqual(second.execution!.review?.rounds ?? [], [], 'it reviewed nothing');
  h.execution.jumpCalendar(3 * 3600_000);
  const third = await h.settle(
    'reviewed again',
    value => value.execution?.executionId !== second.execution!.executionId && value.execution?.end?.outcome === 'completed',
  );
  assert.deepEqual(activations(h.execution.kinds).slice(-2), ['activate-builder', 'activate-spec-r2a1'], 'only Spec reviews again');
  assert.deepEqual([third.budget!.recoveries.consumed, third.execution!.review!.rounds[0]!.reviewers.standards.source], [0, 'carried']);
});
