import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import { z } from 'zod';
import type { ToolDefinition } from '#factory-pi';
import {
  effectDescriptionLimit,
  reviewVerdictLimits as limits,
  reviewerResubmissionsPerAttempt,
  sdkErrors,
  verdictRefusalCodes,
  type InterruptionCause,
  type ReviewerRole,
  type ReviewLimitation,
  type ReviewerNote,
  type ReviewOpinion,
  type ReviewResubmission,
  type SdkError,
  type UsageQueryResult,
  type VerdictFieldOverLimit,
  type VerdictRefusalCode,
} from '../contracts/index.js';
import type { createRecords } from '../records/index.js';
import type { ToolContext } from '../sandbox/index.js';
import { resubmissionRequestText } from './resubmission.js';

/** Host-trusted reviewer input (spec §6.4), from Control through the Host launch; never from the model. */
/** Ticket 13: how the reviewer's session of a later round was obtained by the owner launcher (never chosen by the model). */
export type ReviewerSession = { mode: 'continued'; from: string; file: string } | { mode: 'replaced'; from: string; code: string };
/** How a Reviewer's session of this round was opened, as its opinion records it. */
export type SessionMode = { mode: 'new' | 'continued' | 'replaced'; from: string | null; code: string | null };
export type ReviewInput = {
  round: number;
  attempt: number;
  handoffIndexSha256: string;
  required: readonly string[];
  missing: readonly string[];
  /** Ticket 13 (launch input from Control): the same role's session file of the previous round, to continue when compatible. */
  continueFrom?: string | undefined;
  /** Ticket 13 (set by the owner launcher only): the continued copy or the replacement reason. */
  session?: ReviewerSession | undefined;
};

