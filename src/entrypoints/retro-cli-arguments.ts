// What a `factory retros`/`factory retro ...` command line asks of the controller, and the exit code of its answer: decided on the
// arguments and the answer alone. `retro run <owner/repo>` registers one Retro now, `retro cancel <id>` ends one not yet finished,
// `retro resume <id>` runs again one a refused credential or an unknown model blocked; `retros` lists them and `retro <id>` shows one.
import type { Envelope } from '../protocol/index.js';
import { flagsOf, type FlagKind, type Given } from './command-flags.js';

type Payload = Envelope['payload'];

/** What one command line asks of the controller: a read-only view, or the registration of one Retro with its own identity. */
export type RetroCommand = { mode: 'inspect'; payload: Payload } | { mode: 'accept'; payload(requestId: string): Payload };

export const retroUsage = 'retros|retro <id>|retro run <owner/repo>|retro cancel <id>|retro resume <id>';
const commonFlags: FlagKind = { '--root': 'value', '--json': 'flag', '--request-id': 'value' };
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const identity = /^[a-zA-Z0-9_-]{1,128}$/;
const repository = /^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/;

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

/** `retro cancel <id>`: ends a Retro not yet finished; the controller refuses one already ended. */
function cancelCommand({ positional, values }: Given): Decided | null {
  const id = positional[0];
  return positional.length === 1 && id !== undefined && uuid.test(id)
    ? {
        request: { mode: 'accept', payload: requestId => ({ request_id: requestId, operation: 'retro-cancel', retro_id: id, origin: 'local-cli' }) },
        values,
      }
    : null;
}

/** `retro resume <id>`: the same Retro, blocked by a refused credential or an unknown model, runs again; the controller refuses any other. */
function resumeCommand({ positional, values }: Given): Decided | null {
  const id = positional[0];
  return positional.length === 1 && id !== undefined && uuid.test(id)
    ? {
        request: { mode: 'accept', payload: requestId => ({ request_id: requestId, operation: 'retro-resume', retro_id: id, origin: 'local-cli' }) },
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

/** The subcommands of `factory retro`, by name. */
const retroSubcommands: Record<string, (given: Given) => Decided | null> = { run: runCommand, cancel: cancelCommand, resume: resumeCommand };
/** The command a line asks for, with the flags it was given: `retros`, `retro <id>`, `retro run <owner/repo>`, `retro cancel <id>` or `retro resume <id>`. */
function commandOf(name: string, args: string[]): Decided | null {
  const subcommand = name === 'retro' && args[0] !== undefined && Object.hasOwn(retroSubcommands, args[0]) ? args[0] : undefined;
  const parsed = flagsOf(subcommand ? args.slice(1) : args, commonFlags);
  if (!parsed) return null;
  return subcommand ? retroSubcommands[subcommand]!(parsed) : showCommand(name, parsed);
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
