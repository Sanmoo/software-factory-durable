// The `factory` command line as pure decisions: which arguments form a command, the request each command sends, when `--yes`
// confirms a plan, and the exit code of each answer. No I/O: cli.ts connects, prints and exits.
import { isAbsolute, resolve } from 'node:path';
import type { Envelope } from '../protocol/index.js';
// The blocked reference shown by `factory show`; its shape is shared, Control checks it is exactly the blocked one.
import { blockedReferencePattern as blockedReference, blockedStartCodePattern, controlStorageCompatibility, startRetryRemedies } from '../contracts/index.js';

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
// A systemd unit name, as `factory alert <unit>` takes the failed unit it reports: the one the alert unit's ExecStart names.
const unitName = /^[a-zA-Z0-9][a-zA-Z0-9:_.@-]{0,254}$/;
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

/** A valid command line of the operational commands, `setup`, `doctor`, `cleanup-images`, `definition validate`, `run` and `web`. */
export type ParsedCommand = {
  command: string;
  /** The Work, Question, request or capture the command names (`args[1]`), when it names one. */
  requested: string | undefined;
  requestId: string | undefined;
  json: boolean;
  /** The answer text or the `--reason`. */
  text: string | undefined;
  grant: { counter: 'corrections' | 'recoveries' | 'continuations' | 'cost'; amount: number } | undefined;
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
  /** The factory.yaml `definition validate` checks, as given (the caller resolves it). */
  definitionFile: string | undefined;
};

/** What the arguments before the flags give: the named Work, Question, request or capture, the command's own operands, and the arguments
 * left to read as flags. */
type Operands = Partial<Pick<ParsedCommand, 'requested' | 'text' | 'grant' | 'cleanup' | 'imageName' | 'definitionFile' | 'inspection'>> & {
  rest: string[];
  reference?: RegExpExecArray;
};
const requestIdentity = /^[a-zA-Z0-9_-]{1,128}$/;
const isUuid = (value: string | undefined) => uuid.test(value ?? '');
const named = (args: string[], start: number, operands: Omit<Operands, 'rest' | 'requested'> = {}): Operands => ({
  requested: args[1],
  rest: args.slice(start),
  ...operands,
});
const noOperand = (args: string[]): Operands => ({ rest: args.slice(1) });
const workOperand = (args: string[]): Operands | null => (isUuid(args[1]) ? named(args, 2) : null);
// `answer <question> <text>`: exactly one text argument (quote it), trimmed by the operator, at most 2000 characters.
// `update-scope <work> --reason <text>`: the concrete change, one quoted argument (the controller decides whether it is concrete).
// `repair <work> --reason <text>` has the same shape (the controller decides concreteness and the phase answer).
const validText = (text: string | undefined): text is string => !!text && text === text.trim() && text.length <= 2000 && !text.startsWith('--');
const textOperands = (args: string[], text: string | undefined, start: number) => (isUuid(args[1]) && validText(text) ? named(args, start, { text }) : null);
// `grant <work> --corrections <n>`, `--recoveries <n>`, `--continuations <n>` or `--cost <usd>`: exactly one of them, a plain positive
// integer up to 100 (`--cost` in whole dollars of the Work's cost ceiling).
const counters = { '--corrections': 'corrections', '--recoveries': 'recoveries', '--continuations': 'continuations', '--cost': 'cost' } as const;
function grantOperands(args: string[]): Operands | null {
  const flag = args[2],
    amount = args[3];
  if (!isUuid(args[1]) || !Object.hasOwn(counters, flag ?? '') || !/^[1-9][0-9]{0,2}$/.test(amount ?? '') || Number(amount) > 100) return null;
  return named(args, 4, { grant: { counter: counters[flag as keyof typeof counters], amount: Number(amount) } });
}
function cleanupOperands(args: string[]): Operands | null {
  if (!isUuid(args[1]) || args[2] !== '--select' || !cleanupSelection.test(args[3] ?? '')) return null;
  return named(args, 4, { cleanup: { select: [...new Set(args[3]!.split(','))], yes: false } });
}
const confirmOperands = (args: string[]) => (isUuid(args[1]) && isUuid(args[2]) ? named(args, 3, { cleanup: { plan: args[2]! } }) : null);
function newOperands(args: string[]): Operands | null {
  const reference = ticketReference.exec(args[1] ?? '');
  return reference && Number(reference[2]) <= 2 ** 31 ? named(args, 2, { reference }) : null;
}
// `cleanup-images [<image name>] [--yes]`, the explicit cleanup of the installation's MicroVM images (run by the CLI itself).
function imageOperands(args: string[]): Operands | null {
  const imageName = args[1] !== undefined && !args[1].startsWith('--') ? args[1] : undefined;
  if (imageName === undefined) return noOperand(args);
  return /^factory-[a-z0-9-]{1,20}-[a-f0-9]{32}$/.test(imageName) ? { imageName, rest: args.slice(2) } : null;
}
// `definition validate <file>`, the check of a Factory definition by the installation's validator (run by the CLI itself).
const definitionOperands = (args: string[]): Operands | null =>
  args[1] === 'validate' && args[2] && !args[2].startsWith('--') ? { definitionFile: args[2], rest: args.slice(3) } : null;