const text = (max: number) => z.string().min(1).max(max);
// A checkout-relative path (as models write them) is read as /workspace/checkout/<path>; `..` is never accepted.
const guestPath = (max: number) =>
  z.preprocess(
    value => (typeof value === 'string' && !value.startsWith('/') ? `/workspace/checkout/${value}` : value),
    z
      .string()
      .max(max)
      .regex(/^\/(workspace|artifacts)\//)
      .refine(path => !path.split('/').some(part => part === '..' || part === '.'))
      .transform(path => posix.normalize(path)),
  );
const finding = z.strictObject({
  id: z
    .string()
    .max(limits['findings[].id'].max)
    .regex(/^[A-Za-z0-9_.-]+$/),
  basis: z.enum(['rule', 'requirement', 'heuristic']),
  reference: text(limits['findings[].reference'].max),
  location: z.strictObject({ path: guestPath(limits['findings[].location.path'].max), line: z.number().int().positive().max(10_000_000).optional() }),
  summary: text(limits['findings[].summary'].max),
});
const verdictSchema = z.strictObject({
  role: z.enum(['standards', 'spec']),
  conclusion: z.enum(['clean', 'findings', 'incomplete']),
  coverage: z.strictObject({
    scope: z.enum(['incremental', 'broad']),
    justification: text(limits['coverage.justification'].max),
    examined: z.array(guestPath(limits['coverage.examined[]'].max)).max(limits['coverage.examined'].max),
  }),
  findings: z.array(finding).max(limits.findings.max),
  limitations: z
    .array(
      z.strictObject({
        code: z.enum(['SOURCE_UNREADABLE', 'TRUNCATION_NOT_OVERCOME', 'CONTEXT_INSUFFICIENT', 'OTHER']),
        detail: text(limits['limitations[].detail'].max),
      }),
    )
    .max(limits.limitations.max),
  // What the review did not verify, which never prevents its judgement; the codes of `limitations` are what makes it incomplete.
  notes: z
    .array(z.strictObject({ detail: text(limits['notes[].detail'].max) }))
    .max(limits.notes.max)
    .optional(),
});
const overLimitMax = 8;
/** The path of a schema issue as the limits name it (`findings[0].summary`). */
const issuePath = (issue: z.core.$ZodIssue) =>
  issue.path.map((key, at) => (typeof key === 'number' ? `[${key}]` : at ? `.${String(key)}` : String(key))).join('');
/** The verdict fields the schema refused for passing their limit, with the size received; never their content. */
function overLimitOf(issues: readonly z.core.$ZodIssue[]): VerdictFieldOverLimit[] {
  return issues.flatMap(issue => {
    if (issue.code !== 'too_big' || typeof issue.maximum !== 'number') return [];
    const size = typeof issue.input === 'string' || Array.isArray(issue.input) ? issue.input.length : null;
    if (size === null) return [];
    return [{ path: issuePath(issue), limit: issue.maximum, size, unit: typeof issue.input === 'string' ? ('characters' as const) : ('items' as const) }];
  });
}
/** The refused fields of an opinion, as the record keeps them: the first few, never their content. */
function overLimit(issues: readonly z.core.$ZodIssue[]): { overLimit?: VerdictFieldOverLimit[] } {
  const fields = overLimitOf(issues);
  return fields.length ? { overLimit: fields.slice(0, overLimitMax) } : {};
}
/** Why a final message was not an Opinion, in words the reviewer can act on: the error and nothing of the refused text. */
export type VerdictRefusal = { code: VerdictRefusalCode; description: string };
/** The Host's check of a final message: the verdict it holds, or the refusal a resubmission request carries back to the session. */
export type VerdictCheck =
  { success: true; verdict: z.infer<typeof verdictSchema> } | { success: false; refusal: VerdictRefusal; issues: readonly z.core.$ZodIssue[] };
/** The fixed description of a message that is not one JSON object at all. */
const notJson = 'it is not one JSON object (the bare object, or exactly one fenced block holding it, with nothing else around it)';
/**
 * The engine's parse messages in fixed words: the reason of the failure and its position, never the fragment of the refused text the engine
 * quotes back in some of them (`Unexpected token 'c', ..."nclusion":clean}" is not valid JSON`).
 */
/** The parse message of a JSON that ends before its grammar is complete: the only one the engine gives without a position. */
const endsEarly = /unexpected end of json input/i;
const parseReasons: readonly (readonly [RegExp, string])[] = [
  [endsEarly, 'the JSON ends too early'],
  [/expected property name or '\}'|expected double-quoted property name/i, 'a property name is not a double-quoted string'],
  [/expected ':' after property name/i, "a ':' is missing after a property name"],
  [/expected ',' or '\}' after property value/i, "a ',' or '}' is missing after a property value"],
  [/expected ',' or '\]' after array element/i, "a ',' or ']' is missing after an array element"],
  [/unterminated string/i, 'a string is not terminated'],
  [/bad escaped character/i, 'a string escape is not valid'],
  [/bad control character/i, 'a string holds a control character'],
  [/unexpected non-whitespace character after json/i, 'there is text after the JSON object'],
  [/unexpected (token|string|number|character)/i, 'a value the JSON grammar does not allow appears there'],
];

/** The parse failure of the candidate JSON: its reason and position, and nothing of the message that was refused. */
function parseRefusal(error: unknown, candidate: string): string {
  const raw = error instanceof Error ? error.message : '';
  const position = /at position (\d+)/.exec(raw)?.[1] ?? (endsEarly.test(raw) ? String(candidate.length) : '');
  const reason = parseReasons.find(([pattern]) => pattern.test(raw))?.[1] ?? 'the message is not valid JSON';
  return `the JSON does not open: ${reason}${position ? ` at position ${position}` : ''}`;
}
/** The schema rules the JSON broke, each with its path. */
function schemaRefusal(issues: readonly z.core.$ZodIssue[]): string {
  const listed = issues.slice(0, overLimitMax).map(issue => `${issuePath(issue) || '(the object)'}: ${issue.code}`);
  const more = issues.length > overLimitMax ? `, and ${issues.length - overLimitMax} more` : '';
  return `the JSON does not match the schema: ${listed.join('; ')}${more}`;
}
/** The fields over their limit, with the size received and the limit, in the unit of each. */
const limitRefusal = (fields: readonly VerdictFieldOverLimit[]) =>
  `fields over their limit: ${fields
    .slice(0, overLimitMax)
    .map(field => `${field.path}: ${field.size} ${field.unit} (limit ${field.limit} ${field.unit})`)
    .join('; ')}`;

/** The JSON object the message holds: the bare object, or the content of its single fenced block; null when it holds none. */
function verdictCandidate(finalText: string | null): string | null {
  const message = (finalText ?? '').trim();
  const fenced = /^```(?:json)?[ \t]*\n([\s\S]*?)\n[ \t]*```$/.exec(message);
  const candidate = message.startsWith('{') ? message : fenced && !fenced[1]!.includes('```') ? fenced[1]!.trim() : null;
  return candidate !== null && candidate.startsWith('{') ? candidate : null;
}
/** The refusal of a JSON object the schema does not accept: the fields over their limit first, then every other rule it broke. */
function schemaCheck(issues: readonly z.core.$ZodIssue[]): { refusal: VerdictRefusal; issues: readonly z.core.$ZodIssue[] } {
  const over = overLimitOf(issues);
  const overPaths = new Set(over.map(field => field.path));
  const rest = issues.filter(issue => !(issue.code === 'too_big' && overPaths.has(issuePath(issue))));
  const description = [over.length ? limitRefusal(over) : '', rest.length ? schemaRefusal(rest) : ''].filter(Boolean).join('; ');
  return { refusal: { code: over.length ? 'limit' : 'schema', description }, issues };
}

/**
 * The check of the WHOLE final message: a bare JSON object, or exactly one fenced block holding it, that the opinion schema accepts; never
 * extracted from prose. A refusal names the error class and describes it, so the session can ask for the whole Opinion again.
 */
export function checkVerdict(finalText: string | null): VerdictCheck {
  const candidate = verdictCandidate(finalText);
  if (candidate === null) return { success: false, refusal: { code: 'format', description: notJson }, issues: [] };
  let parsed: unknown;
  try {
    parsed = JSON.parse(candidate);
  } catch (error) {
    return { success: false, refusal: { code: 'parse', description: parseRefusal(error, candidate) }, issues: [] };
  }
  const checked = verdictSchema.safeParse(parsed, { reportInput: true });
  return checked.success ? { success: true, verdict: checked.data } : { success: false, ...schemaCheck(checked.error.issues) };
}

/**
 * The fixed resubmission request of a refused final message: the error it names, and only the whole Opinion again in the format the reviewer
 * already has. It never repeats the refused text and never asks for the review to be redone.
 */
export function resubmissionRequest(refusal: VerdictRefusal): string {
  return resubmissionRequestText(`Your final message was not an Opinion in the required format (${refusal.code}): ${refusal.description}.`, {
    result: 'Opinion',
    work: 'review',
    again: 'as the JSON object of the format you were given',
    refused: 'message',
  });
}
/** One Reviewer attempt's format handling: the resubmission requests it made, oldest first, and the one its next turn carries. */
export type ReviewerAttempt = { requests: ReviewResubmission[]; pending: ReviewResubmission | undefined };
/** The turn state of one Reviewer attempt, before any final message was refused. */
export const reviewerAttempt = (): ReviewerAttempt => ({ requests: [], pending: undefined });

/**
 * Takes the Reviewer attempt's next turn: it records, in the attempt, the resubmission request the turn just delivered carried, and returns
 * the prompt of the next one — or null when the message was an Opinion, the requests are used up, or the session closed. Both Harnesses ask
 * the question here, so the same final message gets the same request and the same bound.
 */
export function takeResubmissionTurn(attempt: ReviewerAttempt, finalText: string | null, sessionClosed: boolean): string | null {
  if (sessionClosed) return null;
  if (attempt.pending) {
    attempt.requests.push(attempt.pending);
    attempt.pending = undefined;
  }
  const check = checkVerdict(finalText);
  if (check.success || attempt.requests.length >= reviewerResubmissionsPerAttempt) return null;
  attempt.pending = {
    code: check.refusal.code,
    messageSha256: createHash('sha256')
      .update(finalText ?? '')
      .digest('hex'),
  };
  return resubmissionRequest(check.refusal);
}

/** Bounded so the complete opinion fits one protected record and one protocol frame. */
export const opinionMaxBytes = 20 * 1024;

/**
 * Host observation of the reviewer's native reads (what was actually read, failures and truncation not overcome). A path is fully read
 * when the union of its read windows, arrived in any order, covers it from line 1 to a window that ended with the file.
 * A window asked past the end of a file the reviewer read to its last line (the SDK's "Offset N is beyond end of file")
 * is not a failed source read, whatever the order of the two reads; every failed read that remains names its path and offset.
 */
/** A failed read the Host observed: the path (as read) and, when the reviewer asked for one, the 1-based line offset. */
export type FailedRead = { path: string; code: string; offset?: number };
// The native SDK read refusal for a window starting after the last line (pi-coding-agent core/tools/read.js).
const pastEndMessage = /^Offset \d+ is beyond end of file \(\d+ lines? total\)$/;
export function createReadObserver(options: { bash?: boolean } = {}) {
  // Per path, the disjoint line ranges [from, to) read so far, sorted; `to` is Infinity for a window that reached the end of the file.
  const reads = new Map<string, [number, number][]>();
  const full = (path: string) => reads.get(path)?.[0]?.[0] === 1 && reads.get(path)?.[0]?.[1] === Infinity;
  const cover = (path: string, from: number, to: number) => {
    if (to <= from) return;
    const merged: [number, number][] = [];
    for (const range of [...(reads.get(path) ?? []), [from, to] as [number, number]].sort((a, b) => a[0] - b[0])) {
      const last = merged.at(-1);
      if (last && range[0] <= last[1]) last[1] = Math.max(last[1], range[1]);
      else merged.push([...range]);
    }
    reads.set(path, merged);
  };
  const failures: FailedRead[] = [];
  const pastEnd: FailedRead[] = [];
  let count = 0;
  let bashCount = 0;
  const normalize = (path: unknown) => (typeof path === 'string' ? posix.normalize(path.startsWith('/') ? path : `/workspace/${path}`) : '');
  // No required input lives outside /workspace and /artifacts: the reviewer reads such context (an SDK, a library of the guest) for its own
  // judgement, and a failure there, whatever its code, is an answer rather than an unreadable source of the opinion.
  const outsideReadScope = (path: string) => path !== '' && !(path.startsWith('/workspace/') || path.startsWith('/artifacts/'));
  /**
   * Whether a failed read is an answer the reviewer can act on rather than a failed source: a directory, an absent path, or a path outside
   * /workspace and /artifacts, where no required input lives.
   */
  const answered = (path: string, error: unknown) =>
    (error instanceof Error && (error.message.startsWith('READ_IS_DIRECTORY') || error.message.startsWith('READ_NOT_FOUND'))) || outsideReadScope(path);
  /** The offset the failed read asked for, when it is a whole line number; the file is then read again from there. */
  const offsetOf = (input: { offset?: unknown }) =>
    typeof input.offset === 'number' && Number.isSafeInteger(input.offset) && input.offset > 0 ? { offset: input.offset } : {};
  /** The failed read of the opinion, bounded, with the code of the failure and the offset of the window it asked for. */
  const failureOf = (path: string, offset: { offset: number } | Record<string, never>, error: unknown): FailedRead => ({
    path: path.slice(0, 1024),
    code: error instanceof Error && /^[A-Z_]{1,64}$/.test(error.message) ? error.message : 'READ_FAILED',
    ...offset,
  });
  /** A read that failed: an answer is dropped here, a window past the end waits for the summary, and anything else is a failed read of the opinion. */
  const refused = (path: string, input: { offset?: unknown }, error: unknown, content: readonly { text?: string }[] | undefined) => {
    if (answered(path, error)) return;
    const message = error instanceof Error ? error.message : (content ?? []).map(block => block.text ?? '').join('');
    const offset = offsetOf(input);
    if (pastEndMessage.test(message)) {
      // Decided at the summary: it is a failed read only if the file was never read to its last line.
      if (pastEnd.length < 50) pastEnd.push({ path: path.slice(0, 1024), code: 'READ_BEYOND_END', ...offset });
      return;
    }
    if (failures.length < 50) failures.push(failureOf(path, offset, error));
  };
  return {
    /** A `bash` call of the reviewer: counted for the opinion, never a read (nothing it shows covers a required input). */
    observeBash() {
      bashCount++;
    },
    observe(args: unknown, outcome: { details?: unknown; isError?: boolean; content?: readonly { type: string; text?: string }[] } | { error: unknown }) {
      count++;
      const input = (args ?? {}) as { path?: unknown; offset?: unknown; limit?: unknown };
      const path = normalize(input.path);
      // An isError result is a failed read (never coverage), exactly like a thrown one.
      if ('error' in outcome || outcome.isError === true) {
        refused(path, input, 'error' in outcome ? outcome.error : undefined, 'content' in outcome ? outcome.content : undefined);
        return;
      }
      const offset = typeof input.offset === 'number' && input.offset > 0 ? input.offset : 1;
      const truncation = (outcome.details as { truncation?: { truncated?: boolean; outputLines?: number } } | undefined)?.truncation;
      if (truncation?.truncated === true) cover(path, offset, offset + (truncation.outputLines ?? 0));
      else if (input.limit === undefined) cover(path, offset, Infinity);
      else {
        // A limited read reached the end when the file ENDED inside the window — the SDK then returns it without
        // truncation and without its "[N more lines in file. Use offset=X to continue.]" notice; with the notice, the window covers up to X.
        const text = ('content' in outcome ? (outcome.content ?? []) : []).map(block => block.text ?? '').join('');
        const more = /\n\[\d+ more lines in file\. Use offset=(\d+) to continue\.\]$/.exec(text);
        cover(path, offset, more ? Number(more[1]) : Infinity);
      }
    },
    summary(required: readonly string[]) {
      const unread = pastEnd.filter(item => !full(item.path));
      return {
        reads: count,
        failedReads: [...failures, ...unread].slice(0, 50),
        requiredNotFullyRead: required.filter(path => !full(path)),
        ...(options.bash === true ? { bashCalls: bashCount } : {}),
      };
    },
  };
}

/** Standards and Spec always have the sandbox's read-only `bash`, besides `read`. */
export const reviewerBashOffered = (invocation: { context: ToolContext }) => invocation.context.role !== 'builder';

/** The reviewer's read, observed by the Host on each call (reads, failures, truncation) for the opinion checks; its result is unchanged. */
export function observedRead(read: ToolDefinition, observer: ReturnType<typeof createReadObserver>): ToolDefinition {
  return {
    ...read,
    async execute(...args: Parameters<ToolDefinition['execute']>) {
      try {
        const result = await read.execute(...args);
        observer.observe(args[1], {
          details: result.details,
          content: result.content as { type: string; text?: string }[],
          ...(result.isError === undefined ? {} : { isError: result.isError }),
        });
        return result;
      } catch (error) {
        observer.observe(args[1], { error });
        throw error;
      }
    },
  };
}

/**
 * The conclusion the Host checks leave: an opinion that judged the proposal complete becomes incomplete, and the reasons are what the opinion
 * records as its downgrade.
 */
function applyDowngrade(input: { reasons: readonly string[]; conclusion: ReviewOpinion['conclusion'] }) {
  if (!input.reasons.length || input.conclusion === 'incomplete') return { conclusion: input.conclusion, downgraded: [] as string[] };
  return { conclusion: 'incomplete' as const, downgraded: [...input.reasons] };
}

/** Why an opinion that judged the proposal complete is incomplete anyway: the real limitations it declared and the Host's own checks. */
function downgradeReasons(input: { declared: boolean; host: ReturnType<ReturnType<typeof createReadObserver>['summary']>; missing: boolean }) {
  return [
    ...(input.declared ? ['REVIEWER_DECLARED_LIMITATION'] : []),
    ...(input.host.failedReads.length ? ['SOURCE_UNREADABLE'] : []),
    ...(input.host.requiredNotFullyRead.length ? ['REQUIRED_INPUT_NOT_FULLY_READ'] : []),
    ...(input.missing ? ['CONTEXT_INSUFFICIENT'] : []),
  ];
}

/**
 * The opinion's Reviewer notes over its own limit, which it passes once its OTHER limitations join the verdict's notes: the record would
 * refuse such an opinion, so the verdict is refused here, naming the field and the size for the next attempt.
 */
function reviewerNotesOverLimit(notes: readonly ReviewerNote[]): VerdictFieldOverLimit | null {
  return notes.length > limits.notes.max ? { path: 'notes', limit: limits.notes.max, size: notes.length, unit: 'items' } : null;
}

/** The real limitations the verdict declares: the ones that still make the opinion incomplete. */
const realLimitations = (limitations: readonly ReviewLimitation[]) => limitations.filter(item => item.code !== 'OTHER');

/**
 * The Reviewer notes of the opinion: the ones the verdict declared, then the limitations it could only flag as OTHER (which say nothing it
 * could not judge).
 */
function reviewerNotes(limitations: readonly ReviewLimitation[], notes: readonly ReviewerNote[]) {
  return [...notes, ...limitations.flatMap(item => (item.code === 'OTHER' ? [{ detail: item.detail }] : []))];
}

/**
 * Builds the complete opinion from the reviewer's FINAL assistant message (never a streamed partial). The Host checks can only downgrade:
 * an unreadable source, a required input not fully read, missing context or a declared real limitation prevents a clean conclusion; a
 * missing/invalid verdict is a failure, never zero findings.
 */
/** The failed opinion of a session that closed before its verdict, by why it closed. */
const closedOpinions = {
  provider: ['failure', 'WORKER_PROVIDER_UNAVAILABLE'],
  credential: ['failure', 'WORKER_CREDENTIAL_REFUSED'],
  model: ['failure', 'WORKER_MODEL_NOT_FOUND'],
  quota: ['failure', 'WORKER_HARNESS_QUOTA_LIMIT'],
  credits: ['failure', 'WORKER_HARNESS_CREDITS_EXHAUSTED'],
  rate: ['failure', 'WORKER_HARNESS_RATE_LIMIT'],
  refused: ['failure', 'WORKER_PROVIDER_REFUSED'],
  requests: ['cancelled', 'REVIEWER_BUDGET_EXHAUSTED'],
  tools: ['cancelled', 'REVIEWER_BUDGET_EXHAUSTED'],
} as const;

const closedOpinion = (closedBy: keyof typeof closedOpinions | undefined) =>
  closedBy ? closedOpinions[closedBy] : (['cancelled', 'REVIEWER_INTERRUPTED'] as const);
/** The reset the Harness gave with the quota that closed the session. */
const quotaReset = ({ closedBy, quotaResetsAt }: { closedBy?: string | undefined; quotaResetsAt?: string | undefined }) =>
  closedBy === 'quota' && quotaResetsAt ? { quotaResetsAt } : {};
/** The wait the provider asked for with the quota or rate limit that closed the session. */
const retryAfter = ({ closedBy, retryAfterSeconds }: { closedBy?: string | undefined; retryAfterSeconds?: number | undefined }) =>
  (closedBy === 'quota' || closedBy === 'rate') && retryAfterSeconds !== undefined ? { retryAfterSeconds } : {};
/** The SDK error class that ended a session closed by its provider's rate limit. */
const sdkErrorOf = ({ closedBy, sdkError }: { closedBy?: string | undefined; sdkError?: SdkError | undefined }) =>
  closedBy === 'rate' && sdkError ? { sdkError } : {};
/** The provider's status and message of the refusal that closed the session (its 429 too, for the wait's history). */
const refusal = ({ providerRefusal }: { providerRefusal?: InterruptionCause | undefined }) =>
  providerRefusal?.kind === 'provider-refusal' ? { providerRefusal: { status: providerRefusal.status, message: providerRefusal.message } } : {};
/** The usage endpoint's answer that classified the quota or rate limit that closed the session. */
const usageQueryOf = ({ closedBy, usageQuery }: { closedBy?: string | undefined; usageQuery?: UsageQueryResult | undefined }) =>
  (closedBy === 'quota' || closedBy === 'rate') && usageQuery ? { usageQuery } : {};

/** The resubmission requests as the record keeps them (absent: the attempt's final messages were all Opinions). */
const recordedResubmissions = (resubmissions: readonly ReviewResubmission[] | undefined) =>
  resubmissions?.length ? { resubmissions: [...resubmissions] } : {};
export function composeOpinion(input: {
  role: ReviewerRole;
  invocationId: string;
  review: ReviewInput;
  status: 'completed' | 'interrupted';
  finalText: string | null;
  sessionFile: string | null;
  sessionMode?: SessionMode;
  model: { providerId: string; modelId: string };
  profile: { id: string; modelBudget: string | null };
  host: ReturnType<ReturnType<typeof createReadObserver>['summary']>;
  /** Why an interrupted session closed (Host fact): its own request/tool budget count, a model request that failed without a Host abort, a
   * credential the Harness refused, the quota of that credential (with the reset the Harness gave) or a rate limit of its provider. */
  closedBy?: 'requests' | 'tools' | 'provider' | 'credential' | 'model' | 'quota' | 'credits' | 'rate' | 'refused';
  quotaResetsAt?: string | undefined;
  /** The seconds the provider's 429 asked to wait (`Retry-After`), when it asked. */
  retryAfterSeconds?: number | undefined;
  /** What the usage endpoint answered at the 429 that closed the session with a quota or rate limit. */
  usageQuery?: UsageQueryResult | undefined;
  /** The SDK error class (`rate_limit` or `overloaded`) that closed it by the provider's rate limit. */
  sdkError?: SdkError | undefined;
  /** The refusal of the model's provider that closed it, with its own message. */
  providerRefusal?: InterruptionCause | undefined;
  /** The resubmission requests this attempt made, oldest first (empty or absent: all its final messages were Opinions). */
  resubmissions?: readonly ReviewResubmission[] | undefined;
}): Omit<ReviewOpinion, 'reference' | 'recordedAt'> {
  const base = {
    version: 1 as const,
    role: input.role,
    round: input.review.round,
    attempt: input.review.attempt,
    invocationId: input.invocationId,
    session: { file: input.sessionFile, ...(input.sessionMode ?? {}) },
    model: input.model,
    profile: input.profile,
    input: { handoffIndexSha256: input.review.handoffIndexSha256, required: [...input.review.required], missing: [...input.review.missing] },
    finalMessageSha256: input.finalText === null ? null : createHash('sha256').update(input.finalText).digest('hex'),
    ...recordedResubmissions(input.resubmissions),
  };
  const hostChecks = { ...input.host, downgraded: [] as string[] };
  const failed = (conclusion: 'failure' | 'cancelled', code: string) => ({
    ...base,
    conclusion,
    code,
    coverage: null,
    findings: [],
    limitations: [],
    hostChecks,
  });
  if (input.status !== 'completed') {
    const [conclusion, code] = closedOpinion(input.closedBy);
    return {
      ...failed(conclusion, code),
      ...quotaReset(input),
      ...retryAfter(input),
      ...sdkErrorOf(input),
      ...usageQueryOf(input),
      ...refusal(input),
    };
  }
  const check = checkVerdict(input.finalText);
  if (!check.success) return { ...failed('failure', 'REVIEW_VERDICT_INVALID'), ...overLimit(check.issues) };
  if (check.verdict.role !== input.role) return failed('failure', 'REVIEW_VERDICT_ROLE_MISMATCH');
  // Spec judges the preserved request; Standards judges preserved instructions and must keep heuristics distinct from documented rules.
  if (check.verdict.findings.some(item => (input.role === 'spec' ? item.basis !== 'requirement' : item.basis === 'requirement')))
    return failed('failure', 'REVIEW_VERDICT_BASIS_INVALID');
  let conclusion: ReviewOpinion['conclusion'] = check.verdict.conclusion;
  if (conclusion === 'clean' && check.verdict.findings.length) conclusion = 'findings';
  const limitations = realLimitations(check.verdict.limitations);
  const notes = reviewerNotes(check.verdict.limitations, check.verdict.notes ?? []);
  const overLimitNotes = reviewerNotesOverLimit(notes);
  if (overLimitNotes) return { ...failed('failure', 'REVIEW_VERDICT_INVALID'), overLimit: [overLimitNotes] };
  const reasons = downgradeReasons({ declared: limitations.length > 0, host: hostChecks, missing: input.review.missing.length > 0 });
  const applied = applyDowngrade({ reasons, conclusion });
  hostChecks.downgraded = applied.downgraded;
  conclusion = applied.conclusion;
  const opinion = {
    ...base,
    conclusion,
    code: null,
    coverage: check.verdict.coverage,
    findings: check.verdict.findings.map(item => ({
      ...item,
      location: item.location.line === undefined ? { path: item.location.path } : { path: item.location.path, line: item.location.line },
    })),
    limitations,
    ...(notes.length ? { notes } : {}),
    hostChecks,
  };
  if (Buffer.byteLength(JSON.stringify(opinion)) > opinionMaxBytes) return failed('failure', 'REVIEW_VERDICT_TOO_LARGE');
  return opinion;
}

/**
 * Preserves the composed opinion durably, BEFORE any notification, and returns the opinion as the protected record holds it: only the
 * REDACTED record leaves the worker, never the raw composed text.
 */
export async function recordOpinion(
  records: Pick<Awaited<ReturnType<typeof createRecords>>, 'record' | 'read'>,
  invocation: ToolContext,
  composed: ReturnType<typeof composeOpinion>,
): Promise<ReviewOpinion> {
  const { phaseId: _phase, ...context } = invocation;
  const recordedAt = new Date().toISOString();
  const reference = await records.record({ ...context, callId: 'review-opinion' }, { kind: 'review-opinion', ...composed, recordedAt });
  const page = await records.read({ reference, offset: 0, limit: 65536 });
  if (page.state !== 'complete' || page.nextOffset !== page.bytes) throw new Error('PROTECTED_CAPTURE_UNAVAILABLE');
  const { kind: _kind, ...stored } = (JSON.parse(page.data.toString('utf8')) as { event: Record<string, unknown> }).event;
  return opinionSchema.parse({ ...stored, reference }) as ReviewOpinion;
}

const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
/** The usage endpoint's answer carried by an opinion (same bounds as the host IPC). */
const usageQueryResultSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('exhausted'), resetsAt: z.iso.datetime().nullable() }),
  z.strictObject({ kind: z.literal('not-exhausted') }),
  z.strictObject({ kind: z.literal('failed'), reason: z.string().min(1).max(128) }),
]);
/** Facade validation of a forwarded opinion (the Host never trusts the hop); same bounds as composition. */
export const opinionSchema = z.strictObject({
  version: z.literal(1),
  role: z.enum(['standards', 'spec']),
  round: z.number().int().min(1).max(99),
  attempt: z.number().int().min(1).max(9),
  invocationId: z.string().max(128),
  reference: z.strictObject({ workId: z.string().max(128), id: z.uuid() }),
  session: z.strictObject({
    file: z.string().max(4096).nullable(),
    mode: z.enum(['new', 'continued', 'replaced']).optional(),
    from: z.string().max(4096).nullable().optional(),
    code: z
      .string()
      .regex(/^[A-Z_]{1,64}$/)
      .nullable()
      .optional(),
  }),
  model: z.strictObject({ providerId: z.string().max(128), modelId: z.string().max(128) }),
  profile: z.strictObject({ id: z.string().max(128), modelBudget: z.string().max(64).nullable() }),
  input: z.strictObject({
    handoffIndexSha256: z.string().regex(/^[0-9a-f]{64}$/),
    required: z.array(z.string().max(1024)).max(32),
    missing: z.array(z.string().max(64)).max(3),
  }),
  conclusion: z.enum(['clean', 'findings', 'incomplete', 'failure', 'cancelled']),
  code: z
    .string()
    .regex(/^[A-Z_]{1,64}$/)
    .nullable(),
  coverage: verdictSchema.shape.coverage.nullable(),
  findings: z.array(finding).max(40),
  limitations: verdictSchema.shape.limitations,
  // Absent on an opinion recorded before notes existed: it counts as no observation, and the record is read as it is.
  notes: verdictSchema.shape.notes,
  hostChecks: z.strictObject({
    reads: count,
    failedReads: z
      .array(
        z.strictObject({ path: z.string().max(1024), code: z.string().max(64), offset: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional() }),
      )
      .max(50),
    requiredNotFullyRead: z.array(z.string().max(1024)).max(32),
    downgraded: z.array(z.string().max(64)).max(8),
    bashCalls: count.optional(),
  }),
  finalMessageSha256: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .nullable(),
  overLimit: z
    .array(
      z.strictObject({
        path: z.string().regex(/^[A-Za-z0-9_.[\]]{1,128}$/),
        limit: count,
        size: count,
        unit: z.enum(['characters', 'items']),
      }),
    )
    .max(overLimitMax)
    .optional(),
  resubmissions: z
    .array(z.strictObject({ code: z.enum(verdictRefusalCodes), messageSha256: z.string().regex(/^[0-9a-f]{64}$/) }))
    .max(reviewerResubmissionsPerAttempt)
    .optional(),
  quotaResetsAt: z.iso.datetime().optional(),
  retryAfterSeconds: count.optional(),
  usageQuery: usageQueryResultSchema.optional(),
  sdkError: z.enum(sdkErrors).optional(),
  providerRefusal: z.strictObject({ status: z.number().int().min(400).max(499), message: z.string().max(effectDescriptionLimit) }).optional(),
  recordedAt: z.iso.datetime(),
});
