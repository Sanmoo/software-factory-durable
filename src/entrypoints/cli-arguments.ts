// The `factory` command line as pure decisions: which arguments form a command, the request each command sends, when `--yes`
// confirms a plan, and the exit code of each answer. No I/O: cli.ts connects, prints and exits.
import { isAbsolute, resolve } from 'node:path';
import type { Envelope } from '../protocol/index.js';
// The blocked reference shown by `factory show`; its shape is shared, Control checks it is exactly the blocked one.
import { blockedReferencePattern as blockedReference, blockedStartCodePattern, startRetryRemedies } from '../contracts/index.js';

// Cycle commands; `new` names the Ticket as owner/repo#number.
const cycleCommands = ['cancel', 'resume', 'reopen', 'new'];
// Explicit cleanup and `forget`: a plan of losses, then its confirmation (`--yes` sends both, with the same verifications).
const cleanupCommands = ['cleanup', 'cleanup-confirm', 'forget', 'forget-confirm'];
// Requests that carry the operator's `--reason`, and every other request that changes state (each one identified before it is sent).
const reasonCommands = ['update-scope', 'authorize-readiness', 'repair', 'reevaluate-publication'];
const mutableCommands = ['pause', 'unpause', 'answer', 'grant', ...reasonCommands];
const cleanupSelection = /^(logs|sessions|environment|remote-branch)(,(logs|sessions|environment|remote-branch)){0,3}$/;
const ticketReference = /^([A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100})#([1-9][0-9]{0,9})$/;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Whether the command changes state: it is identified before it is sent and answers indeterminate when the controller is down. */
export const isMutable = (command: string) => mutableCommands.includes(command) || cycleCommands.includes(command) || cleanupCommands.includes(command);

/** Filters/pages of `history`/`logs`/`list`/`show`/`usage`, and a `logs --read` page (read-only queries). */
export type Inspection = { execution?: string; role?: string; cursor?: number; after?: string; limit?: number; read?: string; offset?: number };
const identifier = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/;
const count = (value: string | undefined, max: number) => (value?.match(/^(0|[1-9][0-9]{0,15})$/) && Number(value) <= max ? Number(value) : undefined);
/** Parses inspection options from `args` (after the Work); returns the options and the remaining arguments, or null when invalid. */
export function inspectionOptions(command: string, args: string[], hasWork: boolean): { options: Inspection; rest: string[] } | null {
  const options: Inspection = {};
  const rest: string[] = [];
  for (let index = 0; index < args.length; index++) {
    const flag = args[index]!,
      value = args[index + 1];
    const reading = options.read !== undefined;
    const filters = command === 'history' || (command === 'logs' && !reading);
    // `--cursor` pages history, list, show (its Executions) and installation usage; logs page by capture id (`--after`).
    const cursors = command === 'history' || command === 'list' || command === 'show' || (command === 'usage' && !hasWork);
    if (flag === '--execution' && filters && options.execution === undefined && value?.match(identifier)) {
      options.execution = value;
      index++;
    } else if (flag === '--role' && filters && options.role === undefined && ['builder', 'standards', 'spec'].includes(value ?? '')) {
      options.role = value!;
      index++;
    } else if (flag === '--cursor' && cursors && options.cursor === undefined && count(value, Number.MAX_SAFE_INTEGER) !== undefined) {
      options.cursor = count(value, Number.MAX_SAFE_INTEGER)!;
      index++;
    } else if (flag === '--after' && command === 'logs' && !reading && options.after === undefined && value?.match(uuid)) {
      options.after = value;
      index++;
    } else if (flag === '--limit' && (filters || cursors) && options.limit === undefined && count(value, 200) !== undefined && Number(value) >= 1) {
      options.limit = Number(value);
      index++;
    } else if (
      flag === '--read' &&
      command === 'logs' &&
      !reading &&
      options.execution === undefined &&
      options.role === undefined &&
      options.after === undefined &&
      options.limit === undefined &&
      value?.match(uuid)
    ) {
      options.read = value;
      index++;
    } else if (flag === '--offset' && command === 'logs' && reading && options.offset === undefined && count(value, Number.MAX_SAFE_INTEGER) !== undefined) {
      options.offset = count(value, Number.MAX_SAFE_INTEGER)!;
      index++;
    } else rest.push(flag);
  }
  return options.offset !== undefined && options.read === undefined ? null : { options, rest };
}
function inspectionQuery(command: string, work: string | undefined, options: Inspection): Envelope['payload'] {
  const page = { ...(options.cursor !== undefined ? { cursor: options.cursor } : {}), ...(options.limit !== undefined ? { limit: options.limit } : {}) };
  const filters = { ...(options.execution ? { execution: options.execution } : {}), ...(options.role ? { role: options.role } : {}) };
  if (command === 'list') return { kind: 'list', ...page };
  if (command === 'show') return { kind: 'show', work_id: work!, ...page };
  if (command === 'usage') return work ? { kind: 'usage', work_id: work } : { kind: 'usage', ...page };
  if (command === 'logs' && options.read)
    return { kind: 'log', work_id: work!, capture: options.read, ...(options.offset !== undefined ? { offset: options.offset } : {}) };
  if (command === 'logs')
    return {
      kind: 'logs',
      work_id: work!,
      ...filters,
      ...(options.after ? { after: options.after } : {}),
      ...(options.limit !== undefined ? { limit: options.limit } : {}),
    };
  return { kind: command, work_id: work!, ...filters, ...page };
}

