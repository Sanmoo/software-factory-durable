// The `factory retros` and `factory retro ...` commands, run against the controller of the installation; what a line asks for and the exit
// code of the answer are decided in retro-cli-arguments.ts.
import { randomUUID } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { Envelope } from '../protocol/index.js';
import { parseRetroCommand, retroResponseCode, retroUsage, type ParsedRetroCommand } from './retro-cli-arguments.js';

type Payload = Envelope['payload'];
type RetroExchange = (root: string, kind: 'inspect' | 'accept', payload: Payload, id: string, runId: string | null) => Promise<Envelope>;

const print = (value: unknown, json: boolean) => console.log(json ? JSON.stringify(value) : JSON.stringify(value, null, 2));

async function send(root: string, parsed: ParsedRetroCommand, exchange: RetroExchange): Promise<number> {
  const { request, json } = parsed;
  const id = parsed.requestId ?? randomUUID();
  // The identity of a change is presented BEFORE it is sent; stdout stays one machine-readable result.
  if (request.mode === 'accept') console.error(JSON.stringify({ code: 'REQUEST_IDENTIFIED', request_id: id }));
  const status = await exchange(root, 'inspect', { kind: 'status' }, randomUUID(), null);
  if (status.kind !== 'view') throw new Error('INVALID_RESPONSE');
  const runId = status.controller_run_id;
  const response =
    request.mode === 'inspect'
      ? await exchange(root, 'inspect', request.payload, randomUUID(), runId)
      : await exchange(root, 'accept', request.payload(id), id, runId);
  print(response.payload, json);
  return retroResponseCode(response);
}

const unavailable = (mutable: boolean) =>
  mutable
    ? {
        code: 'REQUEST_INDETERMINATE',
        scope: 'request',
        outcome: 'indeterminate',
        nextStep: 'Repeat this same request identity and content, or query it: factory request <id>.',
      }
    : {
        code: 'CONTROLLER_UNAVAILABLE',
        scope: 'installation',
        outcome: 'unavailable',
        nextStep: 'Start the controller and repeat the query; unavailability is not an empty result.',
      };

/** Whether a command line belongs here. */
export const isRetroCommand = (command: string | undefined) => command === 'retro' || command === 'retros';
/** Runs one `retros`/`retro` command line against the controller of the installation; returns the process exit code. */
export async function retroCommand(args: string[], deps: { installation: string | undefined; exchange: RetroExchange }): Promise<number> {
  const parsed = parseRetroCommand(args);
  if (!parsed) {
    console.error(JSON.stringify({ code: 'INVALID_ARGUMENTS', message: `factory <${retroUsage}> [--root <installation>] [--json] [--request-id <id>]` }));
    return 2;
  }
  const root = parsed.root === undefined ? (deps.installation ?? resolve('.')) : resolve(parsed.root);
  if (deps.installation !== undefined && (await realpath(root).catch(() => root)) !== deps.installation) {
    console.error(JSON.stringify({ code: 'RELEASE_ROOT_MISMATCH', message: 'This release serves only its own installation root.' }));
    return 2;
  }
  const mutable = parsed.request.mode === 'accept';
  try {
    return await send(root, parsed, deps.exchange);
  } catch {
    console.error(JSON.stringify(unavailable(mutable)));
    return mutable ? 4 : 3;
  }
}
