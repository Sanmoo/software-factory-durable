import type { CheckpointOutcome, PreservationObservation } from '../contracts/index.js';
import { runLambdaCheckpoint, type CheckpointRequest } from './lambda/checkpoint.js';
import { guestPath } from './bash-tools.js';
import { checkoutSyncProgram, clonedHead, type CloneRequest } from './lambda/guest-programs.js';
import { observeLambdaPreservation, type PreservationRequest } from './lambda/preservation.js';
import type { GuestExecRequest, GuestExecResult } from './lambda/transport.js';
import type { GuestOwner } from './tool-binding.js';

/**
 * ADR 0011: the Gondolin adapter runs the SAME fixed guest programs as the Lambda adapter to preserve the Work on its branch. A
 * program runs with `env -i` and the fixed guest PATH; its environment (the Git credential) reaches it on stdin as `NAME=value` lines and
 * never as exec wire environment, which the Gondolin guest daemon may retain (see `bash-tools.ts`).
 */
const environmentPrelude = 'while IFS= read -r entry; do export "$entry"; done; exec /bin/bash -c "$1"';
const outputLimit = 65536;

function gondolinChannel(vm: GuestOwner) {
  return {
    async exec(request: GuestExecRequest): Promise<GuestExecResult> {
      const entries = Object.entries(request.environment ?? {}).map(([name, value]) => `${name}=${value}`);
      if (entries.some(entry => /[\n\0]/.test(entry))) return { status: 'closed' };
      try {
        const process = vm.exec(
          ['/usr/bin/env', '-i', `PATH=${guestPath}`, '/bin/bash', '-c', environmentPrelude, `factory-${request.program}`, request.script],
          {
            stdout: 'pipe',
            stderr: 'pipe',
            signal: AbortSignal.timeout(600000),
            windowBytes: outputLimit,
            stdin: entries.map(entry => `${entry}\n`).join(''),
          },
        );
        const output = { stdout: '', stderr: '' };
        for await (const chunk of process.output())
          if (output[chunk.stream].length < outputLimit) output[chunk.stream] += chunk.data.toString('utf8').slice(0, outputLimit);
        const { exitCode } = await process.result;
        return exitCode === null ? { status: 'lost' } : { status: 'exited', exitCode, ...output };
      } catch {
        return { status: 'lost' };
      }
    },
    close() {},
  };
}

/** The preservation gate's observation in the guest of this Gondolin boot (the Lambda program and answer, `lambda/preservation.ts`). */
export const observeGondolinPreservation = (vm: GuestOwner, request: PreservationRequest): Promise<PreservationObservation> =>
  observeLambdaPreservation(gondolinChannel(vm), request);

/** The Factory's own checkpoint in the guest of this Gondolin boot (the Lambda program and answer, `lambda/checkpoint.ts`). */
export const runGondolinCheckpoint = (vm: GuestOwner, request: CheckpointRequest): Promise<CheckpointOutcome> =>
  runLambdaCheckpoint(gondolinChannel(vm), request);

export type CheckoutSync = { status: 'synced'; head: string } | { status: 'failure'; code: string };
/** The start from the branch: the disk's checkout brought to the starting commit Control named (`checkoutSyncProgram`). */
export async function syncGondolinCheckout(vm: GuestOwner, request: CloneRequest & { branch: string }): Promise<CheckoutSync> {
  const program = checkoutSyncProgram(request);
  if (!program) return { status: 'failure', code: 'CHECKOUT_SYNC_REQUEST_INVALID' };
  const result = await gondolinChannel(vm).exec(program);
  const head = result.status === 'exited' && result.exitCode === 0 ? clonedHead(result.stdout) : null;
  return head === request.commit ? { status: 'synced', head } : { status: 'failure', code: 'CHECKOUT_SYNC_FAILED' };
}