/** A valid command line of the operational commands, `setup`, `doctor`, `cleanup-images`, `run` and `web`. */
export type ParsedCommand = {
  command: string;
  /** The Work, Question, request or capture the command names (`args[1]`), when it names one. */
  requested: string | undefined;
  requestId: string | undefined;
  json: boolean;
  /** The answer text or the `--reason`. */
  text: string | undefined;
  grant: { counter: 'corrections' | 'recoveries' | 'continuations'; amount: number } | undefined;
  cycle: { repository: string; number: number; keep: boolean } | undefined;
  cleanup: { select?: string[]; yes?: boolean; plan?: string } | undefined;
  inspection: Inspection;
  override: string | undefined;
  newReviewRound: boolean;
  retry: { code: string; remedy?: string } | undefined;
  /** The `--root` argument as given (the caller resolves it). */
  root: string | undefined;
  service: boolean;
  serviceDirectory: string | undefined;
  authenticated: boolean;
  imageName: string | undefined;
  imagesConfirmed: boolean;
};

/**
 * Parses `factory <command> ...` (not `upgrade`, `login` nor the triage commands, which have their own tables). `released` says the CLI
 * runs from a release (only a release registers a service). Returns null for INVALID_ARGUMENTS.
 */
export function parseCommand(input: string[], released: boolean): ParsedCommand | null {
  let args = input;
  const command = args[0];
  let service = false;
  let serviceDirectory: string | undefined;
  let json = false;
  let authenticated = false;
  let root: string | undefined;
  let valid = [
    'setup',
    'doctor',
    'cleanup-images',
    'run',
    'web',
    'status',
    'list',
    'show',
    'history',
    'logs',
    'usage',
    'question',
    'pause',
    'unpause',
    'answer',
    'grant',
    'update-scope',
    'authorize-readiness',
    'repair',
    'reevaluate-publication',
    'request',
    ...cycleCommands,
    ...cleanupCommands,
  ].includes(command ?? '');
  // `history <work>`, `logs <work>` (filters/page or `--read <capture> [--offset <n>]`) and `usage [<work>]`.
  let inspection: Inspection = {};
  if (command === 'history' || command === 'logs' || command === 'usage' || command === 'list' || command === 'show') {
    const hasWork = (command !== 'usage' && command !== 'list') || (command === 'usage' && args[1] !== undefined && !args[1].startsWith('--'));
    const parsed = inspectionOptions(command, args.slice(hasWork ? 2 : 1), hasWork);
    if (!parsed || (hasWork && !args[1]?.match(uuid))) valid = false;
    else {
      inspection = parsed.options;
      args = [...args.slice(0, hasWork ? 2 : 1), ...parsed.rest];
    }
  }
  let requestId: string | undefined;
  const withReason = reasonCommands.includes(command ?? '');
  const requested =
    command === 'request' ||
    command === 'show' ||
    command === 'question' ||
    command === 'answer' ||
    command === 'grant' ||
    withReason ||
    cycleCommands.includes(command ?? '') ||
    cleanupCommands.includes(command ?? '') ||
    command === 'history' ||
    command === 'logs' ||
    (command === 'usage' && args[1] !== undefined && !args[1].startsWith('--'))
      ? args[1]
      : undefined;
  if (command === 'request' && !requested?.match(/^[a-zA-Z0-9_-]{1,128}$/)) valid = false;
  if (
    (command === 'show' ||
      command === 'question' ||
      command === 'answer' ||
      command === 'grant' ||
      withReason ||
      command === 'cancel' ||
      command === 'resume' ||
      command === 'reopen' ||
      cleanupCommands.includes(command ?? '')) &&
    !requested?.match(uuid)
  )
    valid = false;
  let cleanup: { select?: string[]; yes?: boolean; plan?: string } | undefined;
  if (command === 'cleanup') {
    if (args[2] === '--select' && cleanupSelection.test(args[3] ?? '')) cleanup = { select: [...new Set(args[3]!.split(','))], yes: false };
    else valid = false;
  }
  if (command === 'cleanup-confirm' || command === 'forget-confirm') {
    if (args[2]?.match(uuid)) cleanup = { plan: args[2] };
    else valid = false;
  }
  if (command === 'forget') cleanup = { yes: false };
  const reference = command === 'new' ? ticketReference.exec(requested ?? '') : null;
  if (command === 'new' && (!reference || Number(reference[2]) > 2 ** 31)) valid = false;
  let keep = false;
  let override: string | undefined;
  // `resume <work> --new-review-round --request-id <id>`, the operator's decision after REVIEWER_RETRY_LIMIT (the other one is `cancel`).
  let newReviewRound = false;
  // `resume <work> --retry-blocked-start <code> [--remedy <name>]` (generic retry of a refused boot/preparation).
  let retry: string | undefined;
  let remedy: string | undefined;
  // `grant <work> --corrections <n>`, `--recoveries <n>` or `--continuations <n>`: exactly one counter, a plain positive integer
  // up to 100 (spec §11.3).
  let grant: { counter: 'corrections' | 'recoveries' | 'continuations'; amount: number } | undefined;
  if (command === 'grant') {
    const flag = args[2],
      amount = args[3];
    const counters = { '--corrections': 'corrections', '--recoveries': 'recoveries', '--continuations': 'continuations' } as const;
    if ((flag === '--corrections' || flag === '--recoveries' || flag === '--continuations') && amount?.match(/^[1-9][0-9]{0,2}$/) && Number(amount) <= 100) {
      grant = { counter: counters[flag], amount: Number(amount) };
    } else valid = false;
  }
  // `answer <question> <text>`: exactly one text argument (quote it), trimmed by the operator, at most 2000 characters.
  // `update-scope <work> --reason <text>`: the concrete change, one quoted argument (the controller decides whether it is concrete).
  // `repair <work> --reason <text>` has the same shape (the controller decides concreteness and the phase answer).
  const text = command === 'answer' ? args[2] : withReason && args[2] === '--reason' ? args[3] : undefined;
  if ((command === 'answer' || withReason) && (!text || text !== text.trim() || text.length > 2000 || text.startsWith('--'))) valid = false;
  // `cleanup-images [<image name>] [--yes]`, the explicit cleanup of the installation's MicroVM images (run by the CLI itself).
  const imageName = command === 'cleanup-images' && args[1] !== undefined && !args[1].startsWith('--') ? args[1] : undefined;
  if (imageName !== undefined && !/^factory-[a-z0-9-]{1,20}-[a-f0-9]{32}$/.test(imageName)) valid = false;
  let imagesConfirmed = false;
  for (
    let index =
      imageName !== undefined
        ? 2
        : command === 'answer' || command === 'cleanup-confirm' || command === 'forget-confirm'
          ? 3
          : command === 'grant' || withReason || command === 'cleanup'
            ? 4
            : command === 'request' ||
                command === 'show' ||
                command === 'question' ||
                command === 'forget' ||
                cycleCommands.includes(command ?? '') ||
                command === 'history' ||
                command === 'logs' ||
                (command === 'usage' && requested !== undefined)
              ? 2
              : 1;
    index < args.length;
    index++
  ) {
    if (args[index] === '--authenticated' && command === 'doctor' && !authenticated) authenticated = true;
    else if (args[index] === '--keep-predecessor-pr' && command === 'new' && !keep) keep = true;
    else if (args[index] === '--override-blocked-recovery' && command === 'resume' && override === undefined && blockedReference.test(args[index + 1] ?? ''))
      override = args[++index];
    else if (args[index] === '--new-review-round' && command === 'resume' && !newReviewRound) newReviewRound = true;
    else if (args[index] === '--retry-blocked-start' && command === 'resume' && retry === undefined && blockedStartCodePattern.test(args[index + 1] ?? ''))
      retry = args[++index];
    else if (
      args[index] === '--remedy' &&
      command === 'resume' &&
      remedy === undefined &&
      (startRetryRemedies as readonly string[]).includes(args[index + 1] ?? '')
    )
      remedy = args[++index];
    else if (args[index] === '--yes' && (command === 'cleanup' || command === 'forget') && cleanup && !cleanup.yes) cleanup.yes = true;
    else if (args[index] === '--yes' && command === 'cleanup-images' && !imagesConfirmed) imagesConfirmed = true;
    else if (args[index] === '--service' && command === 'setup' && !service && released) service = true;
    else if (
      args[index] === '--service-directory' &&
      command === 'setup' &&
      serviceDirectory === undefined &&
      args[index + 1] !== undefined &&
      isAbsolute(args[index + 1]!) &&
      resolve(args[index + 1]!) === args[index + 1]
    ) {
      serviceDirectory = args[++index]!;
    } else if (args[index] === '--json' && !json) json = true;
    else if (args[index] === '--root' && root === undefined && args[index + 1] && !args[index + 1]?.startsWith('-')) root = args[++index]!;
    else if (
      args[index] === '--request-id' &&
      !requestId &&
      (command === 'pause' ||
        command === 'unpause' ||
        command === 'answer' ||
        command === 'grant' ||
        withReason ||
        cycleCommands.includes(command ?? '') ||
        cleanupCommands.includes(command ?? '')) &&
      args[index + 1]?.match(/^[a-zA-Z0-9_-]{1,128}$/)
    )
      requestId = args[++index];
    else {
      valid = false;
      break;
    }
  }
  if (serviceDirectory !== undefined && !service) valid = false;
  // `factory web` takes no flag but `--root`: listen and auth come only from config.yaml.
  if (command === 'web' && json) valid = false;
  // An override is an explicit decision with its own identity (deduplicated across crashes): `--request-id` is required.
  if (override !== undefined && requestId === undefined) valid = false;
  // The same for a new review round; it is never combined with an override (two different decisions).
  if (newReviewRound && (requestId === undefined || override !== undefined)) valid = false;
  // Same for a retry of a refused boot/preparation; a remedy only with it; never both decisions in one request.
  if (retry !== undefined && (requestId === undefined || override !== undefined)) valid = false;
  if (remedy !== undefined && retry === undefined) valid = false;
  // One explicit decision per request (override, new review round or retry of a refused start).
  if (retry !== undefined && newReviewRound) valid = false;
  // `--yes` derives the confirmation identity `<id>-confirm`, which must still be a valid request identity.
  if (cleanup?.yes && requestId !== undefined && requestId.length > 120) valid = false;
  if (!valid) return null;
  return {
    command: command!,
    requested,
    requestId,
    json,
    text,
    grant,
    cycle: reference ? { repository: reference[1]!, number: Number(reference[2]), keep } : undefined,
    cleanup,
    inspection,
    override,
    newReviewRound,
    retry: retry ? { code: retry, ...(remedy ? { remedy } : {}) } : undefined,
    root,
    service,
    serviceDirectory,
    authenticated,
    imageName,
    imagesConfirmed,
  };
}

