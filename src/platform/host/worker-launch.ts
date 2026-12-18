import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { constants } from 'node:fs';
import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, open, readFile, realpath, writeFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import { workerLaunchSchema, type WorkerLaunch } from './worker-bootstrap.js';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import {
  builderBudgetV1,
  harnessOf,
  isWorkerRefusal,
  qualificationRequestsV1,
  reviewerBudgetV1,
  sdkErrors,
  sessionFormats,
  type InterruptionCause,
  type SdkError,
  type UsageQueryResult,
} from '../../contracts/index.js';
import {
  createOwnerSecretReceiver,
  harnessFailures,
  interruptionCauseField,
  mcpCallsSchema,
  overageSchema,
  retryAfterSecondsSchema,
  usageQueryResultSchema,
  reviewContextResultSchema,
  reviewContextWriteSchema,
  reviewContextWriteTimeoutMs,
  secretSyncLimit,
  type SecretChannelFailure,
} from './worker-secret-ipc.js';
import { serveQuestionRelay, workerQuestionSchema, type QuestionRelayAck, type WorkerQuestionRequest } from './worker-question-ipc.js';
import {
  copyPreservedSession,
  observePreservedSessionOutcome,
  sessionNeverWritten,
  sessionRefusalSchema,
  type HostSessionRef,
  type PreservedSessionOutcome,
} from './worker-session-file.js';
import {
  agentProfileDirectory,
  bootRef,
  createAgentDirectory,
  profileSessionsDirectory,
  recordWorkerLaunch,
  workerRuntimeDirectory,
} from './boot-runtime-tree.js';
import { agentDirectoryName, fileName } from './worker-session-ref.js';

const run = promisify(execFile);

const bindingSchema = z.strictObject({
  workId: z.string().min(1).max(512),
  environmentRef: z.string().regex(/^env-[a-f0-9]{64}$/),
  bootRef,
  invocationId: z.string().min(1).max(128),
  role: z.enum(['standards', 'spec', 'builder']),
});
/**
 * v2 ticket 06: a boot whose guest is NOT a process of this host (no systemd unit owns it). Its workers are children of the trusted host
 * process that owns the boot's tool channel and its owner endpoint (the controller owner process); the boot identity and the private
 * runtime directory are what the launch is correlated with. `ownerEndpoint` is that process's own discovery of the endpoint it serves.
 */
export type HostedWorkerBoot = {
  supervision: 'host-process';
  workId: string;
  environmentRef: string;
  bootRef: string;
  runtimeDirectory: string;
  ownerEndpoint(context: WorkerLaunch['context']): Promise<string>;
};
function planHostedLaunch(boot: HostedWorkerBoot, bindingInput: unknown) {
  const binding = bindingSchema.safeParse(bindingInput);
  if (!binding.success || !bootRef.safeParse(boot.bootRef).success) throw new Error('WORKER_LAUNCH_INVALID');
  const request = binding.data;
  if (
    boot.workId !== request.workId ||
    boot.environmentRef !== request.environmentRef ||
    boot.bootRef !== request.bootRef ||
    !isAbsolute(boot.runtimeDirectory) ||
    resolve(boot.runtimeDirectory) !== boot.runtimeDirectory
  )
    throw new Error('WORKER_BOOT_MISMATCH');
  if (process.versions.node.split('.')[0] !== '24' || !isAbsolute(process.execPath)) throw new Error('WORKER_NODE24_REQUIRED');
  return {
    executable: process.execPath,
    argv: [fileURLToPath(new URL('../../entrypoints/worker.js', import.meta.url))],
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'] as const,
    detached: false as const,
    env: {
      PATH: '',
      LANG: 'C',
      LC_ALL: 'C',
      NODE_DISABLE_COMPILE_CACHE: '1',
      TMPDIR: join(boot.runtimeDirectory, 't'),
      XDG_CACHE_HOME: join(boot.runtimeDirectory, 'c'),
    },
  };
}