// `history <work>`, `logs <work>` (filters/page or `--read <capture> [--offset <n>]`), `show <work>`, `list` and `usage [<work>]`.
function inspectionOperands(command: string, args: string[]): Operands | null {
  const hasWork = command === 'usage' ? args[1] !== undefined && !args[1].startsWith('--') : command !== 'list';
  const parsed = inspectionOptions(command, args.slice(hasWork ? 2 : 1), hasWork);
  if (!parsed || (hasWork && !isUuid(args[1]))) return null;
  return { requested: hasWork ? args[1] : undefined, inspection: parsed.options, rest: parsed.rest };
}
const operandRules: Record<string, (args: string[]) => Operands | null> = {
  ...Object.fromEntries(['setup', 'doctor', 'run', 'web', 'status', 'pause', 'unpause'].map(command => [command, noOperand])),
  ...Object.fromEntries(['list', 'show', 'history', 'logs', 'usage'].map(command => [command, (args: string[]) => inspectionOperands(command, args)])),
  'cleanup-images': imageOperands,
  // `alert <unit>`, the command the generated alert unit runs; the Operator may run it by hand the same way.
  alert: args => (unitName.test(args[1] ?? '') ? named(args, 2) : null),
  definition: definitionOperands,
  request: args => (requestIdentity.test(args[1] ?? '') ? named(args, 2) : null),
  question: workOperand,
  answer: args => textOperands(args, args[2], 3),
  grant: grantOperands,
  ...Object.fromEntries(reasonCommands.map(command => [command, (args: string[]) => textOperands(args, args[2] === '--reason' ? args[3] : undefined, 4)])),
  cancel: workOperand,
  resume: workOperand,
  reopen: workOperand,
  new: newOperands,
  cleanup: cleanupOperands,
  'cleanup-confirm': confirmOperands,
  forget: args => (isUuid(args[1]) ? named(args, 2, { cleanup: { yes: false } }) : null),
  'forget-confirm': confirmOperands,
};

type Flags = {
  authenticated?: true;
  keep?: true;
  override?: string;
  newReviewRound?: true;
  retry?: string;
  remedy?: string;
  yes?: true;
  service?: true;
  serviceDirectory?: string;
  json?: true;
  root?: string;
  requestId?: string;
};
/** A flag: the commands that take it, the field it sets once, and the check of its value when it takes one. */
type FlagRule = { field: keyof Flags; applies: (command: string, released: boolean) => boolean; value?: (value: string) => boolean };
const resume = (command: string) => command === 'resume';
const anyCommand = () => true;
const flagRules: Record<string, FlagRule> = {
  '--authenticated': { field: 'authenticated', applies: command => command === 'doctor' },
  '--keep-predecessor-pr': { field: 'keep', applies: command => command === 'new' },
  // `resume <work> --new-review-round --request-id <id>`, the operator's decision after REVIEWER_RETRY_LIMIT or a review that ended REVIEW_INCOMPLETE.
  '--override-blocked-recovery': { field: 'override', applies: resume, value: value => blockedReference.test(value) },
  '--new-review-round': { field: 'newReviewRound', applies: resume },
  // `resume <work> --retry-blocked-start <code> [--remedy <name>]` (generic retry of a refused boot/preparation).
  '--retry-blocked-start': { field: 'retry', applies: resume, value: value => blockedStartCodePattern.test(value) },
  '--remedy': { field: 'remedy', applies: resume, value: value => (startRetryRemedies as readonly string[]).includes(value) },
  '--yes': { field: 'yes', applies: command => ['cleanup', 'forget', 'cleanup-images'].includes(command) },
  // Only a release registers a service.
  '--service': { field: 'service', applies: (command, released) => command === 'setup' && released },
  '--service-directory': { field: 'serviceDirectory', applies: command => command === 'setup', value: value => isAbsolute(value) && resolve(value) === value },
  '--json': { field: 'json', applies: anyCommand },
  '--root': { field: 'root', applies: anyCommand, value: value => value !== '' && !value.startsWith('-') },
  '--request-id': { field: 'requestId', applies: isMutable, value: value => requestIdentity.test(value) },
};
/** The flags after the operands: each one known to the command, at most once, with a valid value when it takes one; null otherwise. */
function parseFlags(command: string, args: string[], released: boolean): Flags | null {
  const flags: Flags = {};
  for (let index = 0; index < args.length; index++) {
    const rule = Object.hasOwn(flagRules, args[index]!) ? flagRules[args[index]!] : undefined;
    if (!rule || !rule.applies(command, released) || flags[rule.field] !== undefined) return null;
    const value = rule.value ? args[++index] : true;
    if (value === undefined || (typeof value === 'string' && !rule.value!(value))) return null;
    Object.assign(flags, { [rule.field]: value });
  }
  return flags;
}
/** One explicit decision per `resume` (override, new review round or retry of a refused start), each with its own identity (deduplicated
 * across crashes): `--request-id` is required; a remedy only with a retry. */