type Fields = Envelope['payload'];
const workRequest =
  (operation: string) =>
  (parsed: ParsedCommand): Fields => ({ operation, work_id: parsed.requested! });
const reasonRequest = (parsed: ParsedCommand): Fields => ({ operation: parsed.command, work_id: parsed.requested!, reason: parsed.text! });
const confirmRequest = (parsed: ParsedCommand): Fields => ({ operation: parsed.command, work_id: parsed.requested!, plan_id: parsed.cleanup!.plan! });
/** `resume` carries at most one decision: an override, a new review round or a retry of a refused start. */
function resumeRequest({ requested, override, newReviewRound, retry }: ParsedCommand): Fields {
  if (override) return { operation: 'resume', work_id: requested!, override_blocked_recovery: override };
  if (newReviewRound) return { operation: 'resume', work_id: requested!, new_review_round: true };
  if (retry) return { operation: 'resume', work_id: requested!, retry_blocked_start: retry.code, ...(retry.remedy ? { remedy: retry.remedy } : {}) };
  return { operation: 'resume', work_id: requested! };
}
/** The fields of each request that names something; `pause` and `unpause` carry only the operation. */
const requests: Record<string, (parsed: ParsedCommand) => Fields> = {
  answer: ({ requested, text }) => ({ operation: 'answer', question_id: requested!, text: text! }),
  grant: ({ requested, grant }) => ({ operation: 'grant', work_id: requested!, counter: grant!.counter, amount: grant!.amount }),
  ...Object.fromEntries(reasonCommands.map(command => [command, reasonRequest])),
  cancel: workRequest('cancel'),
  resume: resumeRequest,
  reopen: workRequest('reopen'),
  new: ({ cycle }) => ({ operation: 'new', ticket: { repository: cycle!.repository, number: cycle!.number }, keepPredecessorPullRequest: cycle!.keep }),
  cleanup: ({ requested, cleanup }) => ({ operation: 'cleanup-plan', work_id: requested!, select: cleanup!.select! }),
  'cleanup-confirm': confirmRequest,
  forget: workRequest('forget-plan'),
  'forget-confirm': confirmRequest,
};
function queryPayload({ command, requested, inspection }: ParsedCommand): Fields {
  if (['history', 'logs', 'usage', 'list', 'show'].includes(command)) return inspectionQuery(command, requested, inspection);
  if (command === 'doctor') return { kind: 'access' };
  return command === 'question' ? { kind: 'question', question_id: requested! } : { kind: 'request', request_id: requested! };
}

