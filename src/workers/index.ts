import { randomUUID } from 'node:crypto';
import { access, constants } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { present } from './optional-field.js';
import { createRecords } from '../records/index.js';
import { z } from 'zod';
import {
  interruptionCauseField,
  invocationSession,
  mcpCallsSchema,
  overageSchema,
  retryAfterSecondsSchema,
  usageQueryResultSchema,
  readPreservedSession,
  reviewContextWriteSchema,
  reviewContextWriteTimeoutMs,
  sessionRefSchema,
  sessionRefusalSchema,
  workerLaunchSchema,
  workerOwnerEndpoint,
  workerQuestionSchema,
  type WorkerLaunch,
} from '../platform/host/index.js';
import { builderToolNames, compareSessionProfile } from './session-ref.js';
import { recordTicketDocument, type TicketCapture } from './read-ticket.js';
import { connect, protocolVersion, type Channel, type Envelope } from '../protocol/index.js';
import type { Invocation } from './worker-start.js';
import type { WorkerIpc } from './worker-process.js';
import { handoffFailureDetailSchema, handoffSummarySchema } from './handoff.js';
import { hostPushPolicy } from './push-policy.js';
export { pushDenied, type PushPolicy } from './push-policy.js';
import { resolvedDeclarationsSchema } from './declarations.js';
import { opinionSchema } from './review.js';
import { observeOpinionRecord, type OpinionObservation } from './opinion-observation.js';
export type { OpinionObservation } from './opinion-observation.js';
import { observeQuestionRecord, type QuestionObservation } from './question-observation.js';
export type { QuestionObservation } from './question-observation.js';
import { observeBuilderNoteRecords, type BuilderNotesObservation } from './note-observation.js';
export type { BuilderNotesObservation, ObservedBuilderNote } from './note-observation.js';
// The Builder's note tool and the canonical hash of a note: the record the tool writes and the notes facet reads share that hash, so a caller
// outside this module (and a test that writes the record as the tool does) needs it.
export { builderNoteSha256, recordedTicketNote } from './builder-note.js';
import { observeInvocationSessionUsage, observeSessionCopyUsage, observeSessionUsage, type SessionUsage, type SessionUsageCache } from './session-usage.js';
export type { SessionUsage, SessionUsageEntry } from './session-usage.js';
import { credentialKind } from './harness/index.js';
import {
  harnessOf,
  runtimeProfileOf,
  harnesses,
  sdkErrors,
  sessionFormats,
  type Harness,
  type InterruptionCause,
  type ReviewOpinion,
  type SdkError,
  type StartProfile,
  type UsageQueryResult,
} from '../contracts/index.js';
import type { BuilderDirective, HandoffEvent, ReviewContextWrite } from './builder-handoff.js';
export type { ReviewerProfile, Invocation } from './worker-start.js';
/** The Harness module: each Harness's adapter, and the module that picks the adapter of a profile. */
export * as harness from './harness/index.js';
export type { BuilderDirective, HandoffEvent, ReviewContextWrite } from './builder-handoff.js';
export { claudeCodeEnvironment, claudeCodeExecutable, endSurvivingClaudeCode, saveClaudeCodeCredential, type ClaudeCodeCredential } from './claude-code.js';
export { saveOpencodeGoCredential } from './opencode-go.js';
export { builderSkillPack, builderSkillPacks, skillPackContinues, skillPacks, type SkillPackId } from './skill-pack.js';
import { skillPackContinues, skillPackGuestFiles } from './skill-pack.js';
/** Transient material handed to the host handshake, never part of the (serializable) invocation. */
export type ActivationDelivery = { credential?: Readonly<{ token: string }> };
/** `deliver` directives (Q6): a renewed transient Builder credential for NEW commands, or its final withdrawal. Never serialized/persisted. */
export type WorkerDirective =
  | { kind: 'credential'; credential: Readonly<{ token: string }> }
  | { kind: 'withdraw-credential' }
  /** Ticket 12: the effective review results to the Builder session suspended at handoff (continuation of the SAME session). */
  | BuilderDirective
  /** v2 ticket 09 (V2-13): the boot of this Builder crossed its rotation margin. The session is NOT interrupted: it yields at its next call
   * boundary (the call in flight returns first) and the activation completes `boot-swap` with its session preserved. */
  | { kind: 'boot-swap' };
/** Delivery is not proof of consumption by the SDK/tools; failure codes never carry the secret. */
export type DeliveryResult = { status: 'delivered' | 'withdrawn' } | { status: 'failure'; code: string };

/**
 * Demultiplexes one host channel: each waiter receives the next frame it matches, so a credential reply never consumes a start frame.
 * Only replies to requests this facade sent (`expect`) are accepted; any other frame makes the whole channel uncertain (every waiter ends),
 * exactly as an unexpected frame did before demultiplexing.
 */
function mailbox(channel: Channel) {
  const iterator = channel.messages[Symbol.asyncIterator]();
  const buffered: Envelope[] = [];
  const expected = new Set<string>();
  const waiters: { match(message: Envelope): boolean; resolve(message: Envelope | undefined): void }[] = [];
  let ended = false;
  void (async () => {
    try {
      for (;;) {
        const next = await iterator.next();
        if (next.done) break;
        if (next.value.reply_to === null || !expected.has(next.value.reply_to)) break; // unexpected/unmatched: uncertain
        const index = waiters.findIndex(waiter => waiter.match(next.value));
        if (index >= 0) waiters.splice(index, 1)[0]!.resolve(next.value);
        else buffered.push(next.value);
      }
    } catch {
      /* channel failure ends every waiter below */
    }
    ended = true;
    buffered.length = 0;
    for (const waiter of waiters.splice(0)) waiter.resolve(undefined);
  })();
  return {
    get ended() {
      return ended;
    },
    expect(id: string) {
      expected.add(id);
    },
    release(id: string) {
      expected.delete(id);
    },
    next(match: (message: Envelope) => boolean, timeoutMs?: number): Promise<Envelope | undefined> {
      const index = buffered.findIndex(match);
      if (index >= 0) return Promise.resolve(buffered.splice(index, 1)[0]);
      if (ended) return Promise.resolve(undefined);
      return new Promise(resolve => {
        const waiter = {
          match,
          resolve: (message: Envelope | undefined) => {
            if (timer) clearTimeout(timer);
            resolve(message);
          },
        };
        const timer =
          timeoutMs === undefined
            ? undefined
            : setTimeout(() => {
                const at = waiters.indexOf(waiter);
                if (at >= 0) waiters.splice(at, 1);
                resolve(undefined);
              }, timeoutMs);
        waiters.push(waiter);
      });
    },
  };
}
/**
 * `ask_user` request of a Builder (spec §5.5): identity assigned by the worker, complete text and its hash, and the reference of the
 * protected Records evidence that preserved it BEFORE the notification. Not authorization; the Control validates and correlates it.
 */
