import { createHash, randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import type { RetrospectorPorts, TriagePorts } from '../../src/control/index.js';
import { reviewContextPath, workflowPatchPath, type ReviewOpinion } from '../../src/contracts/index.js';
import { workerRuntimeDirectory } from '../../src/platform/host/index.js';
import type { GhPort } from '../../src/platform/github/index.js';
import { createSandbox, type InvestigationAgent, type BootWorkerLauncher, type ReadResult, type ToolCall } from '../../src/sandbox/index.js';
import { createRecords } from '../../src/records/index.js';
import { readTicketTool, recordedTicketNote } from '../../src/workers/index.js';
import { gate, instructedMarker, summary } from '../control/publication-doubles.js';
import { builderGh } from '../entrypoints/github-world-fixture.js';
import type { FakeGuest, lambdaGuestFake } from '../sandbox/lambda-guest-fake.js';

// The agents of a scenario are narrated: every call the factory makes to an agent is held until a step says what the agent does.
// Asking includes the factory's next call, the publication of the workspace before the environment ends for the wait. The only act no
// step narrates is the Builder ending its turn after reviews without findings (the Host's closing capture), with the publication of its
// workspace the factory asks for next when nothing was published. A call the factory interrupts
// (its Sandbox died, the controller stopped, the operator cancelled the Triage request) is let go: it ends as an interrupted worker's does,
// and no step acts on it any more.

/**
 * The session a narrated activity leaves on the Host, as its worker does: a Pi session in the private directory of its invocation in the
 * boot's runtime tree, with ONE request whose usage carries the cost the provider estimates for the activity — or no cost at all, for the
 * scenario that watches a ceiling which does not protect the Work. The usage the factory reads from it is what the budget sums.
 */
async function leavePricedSession(
  root: string,
  context: { bootRef: string; invocationId: string },
  costUsd: number | null,
  /** What a continuation must match: a narrated session never matches the planned one, so no scenario continues it. */
  profile: { sdkProfile: string; providerId: string; modelId: string; skillPack: string | null; tools: string[] },
) {
  // A launch that names no boot is no launch of the factory: nothing is written, and the activity reports no usage.
  if (!context.bootRef) return null;
  const directory = join(workerRuntimeDirectory(root, context.bootRef), `w-${sha(context.invocationId).slice(0, 10)}`, 'profile', 'sessions');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const file = join(directory, 's.jsonl');
  const text = [
    JSON.stringify({ type: 'session', version: 3, id: context.invocationId, cwd: '/workspace' }),
    JSON.stringify({
      type: 'message',
      id: 'a1',
      message: {
        role: 'assistant',
        provider: profile.providerId,
        model: profile.modelId,
        stopReason: 'stop',
        usage: { input: 120, output: 30, cacheRead: 0, cacheWrite: 0, totalTokens: 150, ...(costUsd === null ? {} : { cost: { total: costUsd } }) },
      },
    }),
    '',
  ].join('\n');
  await writeFile(file, text, { mode: 0o600 });
  return {
    file,
    ref: relative(root, file).split(sep).join('/'),
    sha256: sha(text),
    bytes: Buffer.byteLength(text),
    sessionId: context.invocationId,
  };
}

/** The commit of the proposal the narrated Builder delivers, and the page it holds. */
export const proposalHead = 'd'.repeat(40);
/** The commit of the proposal a Repair delivers. */
export const repairHead = '5'.repeat(40);
/** The commit of the proposal a Repair delivers after incorporating the base: the only one that resolves a conflict with it. */
export const incorporatedHead = '6'.repeat(40);
/** The commit of the proposal the Builder delivers after fixing a finding. */
export const fixedHead = '7'.repeat(40);
/** The Workflow patch the narrated Builder writes in its artifact area: a change of the repository's CI workflow it does not commit. */
export const workflowPatchText = [
  'diff --git a/.github/workflows/ci.yml b/.github/workflows/ci.yml',
  '--- a/.github/workflows/ci.yml',
  '+++ b/.github/workflows/ci.yml',
  '@@ -1,1 +1,2 @@',
  ' on: pull_request',
  '+  merge_group:',
  '',
].join('\n');
/** The developer's commit that applies the Workflow patch on the Work branch. */
export const workflowPatchCommit = '3'.repeat(40);
/** The commit of the proposal that incorporates the developer's commit of the Workflow patch. */
export const incorporatedPatchHead = '8'.repeat(40);
/** The Workflow patch as the capture of the Proposal reads it from the artifact area. */
const workflowPatchRead = {
  bytes: Buffer.byteLength(workflowPatchText),
  sha256: createHash('sha256').update(workflowPatchText).digest('hex'),
  text: workflowPatchText,
};
const page = '# Factory smoke\n\nValidation: test -f docs/FACTORY_SMOKE.md\n';
/** The page a proposal at `commit` holds: each new commit of a Repair changes it. */
const pageAt = (commit: string) => (commit === proposalHead ? page : page.replace('# Factory smoke', `# Factory smoke (${commit.slice(0, 7)})`));

/** The text of every Verdict the narrated Triager records: what the Ticket's comment and the Builder's call carry. */
export const verdictText = 'Brief: add docs/FACTORY_SMOKE.md with the smoke page, validated by test -f docs/FACTORY_SMOKE.md.';

export type AgentName = 'o Builder' | 'o Revisor de Spec' | 'o Revisor de Standards' | 'o Triador' | 'o Retrospector';
/** A failure the Harness of `agent` reported: the code the worker gives it, and the quota's reset when there is one. */
export type HarnessFailure = { agent: AgentName; code: string; quotaResetsAt?: string };
/** What one Reviewer answers: no findings, one finding with its summary, or a failure its Harness reported. */
export type ReviewAnswer = { finding?: string; failure?: Omit<HarnessFailure, 'agent'>; note?: string };
/** What the Builder does with the findings of the last review: fixes them in a new commit, or does not adopt them, saying why. */
export type Treatment = { outcome: 'fixed' } | { outcome: 'not-adopted'; justification: string };
type Launch = Parameters<BootWorkerLauncher>[0];
type Result = Awaited<ReturnType<BootWorkerLauncher>>;
type Completion = Awaited<Result['completed']>;
/** Lets the factory work until `probe` finds something, or fails with `missing`. */
type Until = <T>(missing: () => string, probe: () => T | undefined) => Promise<T>;

/** A call of the factory to an agent that waits for a step to narrate what the agent does. */
export interface HeldCall {
  agent: AgentName;
  phaseId: string;
  request: Launch;
  /** What the agent does, then how its call ends. */
  act(work: (tools: AgentTools) => Promise<Completion | 'waits'>): Promise<void>;
  /** Ends the call without an act, when the scenario is over. */
  abandon(): void;
}

interface AgentTools {
  call(tool: Record<string, unknown>): Promise<ReadResult>;
  /** A shell command of the agent in its guest, answered by `handler` there. */
  bash(command: string, handler: (guest: FakeGuest, environment: Record<string, string>) => number | Promise<number>): Promise<ReadResult>;
  receipt: { workId: string; id: string };
  /** The capture of a round: the guest holds the proposal at `commit`, and the Builder waits for the directive the factory delivers after it. */
  capture(round: number, extra: object, commit?: string): Promise<Record<string, unknown>>;
  /** What every later capture of this call also reads (the Workflow patch in the artifact area, the tree of the workflow directory). */
  reads(fields: Record<string, unknown>): void;
  /** The relay the factory hands the Builder for its Questions. */
  relay: Parameters<BootWorkerLauncher>[4];
}

type TriagerActivation = Parameters<TriagePorts['triager']['activate']>[0];
type TriagerEnd = Awaited<Awaited<ReturnType<TriagePorts['triager']['activate']>>['completed']>;
/** A Retrospector attempt whose agent the environment started, waiting for a step: how it registers its result and ends. */
type HeldRetrospector = {
  attempt: string;
  activation: { index: string; repository: string; outputs: string };
  conclude: (result: Record<string, unknown>) => Promise<{ status: string; errors?: { code: string; message: string }[] }>;
  finish(end: TriagerEnd): void;
};

/** A Triager attempt whose agent the environment started, waiting for a step: its Ticket (`origin`) and how it records or ends. */
type HeldTriage = { attempt: string; origin: string; conclude: TriagerActivation['host']['conclude']; finish(end: TriagerEnd): void };
const triagerEnd = (status: 'completed' | 'interrupted'): TriagerEnd => ({ status, concluded: status === 'completed', transcript: null, closedBy: null });

const agentOf = (role: string): AgentName => (role === 'spec' ? 'o Revisor de Spec' : role === 'standards' ? 'o Revisor de Standards' : 'o Builder');
const sha = (text: string) => createHash('sha256').update(text).digest('hex');
/**
 * The items one section of a publication call lists, one line each as the description's section copies them. A call without the section,
 * or with an empty one, fails: the description could not tell the human reviewer what the Factory recorded.
 */
function listedSection(prompt: string, header: string, kept: (line: string) => boolean, missing: string, empty: string): string[] {
  const lines = prompt.split('\n');
  const start = lines.findIndex(line => line.startsWith(header));
  if (start < 0) throw new Error(`${missing}: ${prompt}`);
  const listed = lines.slice(start + 1).filter(kept);
  if (!listed.length) throw new Error(`${empty}: ${prompt}`);
  return listed;
}

/** The section of the Workflow patch a publication call gives whole, which the description copies; nothing when the call gives none. */
function workflowPatchSectionOf(prompt: string): string[] {
  const lines = prompt.split('\n');
  const start = lines.findIndex(line => line.startsWith('Workflow patch ('));
  if (start < 0) return [];
  const fence = lines[start + 1]!;
  return lines.slice(
    start + 2,
    lines.findIndex((line, at) => at > start + 1 && line === fence),
  );
}

/**
 * The Reviewer notes a publication call lists. Fails when the call lists none, as the description could not tell the human reviewer what
 * the review did not verify.
 */
function listedReviewerNotes(prompt: string): string[] {
  return listedSection(
    prompt,
    'Reviewer notes (',
    line => /^- (standards|spec) · /.test(line),
    'a chamada de publicação não traz as Observações dos Revisores',
    'a chamada de publicação não lista nenhuma Observação',
  );
}

/**
 * The declared gates a publication call lists (failed or not run). Fails when the call lists none, as the description could not tell the
 * human reviewer which gate the Builder declared failed.
 */
function listedGates(prompt: string): string[] {
  return listedSection(
    prompt,
    'Declared gates (',
    line => line.startsWith('- "'),
    'a chamada de publicação não traz os Gates declarados',
    'a chamada de publicação não lista nenhum gate declarado falho',
  );
}

/**
 * The Reviewer findings a publication call lists. Fails when the call lists none, as the description could not tell the human reviewer what
 * the Builder did with each finding.
 */
function listedFindings(prompt: string): string[] {
  return listedSection(
    prompt,
    'Reviewer findings (',
    line => line.startsWith('- round '),
    'a chamada de publicação não traz os Achados dos Revisores',
    'a chamada de publicação não lista nenhum Achado',
  );
}

export function narratedAgents(input: {
  root: string;
  gh: GhPort;
  guests: ReturnType<typeof lambdaGuestFake>;
  /** Changes the GitHub world as a push that replaces a branch does. */
  updateRefs: (change: (refs: Record<string, string>) => void) => Promise<void>;
  /** The cost every narrated activity reports, in dollars of the SDK's catalog estimate (null: no cost estimate at all). */
  costPerActivity: () => number | null;
}) {
  const held: HeldCall[] = [];
  /** The priced session each invocation leaves on the Host, by invocation: what its Reviewer's opinion names and its Builder returns. */
  const sessions = new Map<string, Awaited<ReturnType<typeof leavePricedSession>>>();
  /** The Works whose Builder ended its turn by itself, after reviews without findings, and was not called since. */
  const endedAlone = new Set<string>();
  /** An act that failed after its step returned (the Builder's end of turn): the scenario fails at its end. */
  const failures: unknown[] = [];
  const launcher: BootWorkerLauncher = async (request, endpoint, signal, _secrets, relay, onHandoff = () => {}) => {
    const context = request.context;
    const receipt = { workId: context.workId, id: randomUUID() };
    const sandbox = createSandbox({ adapter: 'lambda', root: input.root, toolEndpoint: endpoint });
    // The session this invocation leaves on the Host, with the cost its provider estimates: what the Work's spend is summed from.
    const session = await leavePricedSession(input.root, context, input.costPerActivity(), {
      sdkProfile: 'synthetic-1',
      providerId: 'synthetic',
      modelId: 'unused',
      skillPack: null,
      tools: [],
    });
    if (session) sessions.set(context.invocationId, session);
    let calls = 0;
    const call = (tool: Record<string, unknown>) => sandbox.executeTool(context, { callId: `call-${(calls += 1)}`, ...tool } as ToolCall, () => {}, signal);
    let delivered: ((directive: Record<string, unknown>) => void) | undefined;
    // The closing capture of a turn holds the commit its last proposal captured.
    let guestCommit = proposalHead;
    let read: Record<string, unknown> = {};
    const tools: AgentTools = {
      call,
      receipt,
      relay,
      bash: (command, handler) => {
        input.guests.world.commands[command] = (guest, run) => handler(guest, run.environment);
        return call({ name: 'bash', command });
      },
      reads(fields) {
        read = { ...read, ...fields };
      },
      async capture(round, extra, commit = guestCommit) {
        guestCommit = commit;
        const branch = /branch=(\S+)/.exec(request.prompt)![1]!;
        let indexSha256 = '';
        await tools.bash(`factory-handoff-capture ${round}`, guest => {
          guest.repository = { ...guest.repository!, commit };
          guest.files.set('/workspace/checkout/docs/FACTORY_SMOKE.md', pageAt(commit));
          guest.files.set('/artifacts/spec/v1/sources.json', JSON.stringify({ sources: [{ copy: './ticket.json' }] }));
          guest.files.set('/artifacts/spec/v1/ticket.json', '{"body":"Add docs/FACTORY_SMOKE.md"}');
          const index = JSON.stringify({
            round,
            head: commit,
            branch,
            counts: { entries: 1 },
            entries: [{ path: 'docs/FACTORY_SMOKE.md', present: true, kind: 'file', sha256: sha(pageAt(commit)) }],
          });
          guest.files.set(`/artifacts/review/r${round}/index.json`, index);
          indexSha256 = sha(index);
          return 0;
        });
        const directive = new Promise<Record<string, unknown>>(resolve => {
          delivered = resolve;
        });
        const handoff = request.handoff!;
        // The capture checks the commit someone else pushed, which the call names, as an ancestor of HEAD: the narrated Builder keeps it.
        const preserved = handoff.preserve ? { preserved: { commit: handoff.preserve, ancestor: true } } : {};
        onHandoff({
          round,
          status: 'captured',
          summary: { ...summary(round, commit, branch, true), indexSha256, base: handoff.baseCommit, mergeBase: handoff.baseCommit, ...preserved, ...read },
          ...extra,
        });
        return directive;
      },
    };
    let finish!: (value: Completion) => void;
    const completed = new Promise<Completion>(resolve => {
      finish = resolve;
    });
    const hold = (): HeldCall => {
      const entry: HeldCall = {
        agent: agentOf(context.role),
        phaseId: context.phaseId,
        request,
        async act(work) {
          if (held.includes(entry)) held.splice(held.indexOf(entry), 1);
          const outcome = await work(tools);
          if (outcome !== 'waits') finish(await recorded(outcome));
        },
        abandon: () => finish({ status: 'success', receipt }),
      };
      held.push(entry);
      return entry;
    };
    /** The Builder returns its session with a success, as a real worker does: without it the Host records no session and the Budget cannot price it. */
    const recorded = async (outcome: Completion): Promise<Completion> =>
      outcome.status === 'success' && context.role === 'builder' && !outcome.session && session
        ? {
            ...outcome,
            session: {
              ref: session.ref,
              sessionId: session.sessionId,
              sha256: session.sha256,
              bytes: session.bytes,
              format: 'pi-session-jsonl-v3',
              profile: { sdkProfile: 'synthetic-1', providerId: 'synthetic', modelId: 'unused', skillPack: null, tools: [] },
            },
          }
        : outcome;
    const own = hold();
    // The Builder's end of turn after reviews without findings includes the factory's next call when it asks to preserve the workspace,
    // because nothing was published: the environment keeps no disk.
    if (context.role === 'builder' && endedAlone.delete(context.workId) && context.phaseId === 'builder-preservation')
      setImmediate(() => preserve(own).catch(error => failures.push(error)));
    const interrupted = () => {
      if (held.includes(own)) held.splice(held.indexOf(own), 1);
      finish({ status: 'failure', code: 'WORKER_INTERRUPTED' });
    };
    if (signal.aborted) interrupted();
    else signal.addEventListener('abort', interrupted, { once: true });
    return {
      started: Promise.resolve({ receipt, invocation: { executionId: context.executionId, invocationId: context.invocationId } }),
      completed,
      // The Builder host writes the review context of each attempt; the guest file itself is not part of these journeys.
      writeReviewContext: async input => ({
        status: 'written' as const,
        path: reviewContextPath(input.round, input.attempt),
        sha256: sha(input.content),
      }),
      deliver: async next => {
        const resolve = delivered;
        delivered = undefined;
        resolve?.(next);
        return resolve !== undefined;
      },
    };
  };

  /**
   * The held call of `agent`, for the Work `workId` when given, or why the factory did not call it at this point; the factory works between
   * attempts (`until`).
   */
  const take = (until: Until, agent: AgentName, workId?: string): Promise<HeldCall> =>
    until(
      () => `a fábrica não chamou ${agent} neste ponto${held.length ? `; chamadas à espera: ${held.map(entry => entry.agent).join(', ')}` : ''}`,
      () => held.find(entry => entry.agent === agent && (workId === undefined || entry.request.context.workId === workId)),
    );

  /** The opinion a Reviewer's call ends with. */
  const review = (call: HeldCall, answer: ReviewAnswer) =>
    call.act(async tools => {
      const reviewRequest = call.request.review!;
      // A reviewer reads the proposal with its own read-only binding before it answers.
      await tools.call({ name: 'read', operation: 'capture', path: '/workspace/checkout/docs/FACTORY_SMOKE.md' });
      const context = call.request.context;
      const failing = answer.failure;
      const spec = context.role === 'spec';
      // The Spec reviewer judges against the Ticket (a requirement); the Standards reviewer's finding is a judgement call (a heuristic).
      const findings: ReviewOpinion['findings'] = answer.finding
        ? [
            {
              id: 'F1',
              basis: spec ? 'requirement' : 'heuristic',
              reference: spec ? '/artifacts/spec/v1/ticket.json#body' : 'baseline#readability',
              location: { path: '/workspace/checkout/docs/FACTORY_SMOKE.md', line: 1 },
              summary: answer.finding,
            },
          ]
        : [];
      const opinion: ReviewOpinion = {
        version: 1,
        role: context.role as 'spec',
        round: reviewRequest.round,
        attempt: reviewRequest.attempt,
        invocationId: context.invocationId,
        reference: { workId: context.workId, id: randomUUID() },
        session: { file: sessions.get(context.invocationId)?.file ?? `/run/w-${context.role}/s.jsonl`, mode: 'new', from: null, code: null },
        model: { providerId: 'openai', modelId: 'gpt-6-luna' },
        profile: { id: 'p', modelBudget: 'reviewer-v1' },
        input: { handoffIndexSha256: reviewRequest.handoffIndexSha256, required: [...reviewRequest.required], missing: [...reviewRequest.missing] },
        conclusion: failing ? 'failure' : findings.length ? 'findings' : 'clean',
        code: failing ? failing.code : null,
        coverage: { scope: 'broad', justification: 'all', examined: [] },
        findings,
        limitations: [],
        ...(answer.note ? { notes: [{ detail: answer.note }] } : {}),
        hostChecks: { reads: 1, failedReads: [], requiredNotFullyRead: [], downgraded: [] },
        finalMessageSha256: null,
        recordedAt: new Date().toISOString(),
        ...(failing?.quotaResetsAt ? { quotaResetsAt: failing.quotaResetsAt } : {}),
      };
      return { status: 'success', receipt: tools.receipt, opinion: opinion as unknown as Record<string, never> };
    });
  /**
   * Both reviewers answer the round: without findings, except `failing`, whose opinion ends with the failure its Harness reported; with
   * `note`, each records that observation of the review.
   */
  const reviewersAnswer = async (until: Until, workId?: string, failing?: HarnessFailure, note?: string) => {
    const calls = [await take(until, 'o Revisor de Spec', workId), await take(until, 'o Revisor de Standards', workId)];
    for (const call of calls) await review(call, failing?.agent === call.agent ? { failure: failing } : { ...(note ? { note } : {}) });
  };
  /** The round and the finding ids of the last review whose findings a Builder's call waits to treat. */
  const toTreat = new WeakMap<HeldCall, { round: number; findings: Record<string, string[]> }>();
  /** The Builder's turn after the directive of its last capture: it ends after reviews without findings; after a finding, a step narrates it. */
  const afterReviews = (tools: AgentTools, call: HeldCall, directive: Promise<Record<string, unknown>>, round: number) => {
    const found = (next: Record<string, unknown>) => Object.values((next.findings ?? {}) as Record<string, unknown[]>).some(ids => ids.length > 0);
    directive
      .then(async next => {
        if (!next.end && found(next)) {
          toTreat.set(call, { round, findings: next.findings as Record<string, string[]> });
          return void held.push(call);
        }
        if (!next.end) await tools.capture(round + 1, { closing: true });
        endedAlone.add(call.request.context.workId);
        await call.act(async () => ({ status: 'success', receipt: tools.receipt }));
      })
      .catch(error => failures.push(error));
  };

  /** The Builder records `text` as a Nota do Builder with its own tool, in the call it is in: the step fails when the tool refuses it. */
  const noteOf = async (call: HeldCall, text: string) => {
    const ticketNote = recordedTicketNote(call.request.context, await createRecords({ root: input.root }), () => {
      throw new Error('a nota não foi preservada nos Records');
    });
    const noted = await ticketNote.execute('ticket-note-1', { text }, undefined, undefined, undefined as never);
    if (noted.details === undefined || !JSON.stringify(noted.details).includes('noteId'))
      throw new Error(`a ferramenta ticket_note não aceitou a nota: ${JSON.stringify(noted.content)}`);
  };

  /** The Builder publishes its workspace on the Work branch, with the exact command the factory's call names. */
  const preserve = (call: HeldCall) =>
    call.act(async tools => {
      const command = /^- Then publish with exactly this command, ALONE as its own bash call \(any other push is refused\): (.+)$/m.exec(
        call.request.prompt,
      )![1]!;
      await push(tools, command, guest => guest.repository!.commit);
      return { status: 'success', receipt: tools.receipt };
    });

  /**
   * `git push` of `sha` to the Work branch, with the token of the Builder's process: it creates the branch, or replaces it only while origin
   * is still at the lease the command names.
   */
  const push = (tools: AgentTools, command: string, sha: (guest: FakeGuest) => string) =>
    tools.bash(command, async (guest, environment) => {
      const branch = /HEAD:refs\/heads\/(\S+)$|:refs\/heads\/(\S+)$/.exec(command)!.slice(1).find(Boolean)!;
      const lease = /--force-with-lease=refs\/heads\/\S+?:([0-9a-f]*)\s/.exec(command)?.[1];
      // What the push sends, `origin` has from then on: a later boot clones it.
      for (const origin of Object.values(input.guests.world.origins)) if (!origin.commits.includes(sha(guest))) origin.commits.push(sha(guest));
      const status = await builderGh(input.gh, environment.GH_TOKEN ?? '', '/repos/acme/project/git/refs', { ref: `refs/heads/${branch}`, sha: sha(guest) });
      if (status === 201) return 0;
      // The branch exists: GitHub refused to create it only after the token proved it may write contents.
      if (status !== 422 || !lease) return 1;
      let replaced = false;
      await input.updateRefs(refs => {
        if (refs[branch] !== lease) return;
        refs[branch] = sha(guest);
        replaced = true;
      });
      return replaced ? 0 : 1;
    });

  // The Triager: an attempt the factory activates is held once the Investigation Environment starts its agent, and its stop lets it go.
  const activated = new Map<string, HeldTriage>();
  const triaging: HeldTriage[] = [];
  const triager: TriagePorts['triager'] = {
    async activate({ attempt, activation, host }) {
      let finish!: (end: TriagerEnd) => void;
      const completed = new Promise<TriagerEnd>(resolve => {
        finish = resolve;
      });
      activated.set(attempt, { attempt, origin: activation.origin, conclude: host.conclude, finish });
      return {
        agent: { executable: process.execPath, argv: ['narrated-triager', attempt], env: {} },
        skillPack: { id: 'factory-skills', version: 'narrated', manifestSha256: '0'.repeat(64) },
        completed,
        close: async () => void activated.delete(attempt),
      };
    },
  };
  // The Retrospector: an attempt the factory activates is held once its environment starts its agent, and its stop lets it go.
  const retrospecting: HeldRetrospector[] = [];
  const startedRetrospectors = new Map<string, HeldRetrospector>();
  const retrospector: RetrospectorPorts = {
    async start({ attempt }) {
      return {
        agent: { executable: process.execPath, argv: ['narrated-retrospector', attempt], env: {} },
        skillPack: { id: 'factory-skills', version: 'narrated', manifestSha256: '0'.repeat(64) },
      };
    },
    async activate({ attempt, activation, host }) {
      let finish!: (end: TriagerEnd) => void;
      const completed = new Promise<TriagerEnd>(resolve => {
        finish = resolve;
      });
      const entry: HeldRetrospector = { attempt, activation, conclude: result => host.conclude({ result, withheldSecrets: [] }), finish };
      startedRetrospectors.set(attempt, entry);
      retrospecting[retrospecting.length] = entry;
      return { completed, close: async () => void startedRetrospectors.delete(attempt) };
    },
  };
  /** The call of the Retrospector of the Retro whose activation data names `ticket` (any, without it), waiting for a step. */
  const takeRetrospector = (until: Until, ticket?: string) =>
    until(
      () => `a fábrica não chamou o Retrospector${ticket === undefined ? '' : ` de ${ticket}`} neste ponto`,
      () => retrospecting.find(entry => ticket === undefined || entry.activation.index.includes(ticket)),
    );

  /** How the Investigation Environment starts the agent of an attempt: the call waits for a step until the environment stops it. */
  const investigationLaunch = (_agent: InvestigationAgent, attempt: string) => {
    const entry = activated.get(attempt);
    if (entry) triaging.push(entry);
    const carried = startedRetrospectors.get(attempt);
    if (carried && !retrospecting.includes(carried)) retrospecting.push(carried);
    return {
      async stop() {
        if (entry && triaging.includes(entry)) {
          triaging.splice(triaging.indexOf(entry), 1);
          entry.finish(triagerEnd('interrupted'));
        }
        if (carried && retrospecting.includes(carried)) {
          retrospecting.splice(retrospecting.indexOf(carried), 1);
          carried.finish(triagerEnd('interrupted'));
        }
      },
    };
  };

  return {
    launcher,
    triager,
    retrospector,
    investigationLaunch,
    /** The agents whose calls still wait for a step. */
    waiting: () => [...held.map(entry => entry.agent), ...triaging.map((): AgentName => 'o Triador'), ...retrospecting.map((): AgentName => 'o Retrospector')],
    failures: () => [...failures],
    abandonAll: () => {
      held.splice(0).forEach(entry => entry.abandon());
      triaging.splice(0).forEach(entry => entry.finish(triagerEnd('interrupted')));
      retrospecting.splice(0).forEach(entry => entry.finish(triagerEnd('interrupted')));
    },

    /**
     * The Triager of the Ticket whose origin names `ticket` (any, without it) records a Verdict with `outcome`, and with the Jira
     * `component` when given, through the conclusion call the real session uses; then its session ends.
     */
    async triagerConcludes(until: Until, outcome: string, ticket?: string, component?: string) {
      const call = await until(
        () => `a fábrica não chamou o Triador${ticket === undefined ? '' : ` de ${ticket}`} neste ponto`,
        () => triaging.find(entry => ticket === undefined || entry.origin.includes(`${ticket} (`)),
      );
      triaging.splice(triaging.indexOf(call), 1);
      const recorded = await call.conclude({ outcome, category: 'enhancement', text: verdictText, ...(component ? { component } : {}) });
      if (recorded.status !== 'recorded') throw new Error(`a fábrica recusou o Parecer: ${JSON.stringify(recorded)}`);
      call.finish(triagerEnd('completed'));
    },

    /**
     * The Retrospector of the Retro whose activation data names `ticket` (any, without it) registers its result through the conclusion
     * call the real session uses, then its session ends.
     */
    async retrospectorConcludes(until: Until, result: Record<string, unknown>, ticket?: string) {
      const call = await takeRetrospector(until, ticket);
      retrospecting.splice(retrospecting.indexOf(call), 1);
      const recorded = await call.conclude(result);
      if (recorded.status !== 'recorded') throw new Error(`a fábrica recusou o resultado do Retrospector: ${JSON.stringify(recorded)}`);
      call.finish(triagerEnd('completed'));
    },

    /** The Retrospector of the Retro whose activation data names `ticket` (any) ends its session without registering a result. */
    async retrospectorEndsWithoutResult(until: Until, ticket?: string) {
      const call = await until(
        () => `a fábrica não chamou o Retrospector${ticket === undefined ? '' : ` de ${ticket}`} neste ponto`,
        () => retrospecting.find(entry => ticket === undefined || entry.activation.index.includes(ticket)),
      );
      retrospecting.splice(retrospecting.indexOf(call), 1);
      call.finish({ status: 'completed', concluded: false, transcript: null, closedBy: null });
    },

    /**
     * The Retrospector of the Retro whose activation data names `ticket` (any, without it) fails for a transient reason, ending its
     * session without a result.
     */
    async retrospectorFails(until: Until, ticket?: string) {
      const call = await takeRetrospector(until, ticket);
      retrospecting.splice(retrospecting.indexOf(call), 1);
      call.finish({ status: 'failure', code: 'RETRO_SESSION_FAILED' });
    },

    /**
     * The Builder hands its proposal at `commit` to review: the capture of a round, with the result of its validation (passed unless
     * `validation` says otherwise). With `request`, the step fails when the factory's call does not carry it.
     */
    async builderProposes(
      until: Until,
      {
        workId,
        commit = proposalHead,
        request,
        validation = 'passed',
      }: { workId?: string | undefined; commit?: string; request?: string | undefined; validation?: 'passed' | 'failed' } = {},
    ) {
      const call = await take(until, 'o Builder', workId);
      if (request !== undefined && !JSON.stringify(call.request).includes(request))
        throw new Error(`a chamada da fábrica ao Builder (${call.phaseId}) não traz o pedido "${request}"`);
      await call.act(async tools => {
        const round = call.request.handoff?.rounds?.first ?? 1;
        afterReviews(tools, call, tools.capture(round, { declarations: { treatments: [], gates: [gate(validation)] } }, commit), round);
        return 'waits';
      });
    },

    /**
     * The Builder, told that the repository does not let the factory change workflows, does not commit the workflow change the Ticket asks
     * for: it writes it as the Workflow patch in its artifact area and hands its proposal to review. The step fails when the factory's call
     * does not tell the Builder to deliver the Workflow patch.
     */
    async builderProposesWithWorkflowPatch(until: Until) {
      const call = await take(until, 'o Builder');
      if (!call.request.prompt.includes(`write it as the Workflow patch at ${workflowPatchPath}`))
        throw new Error(`a chamada da fábrica ao Builder (${call.phaseId}) não pede o Patch de workflow`);
      await call.act(async tools => {
        tools.reads({ workflowPatch: workflowPatchRead, workflowsTree: null });
        const round = call.request.handoff?.rounds?.first ?? 1;
        afterReviews(tools, call, tools.capture(round, { declarations: { treatments: [], gates: [gate('passed')] } }), round);
        return 'waits';
      });
    },

    /**
     * The Builder of the incorporation of the developer's commit of the Workflow patch keeps that commit and hands its proposal to review:
     * the workflow directory of its head holds the patch. The step fails when the factory did not call it to incorporate that commit.
     */
    async builderIncorporatesWorkflowPatch(until: Until) {
      const call = await take(until, 'o Builder');
      if (call.phaseId !== 'builder-reconciliation' || !call.request.prompt.includes(workflowPatchCommit))
        throw new Error(`o Builder foi chamado para ${call.phaseId}, não para incorporar o commit ${workflowPatchCommit}`);
      await call.act(async tools => {
        tools.reads({ workflowPatch: workflowPatchRead, workflowsTree: '2'.repeat(40) });
        const round = call.request.handoff?.rounds?.first ?? 1;
        afterReviews(tools, call, tools.capture(round, { declarations: { treatments: [], gates: [gate('passed')] } }, incorporatedPatchHead), round);
        return 'waits';
      });
    },

    /**
     * The Builder registers a Nota do Builder through its own tool, then hands its proposal to review at `commit`. The step fails when the
     * tool refuses the note or the factory did not call the Builder to do the work.
     */
    async builderNotes(until: Until, { text, workId, commit = proposalHead }: { text: string; workId?: string | undefined; commit?: string | undefined }) {
      const call = await take(until, 'o Builder', workId);
      await call.act(async tools => {
        await noteOf(call, text);
        const round = call.request.handoff?.rounds?.first ?? 1;
        afterReviews(tools, call, tools.capture(round, { declarations: { treatments: [], gates: [gate('passed')] } }, commit), round);
        return 'waits';
      });
    },

    /**
     * The Builder registers a Nota do Builder and keeps working: the call stays held, so the scenario narrates what ends it (the Sandbox
     * dying, a restart). The step fails when the tool refuses the note.
     */
    async builderNotesAndWorks(until: Until, text: string) {
      const call = await take(until, 'o Builder');
      await call.act(async () => {
        await noteOf(call, text);
        return 'waits';
      });
    },

    /**
     * The Builder treats every finding of the last review and hands its proposal to review again: a fix in a new commit, or the same
     * content when it does not adopt them. The step fails when the factory did not call the Builder to treat findings.
     */
    async builderTreats(until: Until, treatment: Treatment) {
      const call = await take(until, 'o Builder');
      const reviewed = toTreat.get(call);
      if (!reviewed) throw new Error(`o Builder foi chamado para ${call.phaseId}, não para tratar achados`);
      await call.act(async tools => {
        const treatments = Object.entries(reviewed.findings).flatMap(([role, ids]) =>
          ids.map(findingId => ({
            round: reviewed.round,
            role,
            findingId,
            outcome: treatment.outcome,
            justification: treatment.outcome === 'fixed' ? 'Fixed in the new proposal.' : treatment.justification,
            evidence: null,
            authorization: null,
          })),
        );
        const round = reviewed.round + 1;
        const commit = treatment.outcome === 'fixed' ? fixedHead : undefined;
        afterReviews(tools, call, tools.capture(round, { declarations: { treatments, gates: [gate('passed')] } }, commit), round);
        return 'waits';
      });
    },

    /**
     * The Builder ends its turn after a review with findings without declaring any treatment: the end-of-turn capture holds the same
     * content. The step fails when the factory did not call the Builder to treat findings.
     */
    async builderEndsWithoutTreating(until: Until) {
      const call = await take(until, 'o Builder');
      const reviewed = toTreat.get(call);
      if (!reviewed) throw new Error(`o Builder foi chamado para ${call.phaseId}, não para tratar achados`);
      await call.act(async tools => {
        await tools.capture(reviewed.round + 1, { closing: true });
        endedAlone.add(call.request.context.workId);
        return { status: 'success', receipt: tools.receipt };
      });
    },

    /** The Builder's call ends with a failure its Harness reported: the code the worker gives it, and the quota's reset when there is one. */
    async builderFails(until: Until, code: string, quotaResetsAt?: string, workId?: string) {
      const call = await take(until, 'o Builder', workId);
      await call.act(async () => ({ status: 'failure', code, ...(quotaResetsAt ? { quotaResetsAt } : {}) }));
    },

    /**
     * The Builder edits a file of its checkout and creates another one, and its call ends interrupted before it commits anything while its
     * Sandbox is still alive: what it did lives only in that Sandbox.
     */
    async builderInterruptedWithUncommittedWork(until: Until) {
      const call = await take(until, 'o Builder');
      await call.act(async tools => {
        await tools.bash('edit docs/FACTORY_SMOKE.md and create docs/notes.md', guest => {
          guest.worktree = { modified: 1, untracked: 1, stashes: 0 };
          return 0;
        });
        return { status: 'failure', code: 'WORKER_INTERRUPTED' };
      });
    },

    /** The Builder asks `question` through the relay and ends its activation with the Question. */
    async builderAsks(until: Until, question: string) {
      const call = await take(until, 'o Builder');
      await call.act(async tools => {
        const asked = {
          questionId: randomUUID(),
          question,
          context: '',
          sha256: sha(JSON.stringify({ question, context: '' })),
          reference: { workId: call.request.context.workId, id: randomUUID() },
        };
        const ack = await tools.relay!.question(asked);
        return { status: 'question', receipt: tools.receipt, question: { ...asked, acknowledged: ack.status === 'recorded' } };
      });
      // The environment keeps no disk: before it ends for the wait, the factory asks the Builder to publish its workspace on the Work
      // branch, with the exact command it names.
      const correction = await take(until, 'o Builder');
      if (correction.phaseId !== 'builder-preservation') throw new Error(`o Builder foi chamado para ${correction.phaseId}, não para preservar o trabalho`);
      await preserve(correction);
    },

    /** The Builder's call after an answer carries `answer` (a continuation or a new session); the step fails when it does not. */
    async builderReceives(until: Until, answer: string) {
      const call = await take(until, 'o Builder');
      if (!JSON.stringify(call.request).includes(answer)) throw new Error(`a chamada da fábrica ao Builder (${call.phaseId}) não traz a resposta "${answer}"`);
    },

    /** The Builder starts `command` in its Sandbox, and the step returns with it running: it ends only when the Sandbox does, so its result never arrives. */
    async builderStarts(until: Until, command: string) {
      const call = await take(until, 'o Builder');
      await call.act(async tools => {
        await new Promise<void>(running => {
          input.guests.world.commands[command] = async (_guest, run) => {
            running();
            await run.disconnected;
            return 0;
          };
          tools.call({ name: 'bash', command }).catch(error => failures.push(error));
        });
        return 'waits';
      });
    },

    /** The Builder's call is a substitute session's, whose package lists `command` among its Indeterminate effects; the step fails when it is not. */
    async builderSubstitutes(until: Until, command: string) {
      const call = await take(until, 'o Builder');
      const prompt = call.request.prompt;
      if (!prompt.includes('Factory substitute-session package'))
        throw new Error(`a chamada da fábrica ao Builder (${call.phaseId}) não é de uma sessão substituta`);
      if (!prompt.split('\n').some(line => line.startsWith('- ') && line.includes(' (call ') && line.endsWith(`): ${command}`)))
        throw new Error(`a sessão substituta não sabe que "${command}" ficou incerto`);
    },

    /** The Builder's call says the last commit of its branch is an automatic checkpoint, possibly incomplete; the step fails when it does not. */
    async builderResumesFromCheckpoint(until: Until) {
      const call = await take(until, 'o Builder');
      if (!/AUTOMATIC checkpoint[^]*possibly incomplete/.test(call.request.prompt))
        throw new Error(
          `a chamada da fábrica ao Builder (${call.phaseId}) não avisa que o trabalho de partida é um checkpoint automático, possivelmente incompleto`,
        );
    },

    /**
     * The Builder reads the whole Ticket with `read_ticket`, page by page, as its session does, from the capture its launch names; its
     * prompt and the Ticket it read. The step fails when the factory's call serves no Ticket.
     */
    async builderReadsTicket(until: Until): Promise<{ prompt: string; ticket: string }> {
      const call = await take(until, 'o Builder');
      if (!call.request.ticket) throw new Error(`a chamada da fábrica ao Builder (${call.phaseId}) não serve o Ticket inteiro`);
      const tool = readTicketTool(await createRecords({ root: input.root }), call.request.ticket);
      let ticket = '';
      for (let offset: number | undefined = 0; offset !== undefined;) {
        const page = await tool.execute(`read-ticket-${offset}`, { offset }, undefined, undefined, undefined as never);
        const text = (page.content[0] as { text: string }).text;
        const next = /\[characters \d+ to (\d+) of \d+; the Ticket continues/.exec(text);
        ticket += text.slice(0, text.lastIndexOf('\n['));
        offset = next ? Number(next[1]) : undefined;
      }
      return { prompt: call.request.prompt, ticket };
    },

    /** The Builder's call continues the Work; the step fails when it is the Work's initial call, as if nothing had been done. */
    async builderResumes(until: Until) {
      const call = await take(until, 'o Builder');
      if (call.phaseId === 'builder-initial') throw new Error('a fábrica chamou o Builder para começar o Trabalho de novo, não para retomá-lo');
    },

    /** Both reviewers answer the round without findings; the step fails when either was not called. */
    reviewersFindNothing: (until: Until, workId?: string) => reviewersAnswer(until, workId),

    /** Both reviewers answer the round without findings, each recording the same observation of the review. */
    reviewersObserve: (until: Until, note: string, workId?: string) => reviewersAnswer(until, workId, undefined, note),

    /** One Reviewer answers on its own; the step fails when the factory did not call it at this point. */
    reviewerAnswers: async (until: Until, agent: AgentName, answer: ReviewAnswer) => review(await take(until, agent), answer),

    /**
     * The opinion of `agent` ends with a failure its Harness reported (the code, and the quota's reset when there is one) and the other
     * reviewer answers without findings: the round ends when both have answered.
     */
    reviewerFails: (until: Until, failing: HarnessFailure) => reviewersAnswer(until, undefined, failing),

    /**
     * The publish-only Builder pushes the verified commit to its branch, with the token of its process, then does what the call says: opens
     * a draft PR, or updates the description of the PR that already follows its branch. With `findings` (and `notes`), the description
     * carries the section of the Reviewer findings (and of the notes) the call lists, and the step fails when the call lists none.
     */
    async builderPublishes(until: Until, workId?: string, options: { findings?: boolean; notes?: boolean; gates?: boolean } = {}) {
      const call = await take(until, 'o Builder', workId);
      if (call.phaseId !== 'builder-publication') throw new Error(`o Builder foi chamado para ${call.phaseId}, não para publicar`);
      const findings = options.findings ? listedFindings(call.request.prompt) : [];
      const notes = options.notes ? listedReviewerNotes(call.request.prompt) : [];
      const gates = options.gates ? listedGates(call.request.prompt) : [];
      await call.act(async tools => {
        const prompt = call.request.prompt;
        const branch = /your branch (\S+);/.exec(prompt)![1]!;
        const verified = /verified commit ([0-9a-f]{40})/.exec(prompt)![1]!;
        const command = /^(git -C \/workspace\/checkout push --force-with-lease=\S+ \S+ \S+)$/m.exec(prompt)![1]!;
        // The Ticket the description refers to, as the prompt asks: a GitHub issue it closes, or the reference of a Jira Card.
        const ticket = /Closes #\d+|Jira Card \S+: [^"\s]+/.exec(prompt)![0];
        const body = [
          // The marker the instruction gives, with the head the body describes.
          instructedMarker(prompt),
          '## Summary',
          `Adds the smoke page. ${ticket}`,
          '## Validation',
          'Gate t1 passed.',
          '## Risk',
          'Low.',
          ...(findings.length ? ['## Achados dos Revisores', ...findings] : []),
          ...(notes.length ? ['## Observações dos Revisores', ...notes] : []),
          ...(gates.length ? ['## Gates declarados', ...gates] : []),
          ...workflowPatchSectionOf(prompt),
        ].join('\n');
        await push(tools, command, () => verified);
        // The update of the own pull request: the Builder runs the instruction's `gh api` PATCH, which sends the file's text as the body.
        const edit =
          /^3\. Do NOT create a pull request: #(\d+) follows your branch\. Update its description once: (gh api --method PATCH repos\/acme\/project\/pulls\/(\d+) -F body=@\/artifacts\/publication\/pr-body\.md)$/m.exec(
            prompt,
          );
        if (edit) {
          if (edit[3] !== edit[1]) throw new Error(`a publicação pede #${edit[1]}, mas o comando edita #${edit[3]}`);
          await tools.bash(edit[2]!, async (_guest, environment) =>
            (await builderGh(input.gh, environment.GH_TOKEN ?? '', `/repos/acme/project/pulls/${edit[1]}`, { body }, 'PATCH')) === 200 ? 0 : 1,
          );
          return { status: 'success', receipt: tools.receipt };
        }
        await tools.bash(
          `gh pr create --repo acme/project --draft --base main --head ${branch} --title "Factory smoke" --body-file /artifacts/publication/pr-body.md`,
          async (_guest, environment) => {
            await builderGh(input.gh, environment.GH_TOKEN ?? '', '/repos/acme/project/pulls', {
              title: 'Factory smoke',
              head: branch,
              base: 'main',
              body,
              draft: true,
            });
            return 0;
          },
        );
        return { status: 'success', receipt: tools.receipt };
      });
    },
  };
}