/** The payload a parsed command sends: an identified request (`id`) when it changes state, otherwise its query. */
export function commandPayload(parsed: ParsedCommand, id: string): Fields {
  if (!isMutable(parsed.command)) return queryPayload(parsed);
  // The key order the controller has always received: request_id, the operation's fields, origin.
  return { request_id: id, ...(requests[parsed.command]?.(parsed) ?? { operation: parsed.command }), origin: 'local-cli' };
}

type Answer = { kind: string; payload: Fields };
type Plan = { planId?: unknown; items?: unknown[]; state?: unknown };

/**
 * The plan `--yes` confirms with a second request of its own identity (`<id>-confirm`): only an accepted plan that would remove something
 * (a cleanup with items, a forget still planned). Null when nothing is confirmed.
 */
export function shouldConfirm(parsed: ParsedCommand, response: Answer): string | null {
  // Only `cleanup` and `forget` parse a `--yes`.
  if (!parsed.cleanup?.yes || response.kind !== 'receipt' || response.payload.outcome !== 'accepted') return null;
  const plan = (response.payload.plan ?? {}) as Plan;
  const removes = parsed.command === 'forget' ? plan.state === 'planned' : Boolean(plan.items?.length);
  return removes && typeof plan.planId === 'string' ? plan.planId : null;
}