function decisionsConsistent(flags: Flags): boolean {
  const decisions = [flags.override, flags.newReviewRound, flags.retry].filter(decision => decision !== undefined).length;
  return decisions <= 1 && (decisions === 0 || flags.requestId !== undefined) && (flags.remedy === undefined || flags.retry !== undefined);
}
function flagsConsistent(command: string, flags: Flags): boolean {
  if (flags.serviceDirectory !== undefined && !flags.service) return false;
  // `factory web` takes no flag but `--root`: listen and auth come only from config.yaml.
  if (command === 'web' && flags.json) return false;
  // `--yes` derives the confirmation identity `<id>-confirm`, which must still be a valid request identity.
  return !(flags.yes && (flags.requestId?.length ?? 0) > 120);
}
function parsedCommand(command: string, operands: Operands, flags: Flags): ParsedCommand {
  const reference = operands.reference;
  return {
    command,
    requested: operands.requested,
    requestId: flags.requestId,
    json: flags.json === true,
    text: operands.text,
    grant: operands.grant,
    cycle: reference ? { repository: reference[1]!, number: Number(reference[2]), keep: flags.keep === true } : undefined,
    cleanup: operands.cleanup?.yes === false ? { ...operands.cleanup, yes: flags.yes === true } : operands.cleanup,
    inspection: operands.inspection ?? {},
    override: flags.override,
    newReviewRound: flags.newReviewRound === true,
    retry: flags.retry ? { code: flags.retry, ...(flags.remedy ? { remedy: flags.remedy } : {}) } : undefined,
    root: flags.root,
    service: flags.service === true,
    serviceDirectory: flags.serviceDirectory,
    authenticated: flags.authenticated === true,
    imageName: operands.imageName,
    imagesConfirmed: command === 'cleanup-images' && flags.yes === true,
    definitionFile: operands.definitionFile,
  };
}

/**
 * Parses `factory <command> ...` (not `upgrade`, whose parser is `parseUpgradeCommand` below, nor `login` and the triage commands,
 * which have their own tables). `released` says the CLI runs from a release (only a release registers a service). Returns null for
 * INVALID_ARGUMENTS.
 */
export function parseCommand(input: string[], released: boolean): ParsedCommand | null {
  const command = input[0] ?? '';
  const operands = Object.hasOwn(operandRules, command) ? operandRules[command]!(input) : null;
  const flags = operands && parseFlags(command, operands.rest, released);
  return operands && flags && decisionsConsistent(flags) && flagsConsistent(command, flags) ? parsedCommand(command, operands, flags) : null;
}

const upgradeCommands = ['check', 'apply', 'status', 'resume', 'rollback'];
const migrationId = /^[a-z0-9-]{1,64}$/;
/** `--migrate` takes one id per migration the storage contract declares, comma separated; a chain longer than the contract is refused. */
function validMigrationChain(value: string): boolean {
  const ids = value.split(',');
  return ids.length <= controlStorageCompatibility.migrations.length && ids.every(id => migrationId.test(id));
}
/** `--migrate <id>[,<next id>...]`, only in `check` and `apply`; any other shape is refused as a whole. */
function migrationFlag(rest: string[], command: string | undefined): boolean {
  return rest.length === 2 && rest[0] === '--migrate' && (command === 'apply' || command === 'check') && validMigrationChain(rest[1]!);
}
/** The `--root <dir>` of an upgrade line, when it comes first; removed from `rest` so the owner receives only its own arguments. */
function upgradeRootFlag(rest: string[]): string | undefined {
  if (rest[0] !== '--root' || !rest[1]) return undefined;
  const root = rest[1];
  rest.splice(0, 2);
  return root;
}
type UpgradeCommandLine = { command: string; root: string | undefined; arguments: string[] };
/**
 * `upgrade <check|apply|status|resume|rollback> [--root <installation>] [--migrate <migration id>[,<next id>...]]`: the subcommand,
 * the optional root argument as given (the caller resolves it) and the arguments the upgrade owner receives; null for INVALID_ARGUMENTS.
 */
export function parseUpgradeCommand(input: string[]): UpgradeCommandLine | null {
  if (input[0] !== 'upgrade') return null;
  const command = input[1];
  const rest = input.slice(2);
  const root = upgradeRootFlag(rest);
  if (!upgradeCommands.includes(command ?? '')) return null;
  if (rest.length && !migrationFlag(rest, command)) return null;
  return { command: command!, root, arguments: [command!, ...rest] };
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