export async function unitState(unit: string) {
  // Read-only query of the exact name derived from a validated boot, never a caller-supplied command.
  const { stdout } = await run('systemctl', ['--user', 'show', unit, '--property=LoadState,ActiveState,SubState,InvocationID,ControlGroup,MainPID,Result'], {
    timeout: 10000,
    maxBuffer: 16384,
  });
  const result: Record<string, string> = {};
  for (const line of stdout.trim().split('\n')) {
    const index = line.indexOf('=');
    if (index < 1 || Object.hasOwn(result, line.slice(0, index))) throw new Error('INVALID_MANAGER_OBSERVATION');
    result[line.slice(0, index)] = line.slice(index + 1);
  }
  return result;
}

async function privatePath(path: string) {
  const info = await lstat(path);
  if ((await realpath(path)) !== path || !info.isDirectory() || info.isSymbolicLink() || info.uid !== process.getuid?.() || info.mode & 0o077)
    throw new Error('WORKER_PRIVATE_PATH_REQUIRED');
}
async function privateJson(path: string) {
  const info = await lstat(path);
  if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1 || info.uid !== process.getuid?.() || info.mode & 0o077 || info.size > 65536)
    throw new Error('WORKER_BOOT_MISMATCH');
  try {
    const value: unknown = JSON.parse(await readFile(path, 'utf8'));
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('WORKER_BOOT_MISMATCH');
    return value as Record<string, unknown>;
  } catch {
    throw new Error('WORKER_BOOT_MISMATCH');
  }
}
/** Private Host discovery for the explicitly configured installation. Control
 * consumes only an opaque endpoint; no PID/group discovery in business rules. */
export async function workerOwnerEndpoint(root: string, context: WorkerLaunch['context']) {
  const binding = bindingSchema.parse({
    workId: context.workId,
    environmentRef: context.environmentRef,
    bootRef: context.bootRef,
    invocationId: context.invocationId,
    role: context.role,
  });
  await privatePath(root);
  const directory = join(root, 'environments', binding.environmentRef);
  await privatePath(join(root, 'environments'));
  await privatePath(directory);
  const owner = await privateJson(join(directory, 'owner.json'));
  const current = await privateJson(join(directory, 'current.json'));
  if (
    owner.workId !== binding.workId ||
    owner.environment !== binding.environmentRef ||
    current.environment !== binding.environmentRef ||
    current.boot !== binding.bootRef
  )
    throw new Error('WORKER_BOOT_MISMATCH');
  const runtime = workerRuntimeDirectory(root, binding.bootRef);
  await privatePath(join(root, 'r'));
  await privatePath(runtime);
  const runtimeOwner = await privateJson(join(runtime, 'owner.json'));
  if (runtimeOwner.environment !== binding.environmentRef || runtimeOwner.boot !== binding.bootRef) throw new Error('WORKER_BOOT_MISMATCH');
  return join(runtime, 'owner');
}