/** The exit code of the confirmation `--yes` sent: 4 indeterminate, 2 error, refused or not applied, else 0. */
export function confirmationExitCode(confirmation: Answer): number {
  if (confirmation.kind === 'error') return confirmation.payload.outcome === 'indeterminate' ? 4 : 2;
  return confirmation.payload.outcome === 'not-applied' || confirmation.payload.kind === 'refused' ? 2 : 0;
}

const notOk = (result: unknown, field?: string): boolean => {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return true;
  if (!field) return (result as { status?: unknown }).status !== 'ok';
  return notOk((result as Record<string, unknown>)[field]);
};
const someNotOk = (results: unknown, ...fields: string[]) =>
  !Array.isArray(results) || results.some(result => (fields.length ? fields.some(field => notOk(result, field)) : notOk(result)));

/** `doctor --authenticated`: any tracker, repository, dependency or Jira diagnosis that is not ok is not a success (3). */
function accessExit(payload: Fields): number | null {
  if (Array.isArray(payload.results) && someNotOk(payload.results, 'tracker', 'repository')) return 3;
  if (someNotOk(payload.dependencyResults)) return 3;
  // A Jira source whose account diagnosis is not ok (permission missing/unverified, token unreadable) is not a success.
  return payload.jiraResults !== undefined && someNotOk(payload.jiraResults) ? 3 : null;
}

/** Records: a listing that is not complete or a capture in unknown state is unavailable (3); an absent capture is not found (2). */
function recordsExit(payload: Fields): number | null {
  const listing = payload.listing;
  if (payload.kind === 'logs' && listing && typeof listing === 'object' && !Array.isArray(listing) && listing.state !== 'complete') return 3;
  if (payload.kind !== 'log') return null;
  if (payload.state === 'unknown') return 3;
  return ['absent', 'expired', 'removed'].includes(payload.state as string) ? 2 : null;
}

/**
 * The exit table: 0 view; 2 invalid/refused/not found/absent (incl. OFFSET_OUT_OF_RANGE) and a request not applied; 3 unavailable,
 * incomplete or unknown (an inspection whose evidence source is unavailable is not a success, never an empty listing); 4 indeterminate.
 */
export function exitCode(response: Answer): number {
  const payload = response.payload;
  if (response.kind === 'error') return payload.outcome === 'indeterminate' ? 4 : payload.outcome === 'unavailable' ? 3 : 2;
  const inspected = payload.kind === 'access' ? accessExit(payload) : recordsExit(payload);
  if (inspected !== null) return inspected;
  // A request not applied (already answered, unknown question, closed Work) is a durable refusal of the request: exit 2, nothing changed.
  return ['refused', 'work-not-found', 'question-not-found'].includes(payload.kind as string) || payload.outcome === 'not-applied' ? 2 : 0;
}