export type WorkerQuestion = { questionId: string; question: string; context: string; sha256: string; reference: { workId: string; id: string } };
/** Control's answer to a notification: `recorded` only after the durable commit of Question + impediment + publication intent. */
export type QuestionAck = { status: 'recorded' } | { status: 'refused'; code: string };
/** Host-side handlers of worker events during one activation (no Promise waits for a human: the handler only commits). */
export type ActivationEvents = { question?(question: WorkerQuestion): Promise<QuestionAck> };
export type { SessionProfile, WorkerSessionRef, SessionObservation } from './session-ref.js';
import type { SessionObservation, WorkerSessionRef } from './session-ref.js';
/** `question`: the activation ended after asking; `acknowledged` says whether the worker saw a `recorded` ACK (lost ACK => false).
 * `session`: the preserved session (Builder), when its owner could observe it; absent = not recorded (never invented). */
/**
 * How an activation ended. A failure's `cause`: what an own interrupted Builder's worker knew of its interruption; absent when unknown. Its
 * `session`: the session it left, when observed; `sessionAbsent`: its worker ended before the session file existed. Neither: unknown.
 * `mcpCalls`: calls per MCP server of a Builder with active MCP Profiles, as its worker counted them (names and counts only). `overage`: a
 * request of the Builder's Harness ran in the subscription's paid overage. A quota failure's `quotaResetsAt`: the reset the Harness gave. A quota or rate failure's
 * `retryAfterSeconds`: the wait its provider asked for (`Retry-After`). A quota or rate failure's `usageQuery`: the usage endpoint's answer.
 */
export type WorkerCompletion = (
  | { status: 'success'; receipt: { workId: string; id: string }; opinion?: ReviewOpinion; session?: WorkerSessionRef }
  | {
      status: 'failure';
      code: string;
      cause?: InterruptionCause;
      session?: WorkerSessionRef;
      sessionAbsent?: true;
      quotaResetsAt?: string;
      retryAfterSeconds?: number;
      usageQuery?: UsageQueryResult;
      /** A rate limit of the provider: the SDK error class (`rate_limit` or `overloaded`) that ended the session. */
      sdkError?: SdkError;
    }
  | { status: 'question'; receipt: { workId: string; id: string }; question: WorkerQuestion & { acknowledged: boolean }; session?: WorkerSessionRef }
  /** v2 ticket 09 (V2-13): the Builder yielded at a call boundary after a `boot-swap` directive; nothing of its work is concluded.
   * `sessionRefusal` (#789): why its owner did not observe the session it preserved, when it did not. */
  | { status: 'boot-swap'; receipt: { workId: string; id: string }; session?: WorkerSessionRef; sessionRefusal?: string }
) & { mcpCalls?: Record<string, number>; overage?: true };

/** `profiles` configures a model/profile per role (spec §6.1: explicit per role, may coincide; no silent fallback between roles). */
/** `builderPrompt` (ticket 18): the Builder system prompt of ONE session, chosen from its mode (phase) and the exact tool set the SDK session
 * will have (`builderToolNames`, the same prediction session continuation uses), so a prompt never names a tool its session lacks. A throw
 * refuses the activation before any launch. Absent: the profile's fixed prompt. */
type Configuration = {
  root: string;
  profile: WorkerLaunch['profile'];
  knownSecrets: string[];
  profiles?: Partial<Record<'builder' | 'standards' | 'spec', WorkerLaunch['profile']>>;
  builderPrompt?: (session: { phaseId: string; tools: string[] }) => string;
  /** v2 ticket 06: where the owner of a boot listens (the Sandbox's own discovery). Absent: the supervised per-boot owner of the MVP. */
  ownerEndpoint?: (context: WorkerLaunch['context']) => Promise<string>;
};
export { builderToolNames, compareSessionProfile } from './session-ref.js';
export { readTicketTool } from './read-ticket.js';
/**
 * Adds the Records capture of the Ticket, when there is one, to a launch already parsed, under the same schema and policies; a refusal
 * refuses the launch.
 */
function launchWithTicket(request: { data: WorkerLaunch }, ticket: TicketCapture | undefined) {
  if (ticket === undefined) return;
  const parsed = workerLaunchSchema.safeParse({ ...request.data, ticket });
  if (!parsed.success) throw new Error('WORKER_LAUNCH_INVALID');
  request.data = parsed.data;
}
/** The MCP sources of a launch, only when there are any (the launch payload is JSON: no undefined field). */
const presentMcp = (invocation: Pick<Invocation, 'mcp'>) => (invocation.mcp ? { mcp: invocation.mcp } : {});
const reference = z.strictObject({ workId: z.string(), id: z.uuid() });
/** The completion says something only a Builder has: a preserved session, its MCP calls, overage or the wait its provider asked for. */
const saysBuilderFacts = (completion: z.infer<typeof completionSchema>) =>
  Boolean(
    completion.session ||
    completion.mcpCalls ||
    completion.overage ||
    (completion.status === 'failure' &&
      (completion.sessionAbsent ||
        completion.quotaResetsAt ||
        completion.retryAfterSeconds !== undefined ||
        completion.usageQuery !== undefined ||
        completion.sdkError)),
  );