const reference = z.strictObject({ workId: z.string(), id: z.uuid() });
// #109: the code of a Builder closed by a byte limit of its qualification says which one.
const limitCodes = {
  'tool-bytes': 'WORKER_TOOL_BYTES_LIMIT',
  context: 'WORKER_CONTEXT_LIMIT',
  'provider-bytes': 'WORKER_PROVIDER_OUTPUT_LIMIT',
} as const;
// The failures a Harness reports that repeating cannot fix.
const harnessFailureCodes = {
  'credential-refused': 'WORKER_CREDENTIAL_REFUSED',
  'model-not-found': 'WORKER_MODEL_NOT_FOUND',
  'quota-limit': 'WORKER_HARNESS_QUOTA_LIMIT',
  'rate-limit': 'WORKER_HARNESS_RATE_LIMIT',
  'provider-refused': 'WORKER_PROVIDER_REFUSED',
} as const satisfies Record<(typeof harnessFailures)[number], string>;
/** An own interrupted Builder: its budget count, a Harness or provider failure or a byte limit, else a plain interruption. */
function builderInterruptedCode(result: {
  budgetExhausted?: 'requests' | 'tools' | undefined;
  providerUnavailable?: true | undefined;
  harnessFailure?: keyof typeof harnessFailureCodes | undefined;
  limitExceeded?: keyof typeof limitCodes | undefined;
}): string {
  if (result.budgetExhausted) return 'WORKER_BUDGET_EXHAUSTED';
  if (result.harnessFailure) return harnessFailureCodes[result.harnessFailure];
  if (result.providerUnavailable) return 'WORKER_PROVIDER_UNAVAILABLE';
  return result.limitExceeded ? limitCodes[result.limitExceeded] : 'WORKER_INTERRUPTED';
}
/** The wait facts a quota or rate limit carries: the wait its provider asked for and the usage endpoint's answer. */
const limitedWaitFacts = (limited: boolean, result: { retryAfterSeconds?: number | undefined; usageQuery?: UsageQueryResult | undefined }) => ({
  ...(limited && result.retryAfterSeconds !== undefined ? { retryAfterSeconds: result.retryAfterSeconds } : {}),
  ...(limited && result.usageQuery ? { usageQuery: result.usageQuery } : {}),
});
/** The failure of an own interrupted Builder keeps its code and carries the cause its worker knew, if any, the quota's reset, the wait the
 * provider asked for and the usage endpoint's answer with a quota or rate limit, and the SDK error class of a rate limit. */
function builderInterrupted(
  result: Parameters<typeof builderInterruptedCode>[0] & {
    cause?: InterruptionCause | undefined;
    quotaResetsAt?: string | undefined;
    retryAfterSeconds?: number | undefined;
    usageQuery?: UsageQueryResult | undefined;
    sdkError?: SdkError | undefined;
  },
) {
  const limited = result.harnessFailure === 'quota-limit' || result.harnessFailure === 'rate-limit';
  return {
    code: builderInterruptedCode(result),
    ...(result.cause ? { cause: result.cause } : {}),
    ...(result.harnessFailure === 'quota-limit' && result.quotaResetsAt ? { quotaResetsAt: result.quotaResetsAt } : {}),
    ...limitedWaitFacts(limited, result),
    ...(result.harnessFailure === 'rate-limit' && result.sdkError ? { sdkError: result.sdkError } : {}),
  };
}
/** The MCP calls per server an own Builder's result reported, and whether it ran in paid overage, whatever the result is (none for any other). */
const ownCalls = (result: object, own: boolean) => ({
  ...(own && 'mcpCalls' in result && result.mcpCalls ? { mcpCalls: result.mcpCalls as Record<string, number> } : {}),
  ...(own && 'overage' in result && result.overage ? { overage: true as const } : {}),
});
/** The session an own interrupted Builder left, measured by `factory usage`; one never written is told apart from an unknown one. */
async function interruptedSession(root: string, sessionsDirectory: string, session: HostSessionRef | undefined, file: unknown) {
  if (session) return { session };
  return (await sessionNeverWritten(root, sessionsDirectory, file).catch(() => false)) ? { sessionAbsent: true as const } : {};
}
/** The session an own worker preserved, as this owner observes it after the worker ended, or why it does not (a failure reports none). */
async function observedSession(
  root: string,
  sessionsDirectory: string,
  result: { status: string; sessionFile?: unknown; sessionTools?: unknown },
  request: WorkerLaunch,
): Promise<PreservedSessionOutcome | undefined> {
  if (result.status === 'failure') return undefined;
  return observePreservedSessionOutcome(root, sessionsDirectory, result.sessionFile, result.sessionTools, request).catch((): PreservedSessionOutcome => ({
    refused: 'SESSION_OBSERVATION_FAILED',
  }));
}
/** The reason a completion carries when the owner did not observe the session (#789). */
const sessionRefusalOf = (observed: PreservedSessionOutcome | undefined) => (observed?.refused ? { sessionRefusal: observed.refused } : {});
/** The code of a worker's refusal (only a failure carries a code), else the uncertain end. */
const refusedOrUncertain = (result: object) =>
  'code' in result && typeof result.code === 'string' && isWorkerRefusal(result.code) ? result.code : 'WORKER_EXECUTION_UNCERTAIN';
