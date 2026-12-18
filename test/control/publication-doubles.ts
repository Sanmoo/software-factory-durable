// Shared doubles of the ticket 14 flow/composition tests: a scripted Builder emitting ticket 13 captures (round 1 with a gate, then the
// Host's closing capture), clean scripted reviewers, Sandbox lifecycle/identity and Builder credentials. Never a real VM/worker/model.
import assert from 'node:assert/strict';
import type { AdapterExecutionPorts, Control } from '../../src/control/types.js';
import type {
  DeclaredGate,
  FindingTreatment,
  IncorporationSummary,
  ProposalHandoff,
  ProposalIdentity,
  ReviewFinding,
  ReviewerNote,
  ReviewOpinion,
} from '../../src/contracts/index.js';
import type { PullRequestCandidate } from '../../src/code-repository/index.js';
import { createHash } from 'node:crypto';
import {
  builderToolNames,
  compareSessionProfile,
  pushDenied,
  type BuilderDirective,
  type PushPolicy,
  type HandoffEvent,
  type Invocation,
  type WorkerQuestion,
  type WorkerSessionRef,
} from '../../src/workers/index.js';
import { checkpointCommitLimit, type CheckpointOutcome, type PreservationObservation } from '../../src/contracts/index.js';
import { emptyChannelReport, lastingEnvironment, reachable, type Remote, writtenContext } from './doubles.js';
import { observedPull, summary } from './readiness-fixtures.js';
export { summary };

export const app = { login: 'factory-app[bot]', id: 41898282 };
/** The Builder policies of the doubles' `ports.builder` that decide a session's tool set. */
const builderPolicies = { skillPack: 'factory-skills-v6', copyOutput: true, editSourceMaxBytes: 8192 };
const sessionProfile = { sdkProfile: 'pi-1.8.0', providerId: 'openai', modelId: 'gpt-6-luna' };
/**
 * The session ref the Workers double returns for its n-th Builder activation. As the real Workers do (`observePreservedSession`), the
 * profile's tool set is DERIVED from the activation's policies with the real `builderToolNames`: `handoff` is there only for an activation
 * launched with the handoff policy (the working one, under review), `read_ticket` for every activation but the one that publishes. The
 * default is that working activation.
 */
export const sessionRef = (
  n: number,
  policies: Parameters<typeof builderToolNames>[0] = { ...builderPolicies, handoff: true, ticket: true },
): WorkerSessionRef => ({
  ref: `r/boot${n}/w-abc/profile/sessions/s${n}.jsonl`,
  sessionId: `5e55a0b0-0000-4000-8000-${String(n).padStart(12, '0')}`,
  sha256: String(n).repeat(64).slice(0, 64),
  bytes: 100 + n,
  format: 'pi-session-jsonl-v3',
  profile: { ...sessionProfile, skillPack: policies.skillPack ?? null, tools: builderToolNames(policies) },
});
/** The usage port of the Workers facet. */
type ObserveUsage = NonNullable<AdapterExecutionPorts['workers']['observeUsage']>;
/**
 * The usage port over the sessions a test doubles, each by its ref or file: one verified entry per cost, with the catalog estimate given;
 * a session it does not double is unavailable.
 */
export const usageDouble =
  (sessions: Record<string, { sessionId: string; costs: Record<string, number> }>): ObserveUsage =>
  async ({ session }) => {
    const found = sessions['ref' in session ? session.ref : 'file' in session ? session.file : ''];
    if (!found) return { state: 'unavailable', code: 'SESSION_NOT_DOUBLED' };
    const tokens = { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, total: 15 };
    const entries = Object.entries(found.costs).map(([id, cost]) => ({ id, provider: 'openai', model: 'gpt-6-luna', outcome: 'ok' as const, tokens, cost }));
    return { state: 'read', sessionId: found.sessionId, entries, malformed: 0, integrity: 'verified' };
  };