const startSchema = z.strictObject({ receipt: reference, invocation: z.strictObject({ executionId: z.string(), invocationId: z.string() }) });
type Started = z.infer<typeof startSchema> & { harness: Harness; profile: StartProfile };
/** The profile a launch runs, as the host knows it when its worker starts; a Claude Code credential's kind is read from its file, never its value. */
export async function startProfileOf(profile: WorkerLaunch['profile']): Promise<StartProfile> {
  return { runtime: runtimeProfileOf(profile), model: profile.modelId, credential: await credentialKind(profile) };
}
const mcpCalls = mcpCallsSchema.optional();
const overage = overageSchema;
const completionSchema = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.literal('success'),
    receipt: reference,
    opinion: opinionSchema.optional(),
    session: sessionRefSchema.optional(),
    mcpCalls,
    overage,
  }),
  z.strictObject({
    status: z.literal('failure'),
    code: z.string(),
    cause: interruptionCauseField,
    session: sessionRefSchema.optional(),
    sessionAbsent: z.literal(true).optional(),
    quotaResetsAt: z.iso.datetime().optional(),
    retryAfterSeconds: retryAfterSecondsSchema,
    usageQuery: usageQueryResultSchema.optional(),
    sdkError: z.enum(sdkErrors).optional(),
    mcpCalls,
    overage,
  }),
  z.strictObject({
    status: z.literal('question'),
    receipt: reference,
    question: workerQuestionSchema.extend({ acknowledged: z.boolean() }),
    session: sessionRefSchema.optional(),
    mcpCalls,
    overage,
  }),
  z.strictObject({
    status: z.literal('boot-swap'),
    receipt: reference,
    session: sessionRefSchema.optional(),
    sessionRefusal: sessionRefusalSchema.optional(),
    mcpCalls,
    overage,
  }),
]);

// `closing` (the Host's capture after the session ended) and the Builder's `declarations` (treatments and declared gates).
/** The Workers outwait the launcher's own review context timeout, so its UNCONFIRMED answer arrives before they give up on the reply. */
const reviewContextReplyTimeoutMs = reviewContextWriteTimeoutMs + 30000;
const handoffExtras = { closing: z.literal(true).optional(), declarations: resolvedDeclarationsSchema.optional() };
/** The protected `worker-start` record (worker-start.ts): its correlation and supplied context, never its process details. */
const startRecordSchema = z.object({
  version: z.literal(1),
  recordedAt: z.iso.datetime(),
  context: z.object({ workId: z.string(), executionId: z.string(), invocationId: z.string(), callId: z.string() }),
  event: z.object({
    kind: z.literal('worker-start'),
    suppliedContext: z.object({ workId: z.string(), executionId: z.string(), invocationId: z.string() }),
    // Absent on a receipt recorded before the Harness existed: the Pi.
    harness: z.enum(harnesses).default('pi'),
    // The model and the Pi's SDK profile (null on the Claude Code Harness); absent on an older receipt.
    modelId: z.string().optional(),
    profile: z.object({ id: z.string() }).nullable().optional(),
  }),
});
/** The profile a `worker-start` record says its worker ran (none on an older record); the kind of credential only the live start knows. */
const recordedProfile = (event: z.infer<typeof startRecordSchema>['event']): { profile?: StartProfile } =>
  event.modelId ? { profile: { runtime: runtimeProfileOf({ harness: event.harness, id: event.profile?.id }), model: event.modelId, credential: null } } : {};
/** Ticket 26: what the receipt facet of `observe` established (see `observeStart`). */
export type StartObservation =
  | {
      kind: 'receipt';
      receipt: { workId: string; id: string; executionId: string; invocationId: string; harness: Harness; profile?: StartProfile };
      recordedAt: string;
    }
  | { kind: 'absent'; completeness: 'complete' }
  | { kind: 'uncertain'; code: string };

const handoffEventSchema = z.union([
  z.strictObject({ round: z.number().int().min(1).max(99), status: z.literal('captured'), summary: handoffSummarySchema, ...handoffExtras }),
  z.strictObject({
    round: z.number().int().min(1).max(99),
    status: z.literal('failure'),
    code: z.string().regex(/^[A-Z_]{1,64}$/),
    detail: handoffFailureDetailSchema.optional(),
    ...handoffExtras,
  }),
]);

/** The profile of a Builder session this facade launches under `launch`: what a continued session must have been recorded with. */
const builderSessionProfile = (
  configuration: Configuration,
  launch: Pick<Invocation, 'skillPack' | 'copyOutput' | 'editSourceMaxBytes'> & { handoff: boolean },
) => {
  const profile = configuration.profiles?.builder ?? configuration.profile;
  return {
    harness: harnessOf(profile.harness),
    sdkProfile: runtimeProfileOf(profile),
    providerId: profile.providerId,
    modelId: profile.modelId,
    skillPack: launch.skillPack ?? null,
    tools: builderToolNames(launch),
  };
};
/** Trusted Control caller must have confirmed admission/reservation BEFORE this
 * operation. This Host facade neither grants authority nor runs a caller SDK. */
