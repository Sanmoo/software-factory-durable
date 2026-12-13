// What a `factory retros`/`factory retro ...` command line asks of the controller, and the exit code of its answer: decided on the
// arguments and the answer alone. `retro run <owner/repo>` registers one Retro now; `retros` lists them and `retro <id>` shows one.
import type { Envelope } from '../protocol/index.js';

type Payload = Envelope['payload'];
type Flags = Record<string, 'value' | 'flag'>;
type Given = { positional: string[]; values: Map<string, string> };

/** What one command line asks of the controller: a read-only view, or the registration of one Retro with its own identity. */
export type RetroCommand = { mode: 'inspect'; payload: Payload } | { mode: 'accept'; payload(requestId: string): Payload };

export const retroUsage = 'retros|retro <id>|retro run <owner/repo>';
const commonFlags: Flags = { '--root': 'value', '--json': 'flag', '--request-id': 'value' };
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const identity = /^[a-zA-Z0-9_-]{1,128}$/;
const repository = /^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/;

/** Splits a command line into positional arguments and the known flags; an unknown or repeated flag, or a missing value, is invalid. */
function given(args: string[], flags: Flags): Given | null {
  const result: Given = { positional: [], values: new Map() };
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;
    const kind = Object.hasOwn(flags, arg) ? flags[arg] : undefined;
    if (!kind && arg.startsWith('--')) return null;
    if (!kind) result.positional.push(arg);
    else if (result.values.has(arg)) return null;
    else if (kind === 'flag') result.values.set(arg, '');
    else if (args[index + 1] === undefined || args[index + 1]!.startsWith('--')) return null;
    else result.values.set(arg, args[++index]!);
  }
  return result;
}

type Decided = { request: RetroCommand; values: Map<string, string> };

/** `retro run <owner/repo>`: exactly one repository, which the controller then decides whether it serves. */
function runCommand({ positional, values }: Given): Decided | null {
  const target = positional[0];
  return positional.length === 1 && target !== undefined && repository.test(target)
    ? {
        request: { mode: 'accept', payload: requestId => ({ request_id: requestId, operation: 'retro-run', repository: target, origin: 'local-cli' }) },
        values,
      }
    : null;
}

/** `retros` (no operand) and `retro <id>` (one Retro identity). */
function showCommand(name: string, { positional, values }: Given): Decided | null {
  if (name === 'retros') return positional.length === 0 ? { request: { mode: 'inspect', payload: { kind: 'retros' } }, values } : null;
  const id = positional[0];
  return positional.length === 1 && id !== undefined && uuid.test(id)
    ? { request: { mode: 'inspect', payload: { kind: 'retro', retro_id: id } }, values }
    : null;
}

/** The command a line asks for, with the flags it was given: `retros`, `retro <id>` or `retro run <owner/repo>`. */
function commandOf(name: string, args: string[]): Decided | null {
  const running = name === 'retro' && args[0] === 'run';
  const parsed = given(running ? args.slice(1) : args, commonFlags);
  if (!parsed) return null;
  return running ? runCommand(parsed) : showCommand(name, parsed);
}

export type ParsedRetroCommand = { request: RetroCommand; root: string | undefined; json: boolean; requestId: string | undefined };
/** The command a whole line asks for, with the common flags; null for a malformed line, which is refused as a whole. */
export function parseRetroCommand(args: string[]): ParsedRetroCommand | null {
  const [name, ...rest] = args;
  if (name !== 'retro' && name !== 'retros') return null;
  const command = commandOf(name, rest);
  if (!command) return null;
  // Only a change carries an identity, and only a valid one: a view has nothing to identify.
  const requestId = command.values.get('--request-id');
  if (requestId !== undefined && (command.request.mode !== 'accept' || !identity.test(requestId))) return null;
  return { request: command.request, root: command.values.get('--root'), json: command.values.has('--json'), requestId };
}

/** The exit code of the controller's answer to one command: 0 shown or registered; 2 not found, refused or invalid; 3 unavailable; 4 indeterminate. */
export function retroResponseCode(response: Envelope): number {
  if (response.kind === 'error') return response.payload.outcome === 'indeterminate' ? 4 : response.payload.outcome === 'unavailable' ? 3 : 2;
  if (response.payload.kind === 'retro-not-found' || response.payload.kind === 'refused') return 2;
  return response.payload.outcome === 'not-applied' ? 2 : 0;
}