const startedInvocation = z.strictObject({ executionId: z.string(), invocationId: z.string() });
const askedSchema = workerQuestionSchema.extend({ acknowledged: z.boolean() });
const completedSchema = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.literal('success'),
    receipt: reference,
    opinion: z.record(z.string(), z.json()).optional(),
    session: z.record(z.string(), z.json()).optional(),
    mcpCalls: mcpCallsSchema.optional(),
    overage: overageSchema,
  }),
  z.strictObject({
    status: z.literal('failure'),
    code: z.string(),
    cause: interruptionCauseField,
    session: z.record(z.string(), z.json()).optional(),
    sessionAbsent: z.literal(true).optional(),
    quotaResetsAt: z.iso.datetime().optional(),
    retryAfterSeconds: retryAfterSecondsSchema,
    usageQuery: usageQueryResultSchema.optional(),
    sdkError: z.enum(sdkErrors).optional(),
    mcpCalls: mcpCallsSchema.optional(),
    overage: overageSchema,
  }),
  z.strictObject({
    status: z.literal('question'),
    receipt: reference,
    question: askedSchema,
    session: z.record(z.string(), z.json()).optional(),
    mcpCalls: mcpCallsSchema.optional(),
    overage: overageSchema,
  }),
  // v2 ticket 09 (V2-13): the Builder yielded at a call boundary because its boot is about to be swapped; its session is preserved.
  z.strictObject({
    status: z.literal('boot-swap'),
    receipt: reference,
    session: z.record(z.string(), z.json()).optional(),
    sessionRefusal: sessionRefusalSchema.optional(),
    mcpCalls: mcpCallsSchema.optional(),
    overage: overageSchema,
  }),
]);
/**
 * Ticket 13 (spec §6.4 "novas rodadas preferem sessões compatíveis"): a later round of the same reviewer role continues its previous
 * session when that JSONL is a regular, non-linked file of an earlier worker profile of THIS boot owner's runtime directory. It is
 * COPIED (exclusive, 0600) into the new profile, so the earlier file is never written by two processes. Anything else is a recorded
 * replacement (new session), never a silent reuse.
 */