/** The reason the scripted Builder gives for a gate it declares as failed or not run (the PR section must carry it). */
export const failedGateReason = 'duas asserções falham no smoke';
/** The section of the Workflow patch a publication request gives whole, which the description copies; empty when the request gives none. */
export function workflowPatchSectionOf(prompt: string): string[] {
  const lines = prompt.split('\n');
  const start = lines.findIndex(line => line.startsWith('Workflow patch ('));
  if (start < 0) return [];
  const fence = lines[start + 1]!;
  return lines.slice(
    start + 2,
    lines.findIndex((line, at) => at > start + 1 && line === fence),
  );
}
export const gate = (outcome: DeclaredGate['outcome']): DeclaredGate => ({
  id: 't1',
  source: '/artifacts/spec/v1/ticket.json#validation',
  command: 'check t1',
  cwd: '/workspace',
  requiredCheck: null,
  outcome,
  reason: outcome === 'passed' ? null : failedGateReason,
});
export type Activation = {
  prompt: string;
  /** The Execution base the real Workers facade receives as `factoryBase`. */
  factoryBase: string | undefined;
  phaseId: string;
  executionId: string;
  continuation: unknown;
  handoff: unknown;
  editSourceMaxBytes: unknown;
  token: string;
  pushPolicy?: unknown;
  /** The whole Ticket the activation serves with read_ticket. */
  ticket?: string | undefined;
  /** The Builder system prompt the composition's `builderPrompt` chose for this session, when the doubles are given one. */
  systemPrompt?: string;
};
/** One Builder activation: an implementation with one review round + the closing capture (ticket 13), or a direct publication. */
export type Script =
  | {
      kind: 'implement';
      head: string;
      gate?: DeclaredGate['outcome'];
      committed?: boolean;
      /** Ticket 21: what the Host capture's ancestry check reports for the authorized tip (default: preserved); `during` runs at activation. */
      preserves?: boolean;
      during?: (remote: Remote, activation: Activation) => void;
      /** Real run q21-human-v4: the worker fails at once with this code (e.g. WORKER_INTERRUPTED after WORKER_PROVIDER_UNAVAILABLE). */
      failure?: string;
      /** A Host closing capture that failed with this code: a Work with nothing publishable, and no gate to blame for it. */
      closingFailure?: string;
      /** ADR 0011: the Builder pushes `head` to its Work branch with its one push (no force) before it returns control. */
      pushes?: boolean;
      /** What a reconciliation's Builder declares with its handoff of the human change it incorporated. */
      incorporation?: IncorporationSummary;
      /** The `git patch-id --stable` of its captures (default: none recorded). */
      patchId?: string;
      /** What every capture of its handoffs also reads: the Workflow patch in the artifact area and the tree of the workflow directory. */
      capture?: Pick<ProposalHandoff, 'workflowPatch' | 'workflowsTree'>;
      /** The Builder keeps working until this settles, before its first handoff: what happens meanwhile happens during the Execution. */
      hold?: Promise<void>;
      /** What the Builder declares about the round's findings with its handoff (default: none). */
      treatments?: FindingTreatment[];
      /**
       * The heads of its handoffs before the closing capture, each with the merge commits its capture reports in its own range (default: one
       * handoff of `head`, none); the guest holds each head as it is captured, and `head` stays the one it starts from.
       */
      handoffs?: { head: string; merges?: string[] }[];
      /**
       * A `boot-swap` directive is taken, and the Builder yields at its next step once a directive resumes it (never while
       * suspended for review), as its Host does.
       */
      swaps?: true;
    }
  | {
      kind: 'publish';
      publish: (remote: Remote, activation: Activation) => void | Promise<void>;
      end: 'success' | 'failure' | 'receipt-lost';
      /** The Host refuses to continue the session this activation is given (an incompatible profile): the next script runs in a fresh one. */
      refusesContinuation?: true;
    }
  /** The Builder of a Description gate refusal: it corrects the body of the own pull request, as its `gh api` PATCH would. */
  | { kind: 'describe'; edit: (remote: Remote, activation: Activation) => void; end: 'success' | 'refused' }
  /** v2 ticket 07: the Builder asks the human (no handoff happened) leaving `head` checked out in the guest. */
  | {
      kind: 'ask';
      head: string;
      question: string;
      questionId: string;
      /** ADR 0011: the Builder pushes `head` to its Work branch with its one push before it asks. */
      pushes?: boolean;
      /** v2 ticket 13: what the Builder does before it asks (for example a push of what it concluded). */ during?: (
        remote: Remote,
        activation: Activation,
      ) => void;
    }
  /**
   * v2 ticket 09: the Builder works (leaving `head` checked out and `dirty` uncommitted paths) until it yields for a boot swap: at the
   * Host's `boot-swap` directive (`directive`), only once the sandbox interrupted its call (`interrupt`), or never (`never`: it runs until
   * its activation is interrupted).
   */
  | {
      kind: 'work';
      head: string;
      dirty?: number;
      yields: 'directive' | 'interrupt' | 'never';
      /** The first `boot-swap` directives that are NOT delivered (the worker's channel did not answer). */ undelivered?: number;
    }
  /** v2 ticket 12: the Builder works (leaving `head` checked out in the guest) and never returns; only its interruption ends it. */
  | { kind: 'hang'; head: string };
/** v2 ticket 07: what the guest of the double holds, as the preservation program would report it (the remote tip is read from `Remote`). */
export type GuestWorkspace = {
  head: string | null;
  /** The branch the guest checkout is on; absent keeps it on the Work branch. */
  branch?: string | null;
  modified: number;
  untracked: number;
  stashes: number;
  remoteDown: boolean;
  /** How many `.github/workflows/` paths the commits to send change, as the program lists them when asked (none when absent). */
  workflowsChanged?: number;
  /** What the guest's checkpoint program answers instead of publishing the workspace (a secret, a stash that does not apply, a branch that refuses). */
  checkpointAnswer?: Exclude<CheckpointOutcome, { status: 'pushed' }>;
  /** What the guest's checkpoint program says it left out of the checkpoint it published (stash entries that do not apply on top of it). */
  checkpointUnkept?: string;
  /** v2 ticket 08 (decision 3D): what the sandbox reports it re-sent into `/artifacts` of every boot after the first one. */
  restored?: { restored: string[]; from: string | null; lost: string[] };
};
/** The commit the guest's checkpoint program publishes. */
export const checkpointCommit = 'd'.repeat(40);
/** v2 ticket 07: the Builder commits what is pending as WIP `head` and pushes it to its branch with the one push its activation names. */
export const pushWip = (guest: GuestWorkspace, head: string) => (remote: Remote, activation: Activation) => {
  const branch = /HEAD:refs\/heads\/(\S+)/.exec(activation.prompt)![1]!;
  Object.assign(guest, { head, modified: 0, untracked: 0, stashes: 0 });
  (remote.refs ??= {})[branch] = head;
};

