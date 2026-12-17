import { z } from 'zod';
import type { createRecords } from '../records/index.js';
import type { ChannelDropOutcome, IndeterminateEffect } from '../contracts/index.js';
import type { SandboxAdapter } from './configuration.js';

const identifier = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/);
export const contextSchema = z.strictObject({
  workId: identifier,
  executionId: identifier,
  invocationId: identifier,
  role: z.enum(['standards', 'spec', 'builder']),
  environmentRef: identifier,
  bootRef: identifier,
  phaseId: identifier,
});
export type ToolContext = z.infer<typeof contextSchema>;
/**
 * One guest command's lifetime, linked to its binding by an explicit listener. Not `AbortSignal.any`: its dependent-signal propagation
 * was observed to miss aborts intermittently (native-owner-operation-ids: a completed command's exec signal stayed un-aborted).
 */
export function commandLifetime(parent: AbortSignal) {
  const controller = new AbortController();
  const forward = () => controller.abort();
  if (parent.aborted) controller.abort();
  else parent.addEventListener('abort', forward, { once: true });
  return {
    signal: controller.signal,
    abort() {
      controller.abort();
      parent.removeEventListener('abort', forward);
    },
  };
}
export const referenceSchema = z.strictObject({ workId: identifier, id: z.uuid() });
const successSchema = z.strictObject({
  status: z.literal('success'),
  reference: referenceSchema,
  bytes: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  encoding: z.literal('base64'),
  data: z
    .string()
    .max(32768)
    .regex(/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/),
  nextOffset: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
});
export const readResultSchema = z.union([
  successSchema.extend({
    format: z.literal('text'),
    exitCode: z.number().int().min(0).max(255).optional(),
    progressFrames: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
    sourceVersion: z.uuid().optional(),
  }),
  successSchema.extend({ format: z.literal('raw'), imageSourceMaxBytes: z.number().int().positive().max(Number.MAX_SAFE_INTEGER) }),
  z.strictObject({ status: z.literal('failure'), code: z.string().min(1).max(128) }),
]);
export type ReadResult = z.infer<typeof readResultSchema>;
/**
 * The tool boundary of each adapter: the origin of its exec boundary, accepted for Builder output copies and the Builder Read (the Lambda
 * SSH channel, never exercised against a real guest), and its guest conventions (`ReadBinding.guestConventions`).
 */
export const adapterToolBoundaries = {
  lambda: { profileOrigin: 'factory-lambda-ssh-channel-v1', guestConventions: 'ssh-channel' },
  daytona: { profileOrigin: 'factory-daytona-ssh-channel-v1', guestConventions: 'ssh-channel' },
  lizard: { profileOrigin: 'factory-lizard-ssh-channel-v1', guestConventions: 'ssh-channel' },
} as const satisfies Record<SandboxAdapter, { profileOrigin: string; guestConventions: 'ssh-channel' }>;
export type QualifiedProfileOrigin = (typeof adapterToolBoundaries)[SandboxAdapter]['profileOrigin'];
export const profileQualified = (origin: string | undefined): boolean =>
  Object.values(adapterToolBoundaries).some(boundary => boundary.profileOrigin === origin);
// Structural external VM boundary; the production supplier is the Lambda channel of the boot.
export type GuestOwner = {
  exec(
    argv: string[],
    options: {
      stdout: 'pipe';
      stderr: 'ignore' | 'pipe';
      signal: AbortSignal;
      windowBytes: number;
      env?: Record<string, string>;
      cwd?: string;
      stdin?: string | AsyncIterable<Buffer>;
      stdinCapacity?: { maxChunkBytes: number };
    },
  ): {
    output(): AsyncIterable<{ stream: 'stdout' | 'stderr'; data: Buffer }>;
    /**
     * `channel` (v2 ticket 11, only an adapter that recovers a dropped channel sets it, with `exitCode: null`): the program STARTED and
     * its exit status never arrived. `orphan-ended`: the adapter ended the program's process group, so the result is "indeterminate" and
     * the binding stays usable; the other outcomes leave the MVP's "effects unknown".
     */
    result: Promise<{ exitCode: number | null; signal?: number; channel?: ChannelDropOutcome }>;
    /**
     * Ends the program's process group (TERM, then KILL after a short wait) and resolves `true` only once the guest confirmed that no member
     * of it still runs; the program then settles with `exitCode: null`. A process that left the group (`setsid`) survives. Absent: the
     * adapter cannot end a program, and an abort only abandons the host side of it.
     */
    terminate?(): Promise<boolean>;
  };
};
/**
 * v2 ticket 10 (V2-15): the sandbox confirmed that the environment of this binding ended. The call in flight is cancelled and answered
 * with this code, and so is every later call; nothing is sent to the guest any more. Only an adapter that watches its environment emits it.
 */
export const environmentEndedCode = 'SANDBOX_ENVIRONMENT_ENDED';
export type ReadBinding = {
  endpoint: string;
  context: ToolContext;
  signal: AbortSignal;
  /** v2 ticket 10: whether the adapter has CONFIRMED the end of this binding's environment (absent: the adapter does not watch it). */
  environmentEnded?: () => boolean;
  records: Awaited<ReturnType<typeof createRecords>>;
  imageSourceMaxBytes?: number;
  /** Host-only technical whole-source bound; absent disables edit-source. Not a product reservation. */
  editSourceMaxBytes?: number;
  /** Private same-VM adapter qualification, never accepted from tool JSON. */
  profileOrigin?: QualifiedProfileOrigin;
  /** Host-only guest conventions of the adapter, never accepted from tool JSON. Absent: a guest exec with an
   * ambient environment contract (tests). `ssh-channel` (Lambda): commands run as distinct Unix users over a channel with no ambient environment contract, so the Builder credential is the
   * command's explicit process environment (V2-24), Bash merges stderr inside the guest, and files the Builder tools create stay
   * readable by the reviewer's own read-only user (V2-23). */
  guestConventions?: (typeof adapterToolBoundaries)[SandboxAdapter]['guestConventions'];
  /** Trusted host precondition: selected native truncated Bash output. Default deny. */
  copyOutput?: boolean;
  /** Exact Host-selected reviewer copies; absent is empty, never Builder authority. */
  selectedOutputCopies?: readonly string[];
  /** Builder only: the Execution's base branch (the same as `base=` in its context), delivered to its Bash commands as `FACTORY_BASE`.
   * Host-only, never accepted from tool JSON or the model. */
  factoryBase?: string;
  /** Builder only: the exact guest paths of the files of the Execution's skill pack version, as seeded (Host manifest). These
   * paths, and nothing else new, become readable by the Builder Read; they are guest-writable copies (integrity not promised). */
  skillPackFiles?: readonly string[];
  /** Transient Builder credential delivered in memory by the host handshake (spec §8.1), already registered in `records` for filtering.
   * Never accepted from tool JSON, never persisted. `current()` is read once at each NEW Builder Bash command, which receives it as explicit
   * environment via stdin; a renewal replaces it for later commands only and a withdrawal makes it undefined (ticket 20). */
  credential?: Readonly<{ current(): string | undefined }>;
  /** Host-only (v2 ticket 11): told, before the call answers, of each mutating call whose channel dropped after it started. Never accepted
   * from tool JSON. Absent: nothing is reported (an adapter that never sets `channel`). */
  uncertainEffect?: (effect: Pick<IndeterminateEffect, 'tool' | 'callId' | 'description' | 'outcome'>) => Promise<void>;
  /** Host configuration only: replaces the fixed Factory commit identity of Builder commands (never accepted from tool JSON or the model). */
  commitIdentity?: Readonly<{ name: string; email: string }>;
};