export async function prepareReviewerContinuation(
  runtimeDirectory: string,
  profileDirectory: string,
  from: string,
): Promise<{ mode: 'continued'; from: string; file: string } | { mode: 'replaced'; from: string; code: string }> {
  const replaced = (code: string) => ({ mode: 'replaced' as const, from, code });
  const parts = isAbsolute(from) && resolve(from) === from ? from.slice(runtimeDirectory.length).split('/') : [];
  if (
    !from.startsWith(`${runtimeDirectory}/`) ||
    parts.length !== 5 ||
    !agentDirectoryName.test(parts[1]!) ||
    dirname(from) !== profileSessionsDirectory(agentProfileDirectory(join(runtimeDirectory, parts[1]!))) ||
    !fileName.test(parts[4]!)
  )
    return replaced('SESSION_NOT_IN_BOOT');
  const agent = join(runtimeDirectory, parts[1]!);
  let handle;
  try {
    handle = await open(from, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch {
    return replaced('SESSION_UNAVAILABLE');
  }
  try {
    for (const directory of [agent, agentProfileDirectory(agent), profileSessionsDirectory(agentProfileDirectory(agent))]) {
      const info = await lstat(directory);
      if (!info.isDirectory() || info.isSymbolicLink() || info.uid !== process.getuid?.() || info.mode & 0o077) return replaced('SESSION_UNSAFE');
    }
    const info = await handle.stat();
    if (!info.isFile() || info.uid !== process.getuid?.() || info.size > 8 * 1024 * 1024) return replaced('SESSION_UNSAFE');
    const data = await handle.readFile();
    const file = join(profileSessionsDirectory(profileDirectory), basename(from));
    await writeFile(file, data, { flag: 'wx', mode: 0o600 });
    return { mode: 'continued', from, file };
  } catch {
    return replaced('SESSION_COPY_FAILED');
  } finally {
    await handle.close();
  }
}

/**
 * Ticket 59: the maximum model requests of the session this launch starts, from the same Host policy the worker turns into its limits
 * (`budgetFor`): the repository's Builder or Reviewer override, `builder-v1`, `reviewer-v1`, else the bounded qualification.
 */
export function sessionRequestBudget(request: Pick<WorkerLaunch, 'context' | 'modelBudget' | 'builderBudget' | 'reviewerBudget'>): number {
  const role = request.context.role;
  if (request.modelBudget === 'builder-v1' && role === 'builder') return request.builderBudget?.requests ?? builderBudgetV1.requests;
  if (request.modelBudget === 'reviewer-v1' && role !== 'builder') return request.reviewerBudget?.requests ?? reviewerBudgetV1.requests;
  return qualificationRequestsV1;
}
/**
 * Ticket 59: the Execution end of an owner-closed secret channel. Channel or lifetime loss (and the owner's own close) stays the uncertain
 * end it always was; a refused sync is its own cause (`WORKER_SECRET_SYNC_<REASON>`), never a provider failure or a silent uncertainty.
 */
export function secretChannelEndCode(reason: SecretChannelFailure): string {
  return reason === 'disconnect' || reason === 'abort' || reason === 'closed'
    ? 'WORKER_EXECUTION_UNCERTAIN'
    : `WORKER_SECRET_SYNC_${reason.toUpperCase().replace('-', '_')}`;
}

/** Spawn only inside the existing correlated boot owner. Failures after claiming
 * remain uncertain: caller retains its invocation tombstone and must not retry.
 * Except a worker's refusal (`isWorkerRefusal`): thrown before any model request
 * or tool call, it ends the Execution with its own code. */
export async function launchWorker(
  host: HostedWorkerBoot,
  input: WorkerLaunch,
  endpoint: string,
  root: string,
  signal: AbortSignal,
  secrets: { registerSecret(value: string): void; revoke(): void },
  /** Builder ask_user relay: the owner forwards the preserved request to the Control and returns its ACK (spec §5.5). */
  relay?: { question(question: WorkerQuestionRequest): Promise<QuestionRelayAck> },
  /** Ticket 12: the suspended Builder's handoff notice, forwarded by the owner on the host-boot channel. */
  onHandoff: (event: Record<string, unknown>) => void = () => {
    // A launch without a handoff listener has no one to tell of the notice.
  },
) {
  const request = workerLaunchSchema.parse(input);
  const binding = {
    workId: request.context.workId,
    environmentRef: request.context.environmentRef,
    bootRef: request.context.bootRef,
    invocationId: request.context.invocationId,
    role: request.context.role,
  };
  const plan = planHostedLaunch(host, binding);
  // Ticket 59: derived before any effect, so an invalid budget never leaves a spawned child without its receiver.
  const secretSyncs = secretSyncLimit(sessionRequestBudget(request));
  await privatePath(host.runtimeDirectory);
  const directory = await createAgentDirectory(host.runtimeDirectory);
  const profileDirectory = agentProfileDirectory(directory);
  const sessionsDirectory = profileSessionsDirectory(profileDirectory);
  for (const path of [profileDirectory, sessionsDirectory, join(directory, 't'), join(directory, 'c')]) await mkdir(path, { mode: 0o700 });
  // Acceptance finding A7: the directory names its invocation, so the session of a worker that never returns (a lost boot) stays attributable.
  await recordWorkerLaunch(directory, {
    workId: request.context.workId,
    executionId: request.context.executionId,
    invocationId: request.context.invocationId,
    role: request.context.role,
  });
  const { continueSession, ...launched } = request;
  // The EXACT observed preserved session, copied into this worker's own private sessions directory before it exists. Only a
  // session of the same Harness is continued (`observe`), so it is read in the format of this launch's.
  const format = sessionFormats[harnessOf(request.profile.harness)];
  const continuedSession = continueSession ? await copyPreservedSession(root, sessionsDirectory, continueSession, format) : undefined;
  const session =
    request.review?.continueFrom === undefined
      ? undefined
      : await prepareReviewerContinuation(host.runtimeDirectory, profileDirectory, request.review.continueFrom);
  const bootstrap = {
    ...launched,
    ...(continuedSession ? { continuedSession } : {}),
    ...(request.review ? { review: { ...request.review, ...(session ? { session } : {}) } } : {}),
    version: 1,
    profile: { ...request.profile, directory: profileDirectory },
    endpoint,
    recordsRoot: root,
  };
  if (Buffer.byteLength(JSON.stringify(bootstrap)) > 65536 || signal.aborted) throw new Error('WORKER_BOOTSTRAP_INVALID');
  // The owner endpoint this process serves for the boot must be the one of the runtime directory the worker is created in.
  if ((await host.ownerEndpoint(request.context)) !== join(host.runtimeDirectory, 'owner') || signal.aborted) throw new Error('WORKER_BOOT_MISMATCH');
  // A hosted boot has no cgroup to end what the worker leaves, so its Claude Code binary dies with it (`spawnClaudeCode` in Workers).
  const child = spawn(plan.executable, plan.argv, {
    stdio: [...plan.stdio],
    detached: plan.detached,
    env: { ...plan.env, TMPDIR: join(directory, 't'), XDG_CACHE_HOME: join(directory, 'c') },
  });
  return superviseWorker(child, request, root, sessionsDirectory, signal, secrets, secretSyncs, relay, onHandoff, bootstrap);
}
/** The launched child's protocol (start receipt, result, handoff, secrets, questions): the same whatever supervises the boot. */
function superviseWorker(
  child: ReturnType<typeof spawn>,
  request: WorkerLaunch,
  root: string,
  sessionsDirectory: string,
  signal: AbortSignal,
  secrets: { registerSecret(value: string): void; revoke(): void },
  secretSyncs: number,
  relay: { question(question: WorkerQuestionRequest): Promise<QuestionRelayAck> } | undefined,
  onHandoff: (event: Record<string, unknown>) => void,
  bootstrap: object,
) {
  let startResolve!: (value: { receipt: z.infer<typeof reference>; invocation: z.infer<typeof startedInvocation> }) => void;
  let startReject!: (error: Error) => void;
  const started = new Promise<{ receipt: z.infer<typeof reference>; invocation: z.infer<typeof startedInvocation> }>((resolve, reject) => {
    startResolve = resolve;
    startReject = reject;
  });
  void started.catch(() => {
    // Attached at once, as the owner may still be sending its acknowledgement; the start is awaited, and its failure answered, by the
    // launch.
  });
  let completeResolve!: (value: z.infer<typeof completedSchema>) => void;
  const completed = new Promise<z.infer<typeof completedSchema>>(resolve => {
    completeResolve = resolve;
  });
  const abort = () => {
    if (child.connected)
      child.send({ kind: 'abort' }, () => {
        // An abort that cannot be sent finds the worker's channel already closing; its exit settles the launch as uncertain.
      });
  };
  signal.addEventListener('abort', abort, { once: true });
  let startReference: z.infer<typeof reference> | undefined;
  let resulted = false;
  const secretReceiver = createOwnerSecretReceiver(
    child,
    request.context,
    signal,
    () => startReference !== undefined,
    value => secrets.registerSecret(value),
    reason => {
      startReject(new Error('WORKER_START_UNCERTAIN'));
      if (!resulted) completeResolve({ status: 'failure', code: secretChannelEndCode(reason) });
      secrets.revoke();
    },
    secretSyncs,
  );
  const questions =
    relay && request.context.role === 'builder'
      ? serveQuestionRelay(
          child,
          request.context,
          signal,
          () => startReference !== undefined,
          question => relay.question(question),
        )
      : undefined;
  child.on('message', message => {
    if (!message || typeof message !== 'object') return;
    if ('kind' in message && message.kind === 'worker-started' && 'receipt' in message) {
      const parsed = z.strictObject({ kind: z.literal('worker-started'), receipt: reference, invocation: startedInvocation }).safeParse(message);
      // The start observation must name THIS Execution/invocation, not only the Work.
      if (
        parsed.success &&
        parsed.data.receipt.workId === request.context.workId &&
        parsed.data.invocation.executionId === request.context.executionId &&
        parsed.data.invocation.invocationId === request.context.invocationId &&
        !startReference &&
        !signal.aborted
      ) {
        startReference = parsed.data.receipt;
        startResolve({ receipt: parsed.data.receipt, invocation: parsed.data.invocation });
      }
    }
    if ('kind' in message && message.kind === 'worker-result') {
      const parsed = z
        .discriminatedUnion('status', [
          z.strictObject({
            kind: z.literal('worker-result'),
            status: z.enum(['completed', 'interrupted', 'boot-swap']),
            receipt: reference,
            sessionFile: z.string().nullable().optional(),
            sessionTools: z.array(z.string()).max(16).optional(),
            opinion: z.record(z.string(), z.json()).optional(),
            budgetExhausted: z.enum(['requests', 'tools']).optional(),
            providerUnavailable: z.literal(true).optional(),
            harnessFailure: z.enum(harnessFailures).optional(),
            quotaResetsAt: z.iso.datetime().optional(),
            retryAfterSeconds: retryAfterSecondsSchema,
            usageQuery: usageQueryResultSchema.optional(),
            sdkError: z.enum(sdkErrors).optional(),
            limitExceeded: z.enum(['tool-bytes', 'context', 'provider-bytes']).optional(),
            cause: interruptionCauseField,
            mcpCalls: mcpCallsSchema.optional(),
            overage: overageSchema,
          }),
          z.strictObject({ kind: z.literal('worker-result'), status: z.literal('failure'), code: z.string() }),
          z.strictObject({
            kind: z.literal('worker-result'),
            status: z.literal('question'),
            receipt: reference,
            sessionFile: z.string().nullable().optional(),
            sessionTools: z.array(z.string()).max(16).optional(),
            question: askedSchema,
            mcpCalls: mcpCallsSchema.optional(),
            overage: overageSchema,
          }),
        ])
        .safeParse(message);
      if (parsed.success) {
        const result = parsed.data;
        const own =
          result.status !== 'failure' &&
          startReference !== undefined &&
          result.receipt.id === startReference.id &&
          result.receipt.workId === startReference.workId;
        resulted = true; // the exit/secret-channel end that follows must not pre-empt this result while its session is observed
        // The preserved session is observed by this owner after the worker ended (no content leaves; absent if not observable).
        void (async () => {
          const observed = own ? await observedSession(root, sessionsDirectory, result, request) : undefined;
          const session = observed?.session;
          const preserved = { ...(session ? { session } : {}), ...ownCalls(result, own) };
          if (result.status === 'question' && own && request.context.role === 'builder' && result.question.reference.workId === request.context.workId) {
            completeResolve({ status: 'question', receipt: result.receipt, question: result.question, ...preserved });
          } else if (result.status === 'completed' && own)
            completeResolve({ status: 'success', receipt: result.receipt, ...(result.opinion ? { opinion: result.opinion } : {}), ...preserved });
          // v2 ticket 09: only a Builder yields for a boot swap.
          // #789: without the session, the swap is told the concrete reason the owner did not observe it.
          else if (result.status === 'boot-swap' && own && request.context.role === 'builder')
            completeResolve({ status: 'boot-swap', receipt: result.receipt, ...preserved, ...sessionRefusalOf(observed) });
          // Ticket 48: a Builder closed by its own budget count (worker Host fact) is told apart from any other interruption. Ticket 57: so is a
          // Builder whose model request failed without a Host abort (an operational recovery, bounded by the Work's recoveries; never retried here).
          else
            completeResolve({
              status: 'failure',
              ...(result.status !== 'interrupted'
                ? { code: refusedOrUncertain(result) }
                : own && request.context.role === 'builder'
                  ? {
                      ...builderInterrupted(result),
                      ...(await interruptedSession(root, sessionsDirectory, session, result.sessionFile)),
                      ...ownCalls(result, own),
                    }
                  : { code: 'WORKER_INTERRUPTED' }),
            });
          secretReceiver.close();
        })();
      }
    }
  });
  // A refusal the worker reports, in any phase, ends the Execution with its code; any other error stays uncertain (`lost`).
  child.on('message', message => {
    const parsed = z.strictObject({ kind: z.literal('worker-error'), code: z.string() }).safeParse(message);
    if (!parsed.success || !isWorkerRefusal(parsed.data.code) || resulted) return;
    resulted = true;
    completeResolve({ status: 'failure', code: parsed.data.code });
  });
  // Ticket 12: a started Builder with a handoff policy may notify its suspended handoff; the Host directive goes back on the same IPC.
  child.on('message', message => {
    const parsed = z.strictObject({ kind: z.literal('worker-handoff'), event: z.record(z.string(), z.json()) }).safeParse(message);
    if (
      parsed.success &&
      startReference &&
      request.context.role === 'builder' &&
      request.handoff &&
      !signal.aborted &&
      Buffer.byteLength(JSON.stringify(parsed.data.event)) <= 32768
    )
      onHandoff(parsed.data.event);
  });
  const lost = () => {
    questions?.close();
    secretReceiver.close();
    startReject(new Error('WORKER_START_UNCERTAIN'));
    if (!resulted) completeResolve({ status: 'failure', code: 'WORKER_EXECUTION_UNCERTAIN' });
    signal.removeEventListener('abort', abort);
  };
  child.once('error', lost);
  child.once('exit', lost);
  child.send(bootstrap, error => {
    if (error) {
      lost();
      abort();
    }
  });
  if (signal.aborted) abort();
  const deliver = (directive: Record<string, unknown>) =>
    new Promise<boolean>(resolve => {
      // Review results reach only a Builder launched with a handoff policy; the boot-swap notice (v2 ticket 09) any started Builder.
      if (!child.connected || signal.aborted || !startReference || request.context.role !== 'builder' || (directive.kind !== 'boot-swap' && !request.handoff)) {
        resolve(false);
        return;
      }
      child.send({ kind: 'deliver', directive }, error => resolve(!error));
    });
  // The review context reaches only a started Builder with a handoff policy; its host answers with what it wrote, or why not.
  const writeReviewContext = (input: { round: number; attempt: number; content: string }) =>
    new Promise<z.infer<typeof reviewContextWriteSchema>>(resolve => {
      if (!child.connected || signal.aborted || !startReference || request.context.role !== 'builder' || !request.handoff) {
        resolve({ status: 'failure', code: 'REVIEW_CONTEXT_NOT_APPLICABLE' });
        return;
      }
      const id = randomUUID();
      const done = (result: z.infer<typeof reviewContextWriteSchema>) => {
        clearTimeout(timer);
        child.removeListener('message', answer);
        signal.removeEventListener('abort', aborted);
        resolve(result);
      };
      const answer = (message: unknown) => {
        const parsed = reviewContextResultSchema.safeParse(message);
        if (parsed.success && parsed.data.id === id) done(parsed.data.result);
      };
      const aborted = () => done({ status: 'failure', code: 'REVIEW_CONTEXT_WRITE_UNCONFIRMED' });
      const timer = setTimeout(aborted, reviewContextWriteTimeoutMs);
      child.on('message', answer);
      signal.addEventListener('abort', aborted, { once: true });
      child.send({ kind: 'write-review-context', id, ...input }, error => {
        if (error) aborted();
      });
    });
  return { started, completed, deliver, writeReviewContext };
}