/** The marker line an instruction tells the Builder to start the body with. */
export const instructedMarker = (prompt: string) => /^(<!-- software-factory:work:[0-9a-f-]{36} head:[0-9a-f]{40} -->)$/m.exec(prompt)![1]!;
export const facts = (prompt: string) => ({
  workId: /Work ([0-9a-f-]{36})/.exec(prompt)![1]!,
  branch: /your branch (\S+);/.exec(prompt)![1]!,
  head: /verified commit ([0-9a-f]{40})/.exec(prompt)![1]!,
  marker: instructedMarker(prompt),
});
/** A conformant description of the own PR that starts with `marker`. */
export const ownBody = (marker: string) => [marker, '## Summary', 'Adds the note. Closes #3', '## Validation', 'Gate t1 passed.', '## Risk', 'Low.'].join('\n');
/** The body with its first line replaced by `marker`, as the Builder updates the description of the own PR it publishes again. */
export const withMarker = (body: string | null, marker: string) => [marker, ...(body ?? '').split('\n').slice(1)].join('\n');
export const ownPull = (workId: string, branch: string, head: string, overrides: Partial<PullRequestCandidate> = {}): PullRequestCandidate => ({
  pullRequestId: 9004,
  nodeId: 'PR_node4',
  number: 4,
  url: 'https://github.com/acme/project/pull/4',
  state: 'open',
  merged: false,
  headRef: branch,
  headRepositoryId: 3,
  headSha: head,
  baseRef: 'main',
  draft: true,
  author: { id: app.id, login: app.login, type: 'Bot' },
  association: ['closing-reference', 'known-branch'],
  body: ownBody(`<!-- software-factory:work:${workId} head:${head} -->`),
  ...overrides,
});
/**
 * The Builder's direct publication with a body of its own: the conformance rules of the description are the Factory's to judge, so the body
 * a publication writes is the test's.
 */
