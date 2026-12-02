// The `factory triages` and `factory triage ...` commands, run against the controller of the installation; what a line asks for and
// the exit code of the answer are decided in triage-cli-arguments.ts.
import { randomUUID } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { Envelope } from '../protocol/index.js';
import { parseTriageCommand, triageResponseCode, triageUsage, type ParsedTriageCommand } from './triage-cli-arguments.js';

type Payload = Envelope['payload'];
type TriageExchange = (root: string, kind: 'inspect' | 'accept', payload: Payload, id: string, runId: string | null) => Promise<Envelope>;

const print = (value: unknown, json: boolean) => console.log(json ? JSON.stringify(value) : JSON.stringify(value, null, 2));
const identified = (requestId: string) => console.error(JSON.stringify({ code: 'REQUEST_IDENTIFIED', request_id: requestId }));

async function send(root: string, parsed: ParsedTriageCommand, exchange: TriageExchange): Promise<number> {
  const { request, json } = parsed;
  const id = parsed.requestId ?? randomUUID();
  // The identity is presented BEFORE the request is sent; stdout stays one machine-readable result.
  if (request.mode === 'accept') identified(id);
  const status = await exchange(root, 'inspect', { kind: 'status' }, randomUUID(), null);
  if (status.kind !== 'view') throw new Error('INVALID_RESPONSE');
  const runId = status.controller_run_id;
  if (request.mode === 'inspect') {
    const view = await exchange(root, 'inspect', request.payload, randomUUID(), runId);
    print(view.payload, json);
    return triageResponseCode(view);
  }
  const receipt = await exchange(root, 'accept', request.payload(id), id, runId);
  const confirmId = `${id}-confirm`;
  const confirmation = receipt.kind === 'receipt' ? request.confirm?.(receipt.payload, confirmId) : null;
  if (!confirmation) {
    print(receipt.payload, json);
    return triageResponseCode(receipt);
  }
  identified(confirmId);
  const confirmed = await exchange(root, 'accept', confirmation, confirmId, runId);
  print({ plan: receipt.payload, confirmation: confirmed.payload }, json);
  return triageResponseCode(confirmed);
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
export const isTriageCommand = (command: string | undefined) => command === 'triage' || command === 'triages';
/** Runs one `triages`/`triage` command line against the controller of the installation; returns the process exit code. */
export async function triageCommand(args: string[], deps: { installation: string | undefined; exchange: TriageExchange }): Promise<number> {
  const parsed = parseTriageCommand(args);
  if (!parsed) {
    console.error(JSON.stringify({ code: 'INVALID_ARGUMENTS', message: `factory <${triageUsage}> [--root <installation>] [--json] [--request-id <id>]` }));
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