export function createWorkers(configuration?: Configuration) {
  // Live activations of THIS facade (memory only): the current recipient of `deliver`. Closed/ended channels are removed.
  const live = new Map<string, { channel: Channel; inbox: ReturnType<typeof mailbox>; context: Invocation['context']; launchId: string; handoff: boolean }>();
  // The observe facets (start receipt, ticket 26; opinion, ticket 28) share ONE Records handle, opened lazily (its private-root check runs
  // once); each call is then only a bounded listing and bounded reads. A failed open is retried by the next call.
  let observedRecords: ReturnType<typeof createRecords> | undefined;
  // Ticket 29: hash-verified session usage, read once per unchanged file (bounded).
  const usageCache: SessionUsageCache = new Map();
  const protectedRecords = async (root: string) => {
    observedRecords ??= createRecords({ root });
    try {
      return await observedRecords;
    } catch {
      observedRecords = undefined;
      return null;
    }
  };
  /**
   * Records the whole Ticket of one activation, when it has one (an abort or a Records failure refuses the launch before anything
   * started). `document` is the caller's text, copied before the launch's first await.
   */
  const ticketCaptureOf = async (root: string, invocation: Pick<Invocation, 'context' | 'signal'>, document: string | undefined) => {
    if (document === undefined) return undefined;
    if (invocation.signal.aborted) throw new Error('WORKER_LAUNCH_INVALID');
    const records = await protectedRecords(root);
    if (!records) throw new Error('WORKER_LAUNCH_INVALID');
    return recordTicketDocument(records, invocation.context, document).catch(() => {
      throw new Error('WORKER_LAUNCH_INVALID');
    });
  };
  return {
    /**
     * Ticket 26 — Q6 `observe`, receipt facet: the complete synchronized start receipt the worker host wrote in the protected Records BEFORE any
     * model/tool, discovered without its notification and without rerunning anything. Exactly one complete, intact, correlated receipt is a
     * start; a complete listing with none is absence; partial/corrupt/multiple/unreadable evidence is uncertain (never absence). Not cessation.
     */
    async observeStart(input: { workId: string; executionId: string; invocationId: string }): Promise<StartObservation> {
      if (!configuration) return { kind: 'uncertain', code: 'WORKER_EXECUTION_NOT_ENABLED' };
      const records = await protectedRecords(configuration.root);
      if (!records) return { kind: 'uncertain', code: 'RECORDS_UNAVAILABLE' };
      const found = await records
        .find({ workId: input.workId, executionId: input.executionId, invocationId: input.invocationId, callId: 'worker-start' })
        .catch(() => null);
      if (!found || found.completeness !== 'complete') return { kind: 'uncertain', code: 'START_RECEIPT_LISTING_INCOMPLETE' };
      if (found.captures.length === 0) return { kind: 'absent', completeness: 'complete' };
      if (found.captures.length > 1) return { kind: 'uncertain', code: 'START_RECEIPT_MULTIPLE' };
      const capture = found.captures[0]!;
      if (capture.state !== 'complete') return { kind: 'uncertain', code: 'START_RECEIPT_INCOMPLETE' };
      try {
        const page = await records.read({ reference: capture.reference, offset: 0, limit: 65536 });
        if (page.state !== 'complete' || page.nextOffset !== page.bytes) return { kind: 'uncertain', code: 'START_RECEIPT_INCOMPLETE' };
        const parsed = startRecordSchema.parse(JSON.parse(page.data.toString('utf8')));
        const supplied = parsed.event.suppliedContext;
        if (
          parsed.context.callId !== 'worker-start' ||
          supplied.workId !== input.workId ||
          supplied.executionId !== input.executionId ||
          supplied.invocationId !== input.invocationId
        )
          return { kind: 'uncertain', code: 'START_RECEIPT_MISMATCH' };
        return {
          kind: 'receipt',
          receipt: {
            workId: input.workId,
            id: capture.reference.id,
            executionId: input.executionId,
            invocationId: input.invocationId,
            harness: parsed.event.harness,
            ...recordedProfile(parsed.event),
          },
          recordedAt: parsed.recordedAt,
        };
      } catch {
        return { kind: 'uncertain', code: 'START_RECEIPT_INVALID' };
      }
    },
    /**
     * Ticket 28 — Q6 `observe`, opinion facet: the complete opinion a reviewer invocation preserved in the protected Records before its
     * notification, located without that notification and without rerunning the reviewer. Read-only; never proof of cessation.
     */
    async observeOpinion(input: { workId: string; executionId: string; invocationId: string }): Promise<OpinionObservation> {
      if (!configuration) return { kind: 'uncertain', code: 'WORKER_EXECUTION_NOT_ENABLED' };
      const records = await protectedRecords(configuration.root);
      if (!records) return { kind: 'uncertain', code: 'RECORDS_UNAVAILABLE' };
      return observeOpinionRecord(records, input);
    },
    /**
     * Ticket 27 — Q6 `observe`, question facet: the complete `ask_user` request a Builder invocation preserved in the protected Records BEFORE
     * notifying the Control, located when that notification or its ACK was lost (controller crash). Read-only; never proof of cessation.
     */
    async observeQuestion(input: { workId: string; executionId: string; invocationId: string }): Promise<QuestionObservation> {
      if (!configuration) return { kind: 'uncertain', code: 'WORKER_EXECUTION_NOT_ENABLED' };
      const records = await protectedRecords(configuration.root);
      if (!records) return { kind: 'uncertain', code: 'RECORDS_UNAVAILABLE' };
      return observeQuestionRecord(records, input);
    },
    /**
     * The notes facet of `observe`: the Notas do Builder the Builder invocations of ONE Execution validated and preserved in the Work's
     * Records, read by the Control when the Execution ends. Read-only; a partial, corrupt or unreadable listing is uncertain, never "nothing
     * was noted".
     */
    async observeBuilderNotes(input: { workId: string; executionId: string }): Promise<BuilderNotesObservation> {
      if (!configuration) return { kind: 'uncertain', code: 'WORKER_EXECUTION_NOT_ENABLED' };
      const records = await protectedRecords(configuration.root);
      if (!records) return { kind: 'uncertain', code: 'RECORDS_UNAVAILABLE' };
      return observeBuilderNoteRecords(records, input);
    },
    /** Ticket 29 — Q6 `observe`, usage facet: model usage of one preserved session, read-only and confined (never an invoice). */
    async observeUsage(input: {
      workId: string;
      boot: string | null;
      session:
        | { ref: string; sha256: string }
        | { file: string }
        | { copy: { workId: string; name: string; sha256: string; usage?: { sha256: string } } }
        /** The session an invocation of THIS Work left in `boot` without returning it (a lost boot, or a dead worker). */
        | { invocation: { executionId: string; invocationId: string } };
    }): Promise<SessionUsage> {
      if (!configuration) return { state: 'unavailable', code: 'WORKER_EXECUTION_NOT_ENABLED' };
      if ('invocation' in input.session)
        return observeInvocationSessionUsage(
          configuration.root,
          { workId: input.workId, executionId: input.session.invocation.executionId, invocationId: input.session.invocation.invocationId },
          input.boot,
        ).catch(() => ({ state: 'unavailable' as const, code: 'SESSION_USAGE_UNREADABLE' }));
      // Ticket 30: a Records session copy of THIS Work only.
      if ('copy' in input.session)
        return input.session.copy.workId === input.workId
          ? observeSessionCopyUsage(configuration.root, input.session.copy).catch(() => ({ state: 'unavailable' as const, code: 'SESSION_USAGE_UNREADABLE' }))
          : { state: 'unavailable', code: 'SESSION_COPY_NOT_OF_WORK' };
      try {
        return await observeSessionUsage(configuration.root, input.session, input.boot, usageCache);
      } catch {
        return { state: 'unavailable', code: 'SESSION_USAGE_UNREADABLE' };
      }
    },
    /**
     * Q6 `observe` (ticket 11): whether the preserved session of an ended Builder invocation can be CONTINUED by the planned next Builder
     * activation — present, intact (same hash/identity) and with the same SDK profile, provider/model, pack and tool set. Read-only and
     * confined to the installation's private runtime tree; it never adopts a process or proves what the SDK consumed.
     */
    async observe(input: {
      workId: string;
      executionId: string;
      invocationId: string;
      session: WorkerSessionRef;
      next: Pick<Invocation, 'skillPack' | 'copyOutput' | 'editSourceMaxBytes'> & { handoff: boolean; ticket?: boolean };
    }): Promise<{ session: SessionObservation; limitations: string[] }> {
      const limitations = [
        'Session availability and compatibility only; the SDK may still refuse it, and delivery of a continuation is not proof of consumption.',
      ];
      if (!configuration) return { session: { state: 'unavailable', code: 'WORKER_EXECUTION_NOT_ENABLED', differences: [] }, limitations };
      const recorded = sessionRefSchema.safeParse(input.session);
      if (!recorded.success) return { session: { state: 'unavailable', code: 'SESSION_REF_INVALID', differences: [] }, limitations };
      // The PACK defines the continue protocol (manifest capability); an older pack, or no pack, cannot continue a session.
      if (!input.next.skillPack || !(await skillPackContinues(input.next.skillPack))) {
        return { session: { state: 'incompatible', code: 'SESSION_CONTINUATION_UNSUPPORTED', differences: ['continuation'] }, limitations };
      }
      const read = await readPreservedSession(configuration.root, recorded.data.ref, recorded.data.format);
      if (read.state === 'lost') return { session: { state: 'lost', code: read.code, differences: [] }, limitations };
      if (read.state !== 'read')
        return { session: { state: read.state === 'unsafe' ? 'unavailable' : 'altered', code: read.code, differences: [] }, limitations };
      if (read.sha256 !== recorded.data.sha256 || read.sessionId !== recorded.data.sessionId || read.data.length !== recorded.data.bytes) {
        return { session: { state: 'altered', code: 'SESSION_HASH_MISMATCH', differences: [] }, limitations };
      }
      const differences = compareSessionProfile(recorded.data.profile, builderSessionProfile(configuration, input.next));
      if (differences.length) return { session: { state: 'incompatible', code: 'SESSION_PROFILE_CHANGED', differences }, limitations };
      return { session: { state: 'compatible', session: recorded.data }, limitations };
    },
    /**
     * `observe`, left-session facet: the session a Builder invocation left in the runtime tree of `boot` when an administrative stop
     * ended it before its completion came back, found by its worker's launch record (never a guess: none or more than one names nothing). Its
     * profile is the one this facade launches Builders with, under the `launch` policies of that invocation. Read-only and confined.
     */
    async observeLeftSession(input: {
      workId: string;
      boot: string;
      executionId: string;
      invocationId: string;
      launch: Pick<Invocation, 'skillPack' | 'copyOutput' | 'editSourceMaxBytes'> & { handoff: boolean };
    }): Promise<WorkerSessionRef | null> {
      if (!configuration) return null;
      const { root } = configuration;
      const found = await invocationSession(root, input.boot, input);
      if (found.state !== 'found') return null;
      const profile = builderSessionProfile(configuration, input.launch);
      const read = await readPreservedSession(root, found.ref, sessionFormats[profile.harness]);
      if (read.state !== 'read') return null;
      return sessionRefSchema.parse({
        ref: found.ref,
        sessionId: read.sessionId,
        sha256: read.sha256,
        bytes: read.data.length,
        format: sessionFormats[profile.harness],
        profile,
      });
    },
    async deliver(worker: string, directive: WorkerDirective): Promise<DeliveryResult> {
      const entry = live.get(worker);
      if (!entry || entry.inbox.ended) return { status: 'failure', code: 'WORKER_NOT_CURRENT' };
      if (directive.kind === 'review-results' || directive.kind === 'boot-swap') {
        // Review results only to a Builder launched with a handoff policy; delivery is not proof of consumption by the SDK.
        if (entry.context.role !== 'builder' || (directive.kind === 'review-results' && !entry.handoff))
          return { status: 'failure', code: 'DELIVERY_NOT_APPLICABLE' };
        const deliveryId = randomUUID();
        entry.inbox.expect(deliveryId);
        try {
          await entry.channel.send({
            protocol_version: protocolVersion,
            controller_run_id: null,
            message_id: deliveryId,
            reply_to: entry.launchId,
            kind: 'deliver-directive',
            payload: {
              directive:
                directive.kind === 'boot-swap'
                  ? { kind: directive.kind }
                  : {
                      kind: directive.kind,
                      round: directive.round,
                      prompt: directive.prompt,
                      ...(directive.end ? { end: true } : {}),
                      ...(directive.findings ? { findings: { standards: [...directive.findings.standards], spec: [...directive.findings.spec] } } : {}),
                    },
            },
          });
        } catch {
          entry.inbox.release(deliveryId);
          return { status: 'failure', code: 'DELIVERY_UNCONFIRMED' };
        }
        const reply = await entry.inbox.next(message => message.reply_to === deliveryId, 15000);
        entry.inbox.release(deliveryId);
        if (!reply) return { status: 'failure', code: 'DELIVERY_UNCONFIRMED' };
        if (reply.kind !== 'delivery-result' || JSON.stringify(reply.payload) !== '{"status":"delivered"}')
          return { status: 'failure', code: 'DELIVERY_DENIED' };
        return { status: 'delivered' };
      }
      // Reviewers never receive the Builder's secret environment (spec §8: handoff does not deliver it).
      if (entry.context.role !== 'builder') return { status: 'failure', code: 'CREDENTIAL_ROLE_DENIED' };
      if (directive.kind === 'credential' && (typeof directive.credential?.token !== 'string' || !directive.credential.token))
        return { status: 'failure', code: 'WORKER_DIRECTIVE_INVALID' };
      const id = randomUUID();
      entry.inbox.expect(id);
      try {
        await entry.channel.send({
          protocol_version: protocolVersion,
          controller_run_id: null,
          message_id: id,
          reply_to: null,
          kind: directive.kind === 'credential' ? 'deliver-credential' : 'withdraw-credential',
          payload: directive.kind === 'credential' ? { context: entry.context, token: directive.credential.token } : { context: entry.context },
        });
      } catch {
        return { status: 'failure', code: 'CREDENTIAL_DELIVERY_UNCERTAIN' };
      }
      const reply = await entry.inbox.next(message => message.reply_to === id, 15000);
      entry.inbox.release(id); // a late reply after a timeout is unexpected: the channel becomes uncertain
      const expected = directive.kind === 'credential' ? '{"status":"delivered"}' : '{"status":"withdrawn"}';
      if (!reply) return { status: 'failure', code: 'CREDENTIAL_DELIVERY_UNCERTAIN' };
      if (reply.kind !== 'credential-result' || JSON.stringify(reply.payload) !== expected)
        return { status: 'failure', code: directive.kind === 'credential' ? 'CREDENTIAL_DELIVERY_DENIED' : 'CREDENTIAL_WITHDRAWAL_DENIED' };
      return { status: directive.kind === 'credential' ? 'delivered' : 'withdrawn' };
    },
    /**
     * The review context of one attempt of a round, written by the host of the CURRENT Builder (suspended for review) through
     * its own binding, with a constant program and no model input. Answers the path and sha256 of the file, or why none was written.
     */
    async writeReviewContext(worker: string, input: { round: number; attempt: number; content: string }): Promise<ReviewContextWrite> {
      const entry = live.get(worker);
      if (!entry || entry.inbox.ended) return { status: 'failure', code: 'WORKER_NOT_CURRENT' };
      if (entry.context.role !== 'builder' || !entry.handoff) return { status: 'failure', code: 'REVIEW_CONTEXT_NOT_APPLICABLE' };
      const id = randomUUID();
      entry.inbox.expect(id);
      try {
        await entry.channel.send({
          protocol_version: protocolVersion,
          controller_run_id: null,
          message_id: id,
          reply_to: entry.launchId,
          kind: 'write-review-context',
          payload: { round: input.round, attempt: input.attempt, content: input.content },
        });
      } catch {
        // shortcut: a context beyond the owner channel's frame (64 KiB) is a failed write; chunk the frame if real contexts reach it.
        entry.inbox.release(id);
        return { status: 'failure', code: 'REVIEW_CONTEXT_WRITE_FAILED' };
      }
      const reply = await entry.inbox.next(message => message.reply_to === id, reviewContextReplyTimeoutMs);
      entry.inbox.release(id);
      const parsed = reply?.kind === 'review-context-result' ? reviewContextWriteSchema.safeParse(reply.payload) : undefined;
      return parsed?.success ? parsed.data : { status: 'failure', code: 'REVIEW_CONTEXT_WRITE_UNCONFIRMED' };
    },
    async activate(invocation: Invocation, delivery?: ActivationDelivery, events?: ActivationEvents) {
      if (!configuration) throw new Error('WORKER_EXECUTION_NOT_ENABLED');
      // Spec §6.1: provider/model explicit PER ROLE, no silent fallback. With per-role profiles every role must be listed; a ticket-12
      // reviewer (review input) always needs its own entry. Only legacy single-profile compositions keep using `profile`.
      const roleProfile = configuration.profiles?.[invocation.context.role];
      if ((configuration.profiles !== undefined || invocation.review !== undefined) && !roleProfile) throw new Error('WORKER_PROFILE_NOT_CONFIGURED');
      const baseProfile = roleProfile ?? configuration.profile;
      const profile =
        invocation.context.role === 'builder' && configuration.builderPrompt
          ? {
              ...baseProfile,
              systemPrompt: configuration.builderPrompt({
                phaseId: invocation.context.phaseId,
                tools: builderToolNames({
                  skillPack: invocation.skillPack,
                  copyOutput: invocation.copyOutput,
                  editSourceMaxBytes: invocation.editSourceMaxBytes,
                  handoff: invocation.handoff !== undefined,
                  ticket: invocation.ticketDocument !== undefined,
                }),
              }),
            }
          : baseProfile;
      const ticketDocument = invocation.ticketDocument;
      const request = workerLaunchSchema.safeParse({
        context: invocation.context,
        prompt: invocation.prompt,
        ...(invocation.copyOutput === undefined ? {} : { copyOutput: invocation.copyOutput }),
        ...(invocation.selectedOutputCopies === undefined ? {} : { selectedOutputCopies: invocation.selectedOutputCopies }),
        ...present('factoryBase', invocation.factoryBase),
        ...(invocation.skillPack === undefined ? {} : { skillPack: invocation.skillPack }),
        // The Host (not the worker or model) derives the exact readable pack paths from the verified manifest of THIS version.
        ...(invocation.skillPack === undefined || invocation.context.role !== 'builder'
          ? {}
          : { skillPackFiles: await skillPackGuestFiles(invocation.skillPack, 'builder') }),
        ...(invocation.modelBudget === undefined ? {} : { modelBudget: invocation.modelBudget }),
        ...(invocation.builderBudget === undefined ? {} : { builderBudget: { ...invocation.builderBudget } }),
        ...present('reviewerBudget', invocation.reviewerBudget),
        ...presentMcp(invocation),
        ...(invocation.deadlineMs === undefined ? {} : { deadlineMs: invocation.deadlineMs }),
        ...(invocation.secretAckTimeoutMs === undefined ? {} : { secretAckTimeoutMs: invocation.secretAckTimeoutMs }),
        ...(invocation.imageSourceMaxBytes === undefined ? {} : { imageSourceMaxBytes: invocation.imageSourceMaxBytes }),
        ...(invocation.editSourceMaxBytes === undefined ? {} : { editSourceMaxBytes: invocation.editSourceMaxBytes }),
        ...(invocation.handoff === undefined ? {} : { handoff: invocation.handoff }),
        ...(invocation.review === undefined ? {} : { review: invocation.review }),
        ...(invocation.pushPolicy === undefined ? {} : { pushPolicy: invocation.pushPolicy }),
        // Ticket 11: continue the preserved session (Builder only; the owner re-checks identity/hash before copying it for the new worker).
        ...(invocation.continuation === undefined
          ? {}
          : {
              continueSession: {
                ref: invocation.continuation.session.ref,
                sha256: invocation.continuation.session.sha256,
                sessionId: invocation.continuation.session.sessionId,
                bytes: invocation.continuation.session.bytes,
              },
            }),
        profile,
        knownSecrets: configuration.knownSecrets,
      });
      if (!request.success || invocation.signal.aborted) throw new Error('WORKER_LAUNCH_INVALID');
      // Once the parse copied every policy of the caller: the whole Ticket goes to Records and only its capture travels in the launch,
      // so its size never weighs on the launch frame.
      launchWithTicket(request, await ticketCaptureOf(configuration.root, invocation, ticketDocument));
      const startProfile = await startProfileOf(request.data.profile);
      if (delivery?.credential !== undefined && (request.data.context.role !== 'builder' || typeof delivery.credential.token !== 'string'))
        throw new Error('WORKER_LAUNCH_INVALID');
      const context = request.data.context;
      const {
        imageSourceMaxBytes,
        editSourceMaxBytes,
        copyOutput,
        selectedOutputCopies,
        factoryBase,
        skillPack,
        skillPackFiles,
        modelBudget,
        builderBudget,
        reviewerBudget,
        deadlineMs,
        secretAckTimeoutMs,
        handoff,
        review,
        continueSession,
        pushPolicy,
        ...baseRequest
      } = request.data;
      const payload = {
        ...baseRequest,
        ...(handoff === undefined
          ? {}
          : {
              handoff: {
                baseCommit: handoff.baseCommit,
                branch: handoff.branch,
                ...(handoff.rounds
                  ? {
                      rounds: {
                        first: handoff.rounds.first,
                        max: handoff.rounds.max,
                        ...(handoff.rounds.delivered?.length
                          ? { delivered: handoff.rounds.delivered.map(item => ({ round: item.round, standards: [...item.standards], spec: [...item.spec] })) }
                          : {}),
                      },
                    }
                  : {}),
                ...(handoff.preserve ? { preserve: handoff.preserve } : {}),
              },
            }),
        ...(review === undefined
          ? {}
          : {
              review: {
                round: review.round,
                attempt: review.attempt,
                handoffIndexSha256: review.handoffIndexSha256,
                required: [...review.required],
                missing: [...review.missing],
                ...(review.continueFrom === undefined ? {} : { continueFrom: review.continueFrom }),
              },
            }),
        ...(skillPack === undefined ? {} : { skillPack }),
        ...(skillPackFiles === undefined ? {} : { skillPackFiles: [...skillPackFiles] }),
        ...(modelBudget === undefined ? {} : { modelBudget }),
        ...(builderBudget === undefined ? {} : { builderBudget: { ...builderBudget } }),
        ...present('reviewerBudget', reviewerBudget),
        ...(deadlineMs === undefined ? {} : { deadlineMs }),
        ...(secretAckTimeoutMs === undefined ? {} : { secretAckTimeoutMs }),
        ...(selectedOutputCopies === undefined ? {} : { selectedOutputCopies: [...selectedOutputCopies] }),
        ...(copyOutput === undefined ? {} : { copyOutput }),
        ...present('factoryBase', factoryBase),
        ...(imageSourceMaxBytes === undefined ? {} : { imageSourceMaxBytes }),
        ...(editSourceMaxBytes === undefined ? {} : { editSourceMaxBytes }),
        ...(continueSession === undefined ? {} : { continueSession: { ...continueSession } }),
        ...(pushPolicy === undefined ? {} : { pushPolicy: hostPushPolicy(pushPolicy) }),
      };
      const endpoint = await (configuration.ownerEndpoint ? configuration.ownerEndpoint(context) : workerOwnerEndpoint(configuration.root, context));
      const channel = await connect(endpoint, {
        kind: 'host-boot',
        binding: { workId: context.workId, environmentRef: context.environmentRef, bootRef: context.bootRef },
      });
      const close = () => {
        if (live.get(context.invocationId)?.channel === channel) live.delete(context.invocationId);
        channel.close();
      };
      invocation.signal.addEventListener('abort', close, { once: true });
      try {
        if (invocation.signal.aborted) throw new Error('WORKER_LAUNCH_INVALID');
        const inbox = mailbox(channel);
        if (delivery?.credential !== undefined) {
          // Host handshake (spec §8.1): the credential reaches the owner's tool path BEFORE the worker exists; it is never in the launch payload.
          const credentialId = randomUUID();
          inbox.expect(credentialId);
          await channel.send({
            protocol_version: protocolVersion,
            controller_run_id: null,
            message_id: credentialId,
            reply_to: null,
            kind: 'deliver-credential',
            payload: { context, token: delivery.credential.token },
          });
          const reply = await inbox.next(message => message.reply_to === credentialId);
          inbox.release(credentialId);
          if (!reply || reply.kind !== 'credential-result' || JSON.stringify(reply.payload) !== '{"status":"delivered"}')
            throw new Error('CREDENTIAL_DELIVERY_FAILED');
        }
        const id = randomUUID();
        inbox.expect(id);
        await channel.send({ protocol_version: protocolVersion, controller_run_id: null, message_id: id, reply_to: null, kind: 'launch-worker', payload });
        const receive = async (kind: string) => {
          const response = await inbox.next(message => message.reply_to === id);
          if (!response || response.kind !== kind || response.message_id !== id || response.controller_run_id !== null)
            throw new Error('WORKER_EXECUTION_UNCERTAIN');
          return response.payload;
        };
        const acknowledgement = z
          .discriminatedUnion('status', [
            z.strictObject({ status: z.literal('requested'), worker: z.string() }),
            z.strictObject({ status: z.literal('failure'), code: z.enum(['WORKER_LAUNCH_INVALID', 'STALE_TOOL_CONTEXT', 'WORKER_LAUNCH_UNCERTAIN']) }),
          ])
          .parse(await receive('worker-launch-result'));
        if (acknowledgement.status === 'failure') throw new Error(acknowledgement.code);
        if (acknowledgement.worker !== context.invocationId) throw new Error('WORKER_EXECUTION_UNCERTAIN');
        live.set(acknowledgement.worker, { channel, inbox, context, launchId: id, handoff: context.role === 'builder' && invocation.handoff !== undefined });
        // Ticket 12: handoff notices of a suspended Builder (frames of this launch), consumed in order by `handoffs.next()`.
        const handoffs: HandoffEvent[] = [];
        let waiting: ((event: HandoffEvent | null) => void) | undefined;
        let finished = false;
        const endHandoffs = () => {
          finished = true;
          waiting?.(null);
          waiting = undefined;
        };
        // One ordered pump: start receipt, then at most one ask_user notification (answered with the Control's ACK), then completion.
        let startedResolve!: (value: Started) => void, startedReject!: (error: unknown) => void;
        let completedResolve!: (value: z.infer<typeof completionSchema>) => void, completedReject!: (error: unknown) => void;
        const started = new Promise<Started>((resolve, reject) => {
          startedResolve = resolve;
          startedReject = reject;
        });
        const completed = new Promise<z.infer<typeof completionSchema>>((resolve, reject) => {
          completedResolve = resolve;
          completedReject = reject;
        });
        void started.catch(() => {
          // Observed at once; the start is awaited, and its failure answered, by the launch.
        });
        void completed.catch(() => {
          // Observed at once; the completion is awaited, and its failure answered, by the launch.
        });
        const questionSchema = z.strictObject({ context: z.record(z.string(), z.string()), question: workerQuestionSchema });
        void (async () => {
          let start: z.infer<typeof startSchema> | undefined;
          let asked = false;
          try {
            while (true) {
              // Frames of this launch (start, ask_user notification, completion) share its reply_to; deliver replies have their own.
              const message = await inbox.next(frame => frame.reply_to === id);
              if (!message || message.controller_run_id !== null) throw new Error('WORKER_EXECUTION_UNCERTAIN');
              if (message.kind === 'worker-question') {
                const parsed = questionSchema.safeParse(message.payload);
                if (
                  !start ||
                  asked ||
                  !parsed.success ||
                  message.message_id !== parsed.data.question.questionId ||
                  context.role !== 'builder' ||
                  Object.keys(parsed.data.context).length !== Object.keys(context).length ||
                  Object.entries(context).some(([key, value]) => parsed.data.context[key] !== value) ||
                  parsed.data.question.reference.workId !== context.workId
                )
                  throw new Error('WORKER_EXECUTION_UNCERTAIN');
                asked = true;
                // No ACK unless the handler confirms: a failed commit leaves the worker unacknowledged (it ends; the completion repeats it).
                const ack = events?.question
                  ? await events.question(parsed.data.question).catch(() => undefined)
                  : { status: 'refused' as const, code: 'QUESTIONS_NOT_ENABLED' };
                if (ack)
                  await channel.send({
                    protocol_version: protocolVersion,
                    controller_run_id: null,
                    message_id: randomUUID(),
                    reply_to: message.message_id,
                    kind: 'question-ack',
                    payload: ack.status === 'recorded' ? { status: 'recorded' } : { status: 'refused', code: ack.code },
                  });
                continue;
              }
              if (message.message_id !== id) throw new Error('WORKER_EXECUTION_UNCERTAIN');
              if (message.kind === 'worker-handoff' && start && context.role === 'builder' && invocation.handoff) {
                const event = handoffEventSchema.parse(message.payload) as HandoffEvent;
                if (waiting) {
                  const resolve = waiting;
                  waiting = undefined;
                  resolve(event);
                } else handoffs.push(event);
                continue;
              }
              if (message.kind === 'worker-started' && !start) {
                const parsed = startSchema.parse(message.payload);
                if (
                  parsed.receipt.workId !== context.workId ||
                  parsed.invocation.executionId !== context.executionId ||
                  parsed.invocation.invocationId !== context.invocationId
                )
                  throw new Error('WORKER_EXECUTION_UNCERTAIN');
                start = parsed;
                // The Harness of the profile this launch ran, as the worker's start receipt records it.
                startedResolve({ ...parsed, harness: harnessOf(request.data.profile.harness), profile: startProfile });
                continue;
              }
              if (message.kind === 'worker-completed' && start) {
                const parsed = completionSchema.parse(message.payload);
                // A preserved session is the Builder's only, under this installation's runtime tree (checked again by observe before any use).
                if (saysBuilderFacts(parsed) && context.role !== 'builder') throw new Error('WORKER_EXECUTION_UNCERTAIN');
                if (parsed.status === 'boot-swap' && context.role !== 'builder') throw new Error('WORKER_EXECUTION_UNCERTAIN');
                if (parsed.status === 'question' && (context.role !== 'builder' || parsed.question.reference.workId !== context.workId))
                  throw new Error('WORKER_EXECUTION_UNCERTAIN');
                // A reviewer opinion must be THIS invocation's, of its role and round; a Builder never returns one.
                if (
                  parsed.status === 'success' &&
                  parsed.opinion &&
                  (context.role === 'builder' ||
                    parsed.opinion.role !== context.role ||
                    parsed.opinion.invocationId !== context.invocationId ||
                    parsed.opinion.round !== invocation.review?.round)
                )
                  throw new Error('WORKER_EXECUTION_UNCERTAIN');
                completedResolve(parsed as WorkerCompletion);
                endHandoffs();
                return;
              }
              throw new Error('WORKER_EXECUTION_UNCERTAIN');
            }
          } catch (error) {
            startedReject(error);
            completedReject(error);
            endHandoffs();
          }
        })();
        return {
          worker: acknowledgement.worker,
          started,
          completed: completed as Promise<WorkerCompletion>,
          /** Next handoff of this Builder, or null once the worker completed (or the channel failed). */
          handoffs: {
            next(): Promise<HandoffEvent | null> {
              if (handoffs.length) return Promise.resolve(handoffs.shift()!);
              if (finished) return Promise.resolve(null);
              return new Promise(resolve => {
                waiting = resolve;
              });
            },
          },
          close() {
            invocation.signal.removeEventListener('abort', close);
            close();
          },
        };
      } catch (error) {
        invocation.signal.removeEventListener('abort', close);
        close();
        throw error;
      }
    },
  };
}

