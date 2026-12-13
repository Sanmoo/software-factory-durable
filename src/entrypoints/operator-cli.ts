// The shell the command tables that run against the controller share (`triage ...` in triage-cli.ts, `retro ...` in retro-cli.ts): the one
// JSON answer of a command, the identity of a change, the installation root and what a controller that cannot be reached answers.
import { randomUUID } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { Envelope } from '../protocol/index.js';

type Payload = Envelope['payload'];
/** How a command line reaches the controller of the installation: the exchange the CLI composes. */
export type OperatorExchange = (root: string, kind: 'inspect' | 'accept', payload: Payload, id: string, runId: string | null) => Promise<Envelope>;
/** What one command line asks of the controller: a read-only view, or a change with its own identity. */
export type OperatorRequest = { mode: 'inspect'; payload: Payload } | { mode: 'accept'; payload(requestId: string): Payload };

/** The answer of the command: JSON, one line with `--json` or indented for a person. */
export const print = (value: unknown, json: boolean) => console.log(json ? JSON.stringify(value) : JSON.stringify(value, null, 2));
/** The identity of a change, presented on stderr BEFORE it is sent; stdout stays one machine-readable result. */
export const identified = (requestId: string) => console.error(JSON.stringify({ code: 'REQUEST_IDENTIFIED', request_id: requestId }));
/** The answer of a controller that could not be reached: an indeterminate change, or an unavailable installation. */
export const unavailable = (mutable: boolean) =>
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

/** The status read, then the one request of the command: a view, or a change under its identity. */
export async function exchangeOnce(exchange: OperatorExchange, root: string, request: OperatorRequest, requestId: string | undefined): Promise<Envelope> {
  const id = requestId ?? randomUUID();
  if (request.mode === 'accept') identified(id);
  const status = await exchange(root, 'inspect', { kind: 'status' }, randomUUID(), null);
  if (status.kind !== 'view') throw new Error('INVALID_RESPONSE');
  return request.mode === 'inspect'
    ? exchange(root, 'inspect', request.payload, randomUUID(), status.controller_run_id)
    : exchange(root, 'accept', request.payload(id), id, status.controller_run_id);
}

/** The installation root a line names, or undefined after reporting the refusal: a release serves only its own root. */
export async function operatorRoot(root: string | undefined, installation: string | undefined): Promise<string | undefined> {
  const resolved = root === undefined ? (installation ?? resolve('.')) : resolve(root);
  if (installation !== undefined && (await realpath(resolved).catch(() => resolved)) !== installation) {
    console.error(JSON.stringify({ code: 'RELEASE_ROOT_MISMATCH', message: 'This release serves only its own installation root.' }));
    return undefined;
  }
  return resolved;
}

/** Runs one command against the controller; a lost controller answers indeterminate (4) or unavailable (3), never an empty result. */
export async function againstController(mutable: boolean, run: () => Promise<number>): Promise<number> {
  try {
    return await run();
  } catch {
    console.error(JSON.stringify(unavailable(mutable)));
    return mutable ? 4 : 3;
  }
}
