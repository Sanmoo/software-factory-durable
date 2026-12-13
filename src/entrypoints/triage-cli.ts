// The `factory triages` and `factory triage ...` commands, run against the controller of the installation; what a line asks for and
// the exit code of the answer are decided in triage-cli-arguments.ts.
import { randomUUID } from 'node:crypto';
import type { Envelope } from '../protocol/index.js';
import { parseTriageCommand, triageResponseCode, triageUsage, type ParsedTriageCommand } from './triage-cli-arguments.js';
import { againstController, identified, operatorRoot, print, type OperatorExchange } from './operator-cli.js';

type Payload = Envelope['payload'];

async function send(root: string, parsed: ParsedTriageCommand, exchange: OperatorExchange): Promise<number> {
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
  const confirmation: Payload | null = receipt.kind === 'receipt' ? (request.confirm?.(receipt.payload, confirmId) ?? null) : null;
  if (!confirmation) {
    print(receipt.payload, json);
    return triageResponseCode(receipt);
  }
  identified(confirmId);
  const confirmed = await exchange(root, 'accept', confirmation, confirmId, runId);
  print({ plan: receipt.payload, confirmation: confirmed.payload }, json);
  return triageResponseCode(confirmed);
}

/** Whether a command line belongs here. */
export const isTriageCommand = (command: string | undefined) => command === 'triage' || command === 'triages';
/** Runs one `triages`/`triage` command line against the controller of the installation; returns the process exit code. */
export async function triageCommand(args: string[], deps: { installation: string | undefined; exchange: OperatorExchange }): Promise<number> {
  const parsed = parseTriageCommand(args);
  if (!parsed) {
    console.error(JSON.stringify({ code: 'INVALID_ARGUMENTS', message: `factory <${triageUsage}> [--root <installation>] [--json] [--request-id <id>]` }));
    return 2;
  }
  const root = await operatorRoot(parsed.root, deps.installation);
  if (root === undefined) return 2;
  return againstController(parsed.request.mode === 'accept', () => send(root, parsed, deps.exchange));
}