/** Technical fixed-entrypoint composition only; not Control authorization. */
export async function runWorkerProcess(bootstrap: unknown, signal: AbortSignal, ipc?: WorkerIpc) {
  const { run } = await import('./worker-process.js');
  return run(bootstrap, signal, ipc);
}

/** The pi SDK, which only a Pi session loads, resolved without loading it: a start that needs it fails early when its main file is absent. */
export async function resolvePiSdk(): Promise<void> {
  await access(fileURLToPath(import.meta.resolve('#factory-pi')), constants.R_OK).catch(() => {
    throw new Error('PI_SDK_UNRESOLVED');
  });
}

// Narrow standalone installation prerequisite; no arbitrary auth routing/CRUD.
export { firstFactoryOAuthLogin } from './factory-oauth.js';

// The Triager role. Host facade of one attempt and the agent the Investigation Environment runs.
export { createTriager, runTriagerAgent, triagerAttemptDirectory, triagerToolNames } from './triager.js';
// The session files the attempts leave, for the transcript command, usage and retention.
export { createTriagerDetails } from './triager-details.js';
export type { McpRegistration, TriagerCompletion, TriagerConfiguration, TriagerHost } from './triager.js';
export { activeMcpSources, type McpSources } from './mcp-selection.js';
export { triagerActivationFields, type TriagerActivation } from './skill-pack.js';

// The Retrospector role: the same Host facade of one attempt, on either Harness, with the session of the `retro` skill.
export { createRetrospector, retrospectorAttemptDirectory, runRetrospectorAgent } from './retrospector.js';
export { createRetrospectorDetails } from './retrospector-details.js';
export { createRetroSessions } from './retro-sessions.js';
export { readLostSession } from './lost-session.js';
export { builderSessionCopyName, reviewerSessionCopyName } from './session-copy.js';
export type { RetrospectorConfiguration, RetrospectorHost } from './retrospector.js';