export const publishOwnWithBody = (body: (marker: string) => string) => (remote: Remote, activation: Activation) => {
  const { workId, branch, head, marker } = facts(activation.prompt);
  (remote.refs ??= {})[branch] = head;
  const pull = ownPull(workId, branch, head, { body: body(marker) });
  const index = (remote.pulls[3] ?? []).findIndex(item => item.headRef === branch);
  if (index >= 0) remote.pulls[3]![index] = pull;
  else remote.pulls[3] = [...(remote.pulls[3] ?? []), pull];
};
/** The Builder's correction of the description: it replaces the body of the own pull request the correction names, as its `gh api` PATCH does. */
export const correctBody = (body: (marker: string) => string) => (remote: Remote, activation: Activation) => {
  const number = Number(/your own pull request #(\d+)/.exec(activation.prompt)![1]);
  const branch = /your branch (\S+);/.exec(activation.prompt)![1];
  const pull = (remote.pulls[3] ?? []).find(item => item.headRef === branch)!;
  assert.equal(pull.number, number);
  pull.body = body(instructedMarker(activation.prompt));
};
/** The Builder's direct publication as the remote sees it: its own branch at the verified commit and its own draft PR (or the update of it). */
export const publishOwn =
  (overrides: Partial<PullRequestCandidate> = {}) =>
  (remote: Remote, activation: Activation) => {
    const { workId, branch, head, marker } = facts(activation.prompt);
    (remote.refs ??= {})[branch] = head;
    const existing = (remote.pulls[3] ?? []).find(item => item.headRef === branch && !overrides.number);
    if (existing) Object.assign(existing, { headSha: head, body: withMarker(existing.body, marker) });
    else remote.pulls[3] = [...(remote.pulls[3] ?? []), ownPull(workId, branch, head, { body: ownBody(marker), ...overrides })];
  };

/**
 * The Execution ports of the flow tests, with the Sandbox double behaving as the Lambda adapter does: prepare returns no host checkout,
 * every boot clones the commit Control names and receives the skill pack, the preservation gate observes the guest and a boot that runs
 * into its rotation margin has its call interrupted.
 */
export function executionDoubles(
  remote: Remote,
  scripts: Script[],
  options: {
    reviews?: boolean;
    /** The monotonic clock of the Executions (boot clock and timeout), when the test controls it. */ clock?: AdapterExecutionPorts['clock'];
    /** A preparation the Sandbox REFUSES instead of succeeding (undefined = the ordinary success). */
    prepareRefusal?: () => { status: 'failure' | 'indeterminate'; code: string; detail?: string } | undefined;
    /** What every reviewer of a round points (default: none, a clean conclusion). */
    reviewerFindings?: ReviewFinding[];
    /** What every reviewer says it did not verify (default: nothing). */
    reviewerNotes?: ReviewerNote[];
    /** Every reviewer completes only once this settles (default: at once). */
    reviewerHold?: Promise<void>;
    /**
     * Reviewers that end WITHOUT a complete opinion, declaring the limitation `REVIEWER_DECLARED_LIMITATION`, which is never retried by itself
     * (default: none). The predicate sees each reviewer invocation, so a test can pick the rounds of one Execution.
     */
    reviewerIncomplete?: (review: { role: string; round: number; executionId: string }) => boolean;
    /**
     * The Builder system prompt of the composition under test (production: `productionBuilderPrompt`). As the real Workers do, it is
     * chosen for each Builder activation from its phase and the exact tool set of its policies, before launch: a refusal rejects the
     * activation and nothing is launched (default: none, no system prompt recorded).
     */
    builderPrompt?: (session: { phaseId: string; tools: string[] }) => string;
  } = {},
) {
  const calls: { kind: string; detail?: unknown }[] = [];
  let sessions = 0;
  let lastBranch: string | undefined;
  let delivered: ((directive: BuilderDirective) => void) | undefined;
  // v2 ticket 09: how the working Builder of a `work` script yields (set while it runs).
  let yielding: { directive(): boolean; interrupt(): void } | undefined;
  const captures = new Map<number, HandoffEvent>();
  const guest: GuestWorkspace = { head: null, modified: 0, untracked: 0, stashes: 0, remoteDown: false };
  const receipt = (invocation: Invocation) => ({
    receipt: { workId: invocation.context.workId, id: '99999999-2222-4333-8444-555555555555' },
    invocation: { executionId: invocation.context.executionId, invocationId: invocation.context.invocationId },
  });
  /** The commits of HEAD that origin does not have, oldest first: walking back to `published`, or to a tip of another branch (what `--not --remotes` knows). */
  function notOnOrigin(head: string | null, published: string | null): string[] {
    const known = new Set(Object.values(remote.refs ?? {}).filter(sha => sha && sha !== 'unknown'));
    const out: string[] = [];
    let node = head ?? undefined;
    while (node && node !== published && !(published === null && known.has(node)) && out.length < checkpointCommitLimit) {
      out.unshift(node);
      node = remote.graph?.[node]?.[0];
    }
    return out;
  }
  async function preservationGate(input: { branch: string; workflowsBase?: string | undefined }): Promise<PreservationObservation> {
    calls.push({ kind: 'gate', detail: input });
    if (!guest.head) return { status: 'unavailable', code: 'PRESERVATION_OBSERVATION_FAILED' };
    const tip = remote.refs?.[input.branch];
    // Asked with the base commit, the program counts the workflow paths of the commits to send, from the tip origin answered (else the base).
    const since = tip && tip !== 'unknown' ? tip : input.workflowsBase;
    const workflows = input.workflowsBase && since ? { workflows: { state: 'listed' as const, changed: guest.workflowsChanged ?? 0, since } } : {};
    return {
      ...workflows,
      status: 'observed',
      head: guest.head,
      branch: guest.branch === undefined ? input.branch : guest.branch,
      modified: guest.modified,
      untracked: guest.untracked,
      stashes: guest.stashes,
      remote: guest.remoteDown || tip === 'unknown' ? { state: 'unavailable' } : tip ? { state: 'present', sha: tip } : { state: 'absent' },
    };
  }
  /**
   * The guest's fixed checkpoint program, as the real one answers: nothing left uncommitted is published as HEAD is, with no commit of the
   * Factory, and the answer names the commits of the Builder the push publishes (the commits of HEAD the Work branch does not have).
   */
  async function checkpoint(input: { branch: string; lease?: string | null; published?: string | null }): Promise<CheckpointOutcome> {
    calls.push({ kind: 'checkpoint', detail: input });
    if (!guest.head) return { status: 'unavailable', code: 'CHECKPOINT_CHANNEL_UNAVAILABLE' };
    if (guest.checkpointAnswer) return guest.checkpointAnswer;
    // A push that would replace a tip HEAD does not contain is refused by the branch, as the real one is (the Factory leases no human tip).
    const tip = remote.refs?.[input.branch];
    if (!input.lease && tip && tip !== 'unknown' && !reachable(remote, tip, guest.head)) {
      return { status: 'refused', code: 'PUSH_REJECTED', detail: 'the Work branch did not take the checkpoint' };
    }
    const automatic = guest.modified > 0 || guest.untracked > 0 || guest.stashes > 0;
    const commits = notOnOrigin(guest.head, input.published ?? null);
    const head = automatic ? checkpointCommit : guest.head;
    Object.assign(guest, { head, modified: 0, untracked: 0, stashes: 0 });
    (remote.refs ??= {})[input.branch] = head;
    return {
      status: 'pushed',
      commit: head,
      ...(automatic ? { automatic: true as const } : {}),
      ...(commits.length ? { commits } : {}),
      ...(guest.checkpointUnkept ? { unkept: guest.checkpointUnkept } : {}),
    };
  }
  const ports: AdapterExecutionPorts = {
    ...(options.clock ? { clock: options.clock } : {}),
    builder: { skillPack: 'factory-skills-v6', modelBudget: 'builder-v1', copyOutput: true, editSourceMaxBytes: 8192 },
    ...(options.reviews === false ? {} : { reviews: { reviewer: { modelBudget: 'reviewer-v1' as const, imageSourceMaxBytes: 5242880 }, rounds: { max: 4 } } }),
    sandboxes: [
      {
        adapter: 'sandbox',
        capacity: 1,
        configuration: { schemaVersion: 1 },
        sandbox: {
          bootDuration: { maxSeconds: 3600, rotationMarginSeconds: 600 },
          async interruptCalls(input) {
            calls.push({ kind: 'interrupt-calls', detail: input });
            const inFlight = yielding ? 1 : 0;
            yielding?.interrupt();
            return { status: 'interrupted' as const, calls: inFlight };
          },
          preservationGate,
          checkpoint,
          channelReport: emptyChannelReport,
          awaitEnvironmentEnd: lastingEnvironment,
          async prepare(input) {
            // The declaration the guest is prepared from, when the Work has one.
            calls.push({ kind: 'prepare', ...(input.environment ? { detail: { commit: input.environment.commit, sha256: input.environment.sha256 } } : {}) });
            const refusal = options.prepareRefusal?.();
            if (refusal) return refusal;
            return { status: 'success', environment: `env-${'c'.repeat(64)}` as never };
          },
          async start(input) {
            calls.push({ kind: 'start', detail: input.checkout ?? null });
            calls.push({ kind: 'start-reason', detail: input.reason ?? 'start' });
            if (!input.checkout) return { status: 'failure', code: 'CHECKOUT_REQUIRED' };
            return {
              status: 'success',
              boot: `boot-11111111-2222-4333-8444-${String(calls.length).padStart(12, '5')}` as never,
              seeds: [{ name: 'factory/skill-pack/factory-skills-v6', manifestSha256: 'f'.repeat(64), reused: false }],
              ...(guest.restored && calls.filter(call => call.kind === 'start').length > 1 ? { artifacts: structuredClone(guest.restored) as never } : {}),
            };
          },
          async stop(input) {
            calls.push({ kind: 'stop', detail: input.reason });
            return { status: 'success', cessationConfirmed: true, termination: 'unconfirmed', guestFinalization: 'observed' };
          },
          async observeProposal(input): Promise<ProposalIdentity> {
            const event = captures.get(input.round);
            return {
              status: 'observed',
              sha256: event?.status === 'captured' ? event.summary.content!.sha256 : 'x',
              indexSha256: event?.status === 'captured' ? event.summary.indexSha256 : '',
              entries: 1,
              consistent: true,
              observedAt: new Date().toISOString(),
            };
          },
        },
      },
    ],
    credentials: {
      async issue(input) {
        const purpose = input.purpose ?? 'builder-start';
        calls.push({ kind: 'issue', detail: purpose });
        return {
          delivery: { token: `ghs_synthetic${purpose === 'builder-publish' ? 'Publish' : 'Start'}0123` },
          metadata: {
            role: 'builder',
            purpose,
            repository: 'acme/project',
            repositoryId: 3,
            installationId: 2,
            permissions:
              purpose === 'builder-publish'
                ? { metadata: 'read', contents: 'write', pull_requests: 'write', issues: 'read' }
                : { metadata: 'read', contents: 'read', issues: 'read' },
            issuedAt: new Date().toISOString(),
            expiresAt: new Date(Date.now() + 3600000).toISOString(),
          },
        };
      },
      async revoke() {
        calls.push({ kind: 'revoke' });
        return { kind: 'revoked', nextStep: 'synthetic' };
      },
    },
    workers: {
      async activate(invocation, delivery, events) {
        const role = invocation.context.role;
        if (role !== 'builder') {
          calls.push({
            kind: `activate-${role}`,
            detail: { prompt: invocation.prompt, round: invocation.review?.round ?? null, required: invocation.review?.required ?? [] },
          });
          const review = invocation.review!;
          const findings = structuredClone(options.reviewerFindings ?? []);
          const notes = structuredClone(options.reviewerNotes ?? []);
          const incomplete = options.reviewerIncomplete?.({ role, round: review.round, executionId: invocation.context.executionId }) ?? false;
          const opinion: ReviewOpinion = {
            version: 1,
            role: role as 'spec',
            round: review.round,
            attempt: 1,
            invocationId: invocation.context.invocationId,
            reference: { workId: invocation.context.workId, id: '88888888-2222-4333-8444-555555555555' },
            session: { file: `/run/w-${role}/s.jsonl`, mode: 'new', from: null, code: null },
            model: { providerId: 'openai', modelId: 'gpt-6-luna' },
            profile: { id: 'p', modelBudget: 'reviewer-v1' },
            input: { handoffIndexSha256: review.handoffIndexSha256, required: [...review.required], missing: [...review.missing] },
            conclusion: incomplete ? 'incomplete' : findings.length ? 'findings' : 'clean',
            code: null,
            coverage: { scope: 'broad', justification: 'all', examined: [] },
            findings,
            limitations: incomplete ? [{ code: 'OTHER' as const, detail: 'the review context does not carry the design file the Ticket names' }] : [],
            ...(notes.length ? { notes } : {}),
            hostChecks: {
              reads: 1,
              failedReads: [],
              requiredNotFullyRead: [],
              downgraded: incomplete ? ['REVIEWER_DECLARED_LIMITATION'] : [],
            },
            finalMessageSha256: null,
            recordedAt: new Date().toISOString(),
          };
          const ended = { status: 'success' as const, receipt: receipt(invocation).receipt, opinion };
          return {
            worker: invocation.context.invocationId,
            started: Promise.resolve(receipt(invocation)),
            // Without a hold, at once (no extra tick: some flows depend on that order).
            completed: options.reviewerHold ? options.reviewerHold.then(() => ended) : Promise.resolve(ended),
            close() {},
          };
        }
        const policies = {
          skillPack: invocation.skillPack,
          copyOutput: invocation.copyOutput,
          editSourceMaxBytes: invocation.editSourceMaxBytes,
          handoff: invocation.handoff !== undefined,
          ticket: invocation.ticketDocument !== undefined,
        };
        const systemPrompt = options.builderPrompt?.({ phaseId: invocation.context.phaseId, tools: builderToolNames(policies) });
        const script = scripts.shift() ?? { kind: 'implement', head: 'd'.repeat(40) };
        const activation: Activation = {
          prompt: invocation.prompt,
          factoryBase: invocation.factoryBase,
          phaseId: invocation.context.phaseId,
          executionId: invocation.context.executionId,
          continuation: invocation.continuation ?? null,
          handoff: invocation.handoff ?? null,
          editSourceMaxBytes: invocation.editSourceMaxBytes,
          token: delivery?.credential?.token ?? '',
          pushPolicy: invocation.pushPolicy ?? null,
          ticket: invocation.ticketDocument,
          ...(systemPrompt === undefined ? {} : { systemPrompt }),
        };
        calls.push({ kind: 'activate', detail: activation });
        lastBranch = /branch=(\S+)/.exec(invocation.prompt)?.[1] ?? lastBranch;
        // The recorded profile is the one of THIS activation's policies, as the real Workers record it (a correction or a swap notice has no handoff).
        const session = sessionRef(++sessions, policies);
        if (script.kind === 'hang') {
          guest.head = script.head;
          const completed = new Promise<never>((_resolve, reject) => {
            invocation.signal.addEventListener('abort', () => reject(new Error('WORKER_EXECUTION_UNCERTAIN')), { once: true });
          });
          void completed.catch(() => {});
          return {
            worker: invocation.context.invocationId,
            started: Promise.resolve(receipt(invocation)),
            completed,
            ...(invocation.handoff ? { handoffs: { next: () => completed } } : {}),
            close() {},
          };
        }
        if (script.kind === 'ask') {
          guest.head = script.head;
          script.during?.(remote, activation);
          const branch = /branch=(\S+)/.exec(invocation.prompt)?.[1];
          if (script.pushes && branch) pushAs(remote, branch, script.head, { login: app.login, id: app.id });
          const question: WorkerQuestion = {
            questionId: script.questionId,
            question: script.question,
            context: '',
            sha256: createHash('sha256')
              .update(JSON.stringify({ question: script.question, context: '' }))
              .digest('hex'),
            reference: { workId: invocation.context.workId, id: '77777777-2222-4333-8444-555555555555' },
          };
          const completed = Promise.resolve().then(async () => {
            const ack = await events!.question!(question);
            return {
              status: 'question' as const,
              receipt: receipt(invocation).receipt,
              question: { ...question, acknowledged: ack.status === 'recorded' },
              session,
            };
          });
          return {
            worker: invocation.context.invocationId,
            started: Promise.resolve(receipt(invocation)),
            completed,
            ...(invocation.handoff
              ? {
                  handoffs: {
                    async next() {
                      await completed;
                      return null;
                    },
                  },
                }
              : {}),
            close() {},
          };
        }
        if (script.kind === 'work') {
          Object.assign(guest, { head: script.head, modified: script.dirty ?? 0 });
          const completed = new Promise<{ status: 'boot-swap'; receipt: { workId: string; id: string }; session: WorkerSessionRef }>((resolve, reject) => {
            const yielded = () => {
              yielding = undefined;
              resolve({ status: 'boot-swap', receipt: receipt(invocation).receipt, session });
            };
            let undelivered = script.undelivered ?? 0;
            yielding = {
              directive: () => {
                if (undelivered > 0) {
                  undelivered -= 1;
                  return false;
                }
                if (script.yields === 'directive') yielded();
                return true;
              },
              interrupt: () => {
                if (script.yields === 'interrupt') yielded();
              },
            };
            invocation.signal.addEventListener(
              'abort',
              () => {
                yielding = undefined;
                reject(new Error('WORKER_CHANNEL_CLOSED'));
              },
              { once: true },
            );
          });
          void completed.catch(() => {});
          return {
            worker: invocation.context.invocationId,
            started: Promise.resolve(receipt(invocation)),
            completed,
            ...(invocation.handoff
              ? {
                  handoffs: {
                    async next() {
                      await completed.catch(() => {});
                      return null;
                    },
                  },
                }
              : {}),
            close() {},
          };
        }
        if (script.kind === 'describe') {
          // The Host refuses the continuation of the session that published (an incompatible profile): the Factory opens a fresh one.
          if (script.end === 'refused' && invocation.continuation) throw new Error('SESSION_PROFILE_CHANGED');
          const completed = Promise.resolve().then(async () => {
            script.edit(remote, activation);
            return { status: 'success' as const, receipt: receipt(invocation).receipt, session };
          });
          void completed.catch(() => {});
          return { worker: invocation.context.invocationId, started: Promise.resolve(receipt(invocation)), completed, close() {} };
        }
        if (script.kind === 'publish') {
          if (script.refusesContinuation && invocation.continuation) throw new Error('SESSION_PROFILE_CHANGED');
          const started =
            script.end === 'receipt-lost'
              ? new Promise<never>((_resolve, reject) => setTimeout(() => reject(new Error('WORKER_START_RECEIPT_LOST')), 5))
              : Promise.resolve(receipt(invocation));
          const completed = started.then(async () => {
            await script.publish(remote, activation);
            return script.end === 'failure'
              ? { status: 'failure' as const, code: 'WORKER_CHANNEL_LOST' }
              : { status: 'success' as const, receipt: receipt(invocation).receipt, session };
          });
          void completed.catch(() => {});
          if (script.end === 'receipt-lost') script.publish(remote, activation); // the Builder ran and published; only its receipt is lost
          return { worker: invocation.context.invocationId, started, completed, close() {} };
        }
        // Implementation with ticket 13's handoff: round 1 (gate declared) reviewed by both reviewers, then the Host's closing capture.
        // A continuation in a recreated environment names the branch in its notice only (v2 ticket 08).
        // Jira ticket 10: a continuation of the SAME session after an answered Question names no branch; it keeps the one it was given.
        const branch = (/branch=(\S+)/.exec(invocation.prompt) ?? /\(the tip of (\S+) on origin/.exec(invocation.prompt))?.[1] ?? lastBranch;
        if (!branch) throw new Error('DOUBLE_BRANCH_UNKNOWN');
        lastBranch = branch;
        const committed = script.committed ?? true;
        guest.head = script.head;
        script.during?.(remote, activation);
        const tip = remote.refs?.[branch];
        if (script.pushes && (!tip || reachable(remote, tip, script.head))) pushAs(remote, branch, script.head, { login: app.login, id: app.id });
        if (script.failure) {
          const code = script.failure;
          return {
            worker: invocation.context.invocationId,
            started: Promise.resolve(receipt(invocation)),
            completed: Promise.resolve({ status: 'failure' as const, code }),
            ...(invocation.handoff
              ? {
                  handoffs: {
                    async next() {
                      return null;
                    },
                  },
                }
              : {}),
            close() {},
          };
        }
        // Ticket 21: the Host capture checks the authorized remote tip as an ancestor of HEAD when the invocation asks for it.
        const preserve = invocation.handoff && 'preserve' in invocation.handoff ? invocation.handoff.preserve : undefined;
        // The capture is against the base the handoff policy names, as the real capture program records it.
        const base = invocation.handoff?.baseCommit;
        const withPreserved = (value: ProposalHandoff): ProposalHandoff => ({
          ...(preserve ? { ...value, preserved: { commit: preserve, ancestor: script.preserves ?? true } } : value),
          ...(script.patchId ? { patchId: script.patchId } : {}),
          ...script.capture,
        });
        const handoffs = script.handoffs ?? [{ head: script.head }];
        const last = handoffs.at(-1)!.head;
        const closingRound = handoffs.length + 1;
        const queue: HandoffEvent[] = [
          ...handoffs.map((handoff, index) => ({
            round: index + 1,
            status: 'captured' as const,
            summary: {
              ...withPreserved(summary(index + 1, handoff.head, branch, committed, base)),
              ...(handoff.merges ? { merges: handoff.merges } : {}),
            },
            declarations: {
              treatments: script.treatments ?? [],
              gates: [gate(script.gate ?? 'passed')],
              ...(script.incorporation ? { incorporation: script.incorporation } : {}),
            },
          })),
          script.closingFailure
            ? { round: closingRound, status: 'failure', code: script.closingFailure, detail: 'GIT_FAILED:git-head', closing: true }
            : { round: closingRound, status: 'captured', summary: withPreserved(summary(closingRound, last, branch, committed, base)), closing: true },
        ];
        const first = invocation.handoff && 'rounds' in invocation.handoff && invocation.handoff.rounds ? invocation.handoff.rounds.first : 1;
        for (const event of queue) {
          event.round += first - 1;
          if (event.status === 'captured') event.summary.round = event.round;
          captures.set(event.round, event);
        }
        let finish!: () => void;
        const done = new Promise<void>(resolve => {
          finish = resolve;
        });
        if (!invocation.handoff) finish();
        let waiting: Promise<BuilderDirective> | null = null;
        let asked = false;
        if (script.swaps)
          yielding = {
            directive: () => (asked = true),
            interrupt() {},
          };
        return {
          worker: invocation.context.invocationId,
          started: Promise.resolve(receipt(invocation)),
          completed: done.then(() =>
            asked
              ? { status: 'boot-swap' as const, receipt: receipt(invocation).receipt, session }
              : { status: 'success' as const, receipt: receipt(invocation).receipt, session },
          ),
          ...(invocation.handoff
            ? {
                handoffs: {
                  async next() {
                    await script.hold;
                    if (waiting) {
                      const directive = await waiting;
                      // Resumed with a swap asked: the Host yields at the next step.
                      if (directive.end || asked) {
                        if (asked) yielding = undefined;
                        finish();
                        return null;
                      }
                    }
                    const event = queue.shift();
                    if (!event) {
                      finish();
                      return null;
                    }
                    if (event.status === 'captured') guest.head = event.summary.head;
                    waiting = new Promise(resolve => {
                      delivered = resolve;
                    });
                    return event;
                  },
                },
              }
            : {}),
          close() {},
        };
      },
      async writeReviewContext(worker, input) {
        calls.push({ kind: 'write-context', detail: input });
        return writtenContext(worker, input);
      },
      async deliver(_worker, directive) {
        calls.push({ kind: `deliver-${directive.kind}`, detail: directive });
        if (directive.kind === 'review-results') {
          delivered?.(directive);
          return { status: 'delivered' as const };
        }
        if (directive.kind === 'boot-swap')
          return yielding?.directive() === false ? { status: 'failure' as const, code: 'DELIVERY_UNCONFIRMED' } : { status: 'delivered' as const };
        return { status: directive.kind === 'credential' ? ('delivered' as const) : ('withdrawn' as const) };
      },
      // The real compatibility rule of `Workers.observe` (`compareSessionProfile` against the tool set the planned policies give); the
      // session file itself (presence, hash) is not modelled.
      async observe(input) {
        calls.push({ kind: 'observe' });
        const differences = compareSessionProfile(input.session.profile, {
          ...sessionProfile,
          skillPack: input.next.skillPack ?? null,
          tools: builderToolNames(input.next),
        });
        return {
          session: differences.length
            ? { state: 'incompatible' as const, code: 'SESSION_PROFILE_CHANGED', differences }
            : { state: 'compatible' as const, session: input.session },
          limitations: [],
        };
      },
    },
  };
  return { ports, sandbox: ports.sandboxes[0]!.sandbox, calls, guest };
}

/**
 * Ticket 21: the Builder's direct publication with GIT LEASE SEMANTICS — the push of the prompt's explicit `--force-with-lease=<ref>:<oid>`
 * applies only when the remote branch is exactly at that oid (empty = absent); otherwise nothing changes (the lease failed). The own PR then
 * follows the branch (or is created once).
 */
export const leasedPublish = (remote: Remote, activation: Activation) => {
  const lease = /--force-with-lease=refs\/heads\/(\S+):([0-9a-f]{40})? \S+ ([0-9a-f]{40}):refs\/heads\/\S+/.exec(activation.prompt);
  const { workId, branch, head, marker } = facts(activation.prompt);
  if (lease) {
    const current = remote.refs?.[branch];
    if ((lease[2] ?? undefined) !== (current === undefined ? undefined : current)) return; // stale info: rejected by the lease
    pushAs(remote, branch, head, { login: app.login, id: app.id });
  }
  const existing = (remote.pulls[3] ?? []).find(item => item.headRef === branch);
  if (existing) Object.assign(existing, { headSha: remote.refs?.[branch] ?? existing.headSha, body: withMarker(existing.body, marker) });
  else remote.pulls[3] = [...(remote.pulls[3] ?? []), ownPull(workId, branch, head, { body: ownBody(marker) })];
};
/** A Workflow patch as the capture of the Proposal reads it from the artifact area. */
export const workflowPatch = {
  bytes: 64,
  sha256: '9'.repeat(64),
  text: 'diff --git a/.github/workflows/ci.yml b/.github/workflows/ci.yml\n+  merge_group:\n',
};
/** The Builder's publication with the lease, whose body copies every section the publication request gives, the Workflow patch's included. */
export const publishWithPatchSection = (remote: Remote, activation: Activation) => {
  leasedPublish(remote, activation);
  const section = workflowPatchSectionOf(activation.prompt);
  const { branch } = facts(activation.prompt);
  const pull = (remote.pulls[3] ?? []).find(item => item.headRef === branch)!;
  if (section.length) pull.body = `${pull.body}\n${section.join('\n')}`;
};
/** Ticket 21: a human pushes `sha` to the Work's branch (the own PR follows the branch). */
export const humanPush = (remote: Remote, branch: string, sha: string) => {
  const before = remote.refs?.[branch];
  // A human fast-forward commit on top of the current tip.
  if (before && before !== 'unknown') (remote.graph ??= {})[sha] = [...new Set([...(remote.graph?.[sha] ?? []), before])];
  pushAs(remote, branch, sha, { login: 'operator-one', id: 5 });
  for (const pull of remote.pulls[3] ?? []) if (pull.headRef === branch) pull.headSha = sha;
};
/** A ref update as GitHub's push activity reports it. */
export const pushAs = (remote: Remote, branch: string, sha: string, actor: { login: string; id: number }) => {
  const before = remote.refs?.[branch];
  ((remote.activity ??= {})[branch] ??= []).unshift({
    before: before && before !== 'unknown' ? before : '0'.repeat(40),
    after: sha,
    type: 'push',
    actor,
    at: new Date().toISOString(),
  });
  (remote.refs ??= {})[branch] = sha;
};
/**
 * The Builder's answer to the preservation gate's refusal: under the one push its correction allows (a lease on exactly the tip Control
 * read), it publishes `head` as the Factory App, and GitHub moves the own pull request with the branch.
 */
export const wipCorrection = (head: string): Script => ({
  kind: 'publish',
  publish: (remote, activation) => {
    const policy = activation.pushPolicy as { branch: string; expected: string };
    if (remote.refs?.[policy.branch] !== policy.expected) return;
    pushAs(remote, policy.branch, head, app);
    for (const pull of remote.pulls[3] ?? []) if (pull.headRef === policy.branch) pull.headSha = head;
  },
  end: 'success',
});
/** The operator authorizes a scope update of a published Work: its new verified basis is published as an UPDATE of the own branch. */
export async function updateScope(control: Control, workId: string) {
  const accepted = await control.accept({
    request_id: 'scope-1',
    operation: 'update-scope',
    work_id: workId,
    reason: 'Also mention the rollback owner in the smoke page (only that).',
    origin: 'local-cli',
  });
  assert.equal((accepted as { outcome?: string }).outcome, 'accepted');
}

/** The evidence command of a publication request: the fenced block of its evidence step (none when the request carries no such step). */
export const visualEvidenceCommandOf = (prompt: string) => /Visual evidence: [^\n]*\n```\n([\s\S]*?)\n```/.exec(prompt)?.[1];
/**
 * The Builder of a publication that left `files` in /artifacts/evidence/: it runs the exact evidence command, which its Host guard must
 * allow, and that command leaves an orphan commit at the evidence ref; the body embeds each image by that commit. The own PR is then
 * observed clean (ticket 15) for readiness. `linked`: the commit the body links instead (a wrong link); `entries`: the tree GitHub
 * serves for the evidence commit instead of the files (a commit the program did not write).
 */
export const publishWithVisualEvidence =
  (files: string[], options: { linked?: string; entries?: { name: string; size: number; regular: boolean }[] } = {}) =>
  (remote: Remote, activation: Activation) => {
    const { workId, branch, head } = facts(activation.prompt);
    let body = ownPull(workId, branch, head).body!;
    const command = visualEvidenceCommandOf(activation.prompt);
    if (files.length && command) {
      assert.equal(pushDenied(command, activation.pushPolicy as PushPolicy), null, 'the Host guard allows the exact evidence command');
      const ref = /'(refs\/factory\/evidence\/[^']+)'$/.exec(command)![1]!;
      const commit = 'c'.repeat(40);
      (remote.visualEvidence ??= {})[ref] = { commit, files, ...(options.entries ? { entries: options.entries } : {}) };
      const linked = options.linked ?? commit;
      body += `\n## Visual evidence\n${files.map(file => `![${file}](https://github.com/acme/project/raw/${linked}/${file})`).join('\n')}`;
    }
    leasedPublish(remote, activation);
    remote.pulls[3]!.find(item => item.headRef === branch)!.body = body;
    observeOwnPull(remote, branch, head);
  };
/** The own pull request #4 of `branch` observed clean at `head`, for readiness. */
export function observeOwnPull(remote: Remote, branch: string, head: string) {
  const observed = observedPull({ headSha: head, recheckHead: head });
  observed.pullRequest = {
    ...observed.pullRequest,
    pullRequestId: 9004,
    nodeId: 'PR_node4',
    number: 4,
    url: 'https://github.com/acme/project/pull/4',
    headRef: branch,
  };
  observed.final = { baseTip: observed.baseTip, classic: observed.classic, rules: observed.rules, mergeSettings: observed.mergeSettings };
  (remote.pullRequests ??= {})[4] = observed;
}
