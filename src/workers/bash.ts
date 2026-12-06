import { randomUUID } from 'node:crypto';
import type { BashOperations, ToolDefinition } from '#factory-pi';
import { createBashTool } from '#factory-pi-core/tools/bash.js';
import { z } from 'zod';
import type { ToolContext, ToolProjection, ReadResult } from '../sandbox/index.js';
import type { InterruptionCause } from '../contracts/index.js';

const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const copyReply = z.strictObject({
  status: z.literal('success'),
  format: z.literal('text'),
  reference: z.strictObject({ workId: z.string(), id: z.uuid() }),
  bytes: count.max(8192),
  nextOffset: count.max(8192),
  encoding: z.literal('base64'),
  data: z.string().max(10924),
});
const copyMetadata = (prefix: string) =>
  z.strictObject({
    path: z.string().regex(new RegExp(`^/artifacts/${prefix}-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\\.txt$`)),
    bytes: count,
    sha256: z.string().regex(/^[0-9a-f]{64}$/),
  });
/** The canonical receipt of a copy the owner wrote (its guest path and size): a Bash output copy or (`factory-mcp`) an MCP result copy. */
export function copyReceipt(reply: ReadResult, workId: string, prefix: 'factory-output' | 'factory-mcp' = 'factory-output') {
  try {
    const result = copyReply.parse(reply);
    const bytes = Buffer.from(result.data, 'base64');
    if (result.reference.workId !== workId || bytes.toString('base64') !== result.data || bytes.length !== result.bytes || result.nextOffset !== bytes.length)
      throw new Error('COPY_RECEIPT_INVALID');
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    const metadata = copyMetadata(prefix).parse(JSON.parse(text));
    // Owner emits exactly this canonical small object. Reject duplicate/extra keys,
    // whitespace, alternate encodings and partial pages. metadata.bytes describes
    // the WHOLE refiltered file, NOT these small protocol metadata bytes.
    if (text !== JSON.stringify(metadata)) throw new Error('COPY_RECEIPT_INVALID');
    return metadata;
  } catch {
    throw new Error('COPY_RECEIPT_INVALID');
  }
}

/** Only the final native formatter's footer is eligible, never stdout markers.
 * The SDK remains the formatter/truncator; this checks its closed v3 grammar. */
function guestPresentation(result: Awaited<ReturnType<ReturnType<typeof createBashTool>['execute']>>, path: string) {
  const details = result.details;
  const truncation = details?.truncation;
  const host = details?.fullOutputPath;
  if (!truncation?.truncated || !host || result.content.length !== 1 || result.content[0]?.type !== 'text') {
    throw new Error('BASH_NATIVE_FOOTER_UNAVAILABLE');
  }
  const text = result.content[0].text;
  const structured = result.structuredContent;
  if (!structured || typeof structured !== 'object' || Array.isArray(structured)) throw new Error('BASH_NATIVE_FOOTER_UNAVAILABLE');
  const exitCode = (structured as { exit_code?: number }).exit_code;
  if (!Number.isInteger(exitCode)) throw new Error('BASH_NATIVE_FOOTER_UNAVAILABLE');
  const status = exitCode === 0 ? '' : `\n\nCommand exited with code ${exitCode}`;
  const end = text.length - status.length;
  if (!text.endsWith(status) || !text.slice(0, end).endsWith(`. Full output: ${host}]`)) throw new Error('BASH_NATIVE_FOOTER_UNAVAILABLE');
  const start = text.lastIndexOf('\n\n[Showing ', end);
  const footer = text.slice(start, end);
  const prefix = footer.slice(0, -`. Full output: ${host}]`.length);
  const first = truncation.totalLines - truncation.outputLines + 1;
  const last = truncation.totalLines;
  let valid: boolean;
  if (truncation.lastLinePartial) {
    valid = /^\n\n\[Showing last [0-9.]+(?:B|KB|MB) of line [0-9]+ \(line is [0-9.]+(?:B|KB|MB)\)$/.test(prefix) && prefix.includes(` of line ${last} `);
  } else if (truncation.truncatedBy === 'lines') {
    valid = prefix === `\n\n[Showing lines ${first}-${last} of ${last}`;
  } else {
    valid =
      prefix.startsWith(`\n\n[Showing lines ${first}-${last} of ${last} (`) &&
      /^\n\n\[Showing lines [0-9]+-[0-9]+ of [0-9]+ \([0-9.]+(?:B|KB|MB) limit\)$/.test(prefix);
  }
  if (start < 0 || !valid) throw new Error('BASH_NATIVE_FOOTER_UNAVAILABLE');
  const pathStart = end - host.length - 1;
  return {
    ...result,
    content: [{ ...result.content[0], text: text.slice(0, pathStart) + path + text.slice(pathStart + host.length) }],
    details: { ...details, fullOutputPath: path },
    structuredContent: { ...structured, ...('full_output_path' in structured ? { full_output_path: path } : {}) },
  };
}

// Private optional capability extension only: upstream SDK types remain truthful.
type DrainAwareOptions = Parameters<BashOperations['exec']>[2] & {
  onDataAsync?: (data: Buffer) => Promise<void>;
};

/** Native Bash with COMPLETE remote operations. Only explicit trusted Host policy
 * copies completed native-truncated output. Host spill remains private SDK state. */
import type { BashObservation } from './gates.js';
import { pushDenied, type PushPolicy } from './push-policy.js';
import { indeterminateResultText, isIndeterminateResult } from './indeterminate.js';
/** The Bash tool's fixed working directory (Host policy): declared gate cwds must equal it; directory changes go inside the command. */
export const bashCwd = '/workspace';
export function builderBash(
  context: ToolContext,
  sandbox: ToolProjection,
  /** A command timeout names its cause (the raw command: the session filters and bounds it). */
  onCritical: (cause?: InterruptionCause) => void = () => {},
  copyOutput = false,
  /** Ticket 13: the Host's own record of each completed (or lost) Bash result, the only source of gate evidence. */
  observe?: (callId: string, observation: BashObservation) => void,
  /** Ticket 13: the Host's content snapshot around the command (same identity as the capture); null when unavailable. */
  snapshot?: () => Promise<string | null>,
  /** Review HIGH (ticket 21): the exact push of a publication activation (absent = no push allowed). */
  pushPolicy?: PushPolicy,
): ToolDefinition {
  const copyEnabled = copyOutput === true;
  let failed = false;
  let timeoutFailure = false;
  const critical = (cause?: InterruptionCause) => {
    failed = true;
    onCritical(cause);
  };
  /** The cause of a timed-out command, measured from the start of its execute. */
  const timeoutCause = (input: { command: string; timeout?: number }, startedAt: number): InterruptionCause | undefined =>
    timeoutFailure
      ? { kind: 'command-timeout', command: input.command, timeoutSeconds: input.timeout!, durationMs: Math.round(performance.now() - startedAt) }
      : undefined;
  const native = (completed?: (result: Extract<ReadResult, { status: 'success' }>) => void, indeterminate?: (code: string) => void) =>
    createBashTool('/workspace', {
      exposeSessionEnvironment: false,
      // Replace, never inherit the SDK's parent environment clone. Owner independently
      // selects its fixed guest env (no parent variable) and /workspace, regardless of this untrusted callback input.
      spawnHook: ({ command }) => ({ command, cwd: bashCwd, env: {} }),
      operations: {
        async exec(command, _cwd, options: DrainAwareOptions) {
          if (typeof options.onDataAsync !== 'function') throw new Error('BASH_ASYNC_CAPTURE_REQUIRED');
          if (failed) throw new Error('BASH_INVOCATION_REVOKED');
          if (options.signal?.aborted) {
            critical();
            throw new Error('aborted');
          }
          const result = await sandbox.executeTool(
            context,
            { name: 'bash', command, callId: randomUUID(), ...(options.timeout === undefined ? {} : { timeout: options.timeout }) },
            options.onDataAsync,
            options.signal,
          );
          if (result.status === 'failure') {
            // Ticket 46: recorded before critical() aborts the session, so the reachable message names the timeout. It stays critical:
            // the guest exec has no termination request, so the Host can neither stop the command nor confirm its cessation.
            if (result.code === 'BASH_TIMEOUT_EFFECTS_UNKNOWN') timeoutFailure = true;
            // v2 ticket 11: the command's channel dropped and the sandbox ended its process. The invocation stays valid; the session is told.
            if (isIndeterminateResult(result.code)) {
              indeterminate?.(result.code);
              throw new Error(result.code);
            }
            // A timeout is not a generic failure: the outer catch names its own cause, so the specific one is the first recorded.
            if (timeoutFailure) throw new Error(`timeout: ${options.timeout}`);
            if (!['BASH_ROLE_DENIED', 'INVALID_TOOL_CALL'].includes(result.code)) critical();
            if (options.signal?.aborted) throw new Error('aborted');
            throw new Error(result.code);
          }
          if (result.format !== 'text' || result.exitCode === undefined) {
            critical();
            throw new Error('BASH_RESULT_UNAVAILABLE');
          }
          completed?.(result);
          return { exitCode: result.exitCode };
        },
      },
    });
  const definition = native();
  // Fixed host composition: the shared channel admits one tool at a time.
  return {
    name: 'bash',
    label: 'bash',
    executionMode: 'sequential',
    description:
      'Run Bash in the bound Builder guest with a fixed environment (no inherited variable; PATH, HOME=/workspace/home kept between commands) and fixed /workspace cwd. UTF-8 text only; binary output unsupported. With explicit Host policy, completed native-truncated output is copied to a generated guest artifact; otherwise fullOutputPath is protected host metadata, not a guest path. With that policy, native Read is confined to copies published by this invocation. A command that leaves a process in the background may keep the call open after its own main process ends, because that process holds the command output: redirect the background process output to a file, or the call runs until its timeout. Timeout/abort requests do not prove physical cessation.',
    parameters: definition.parameters,
    ...(definition.outputSchema === undefined ? {} : { outputSchema: definition.outputSchema }),
    async execute(callId, args, signal, onUpdate) {
      if (context.role !== 'builder') throw new Error('BASH_ROLE_DENIED');
      if (failed) throw new Error('BASH_INVOCATION_REVOKED');
      const input = args as { command: string; timeout?: number };
      // Refused before the guest sees it (no effect, so not a critical failure of the invocation).
      const denied = typeof input.command === 'string' ? pushDenied(input.command, pushPolicy) : null;
      if (denied) throw new Error(denied);
      if (input.timeout !== undefined && (!Number.isFinite(input.timeout) || input.timeout <= 0 || input.timeout * 1000 > 2147483647)) {
        throw new Error('Invalid timeout: must be finite, positive and within native timer range');
      }
      // Private per-execute completion slot; neither model callId/args/context nor
      // another concurrent callback can choose this source reference.
      let completed: Extract<ReadResult, { status: 'success' }> | undefined;
      let observed = false;
      let beforeSha: string | null = null;
      let afterSha: string | null = null;
      const startedAt = performance.now();
      // Ticket 60: the closed code of a failed copy of THIS command's completed capture (recorded and thrown instead of "Command aborted").
      let copyFailure: string | undefined;
      // v2 ticket 11: the code of an indeterminate result of THIS command (never critical; no "after" probe is taken as its evidence).
      let indeterminateCode: string | undefined;
      const record = (code: string | null) => {
        if (observed || !observe) return;
        observed = true;
        observe(callId, {
          command: input.command,
          cwd: bashCwd,
          exitCode: completed && 'exitCode' in completed ? (completed.exitCode ?? null) : null,
          output: completed ? { ...completed.reference } : null,
          code: copyFailure ?? (completed ? null : code),
          contentBeforeSha: beforeSha,
          contentAfterSha: afterSha,
        });
      };
      try {
        if (snapshot && !signal?.aborted) beforeSha = await snapshot().catch(() => null);
        let presented = await native(
          value => {
            completed = value;
          },
          code => {
            indeterminateCode = code;
          },
        ).execute(callId, input, signal, onUpdate);
        if (copyEnabled && presented.details?.truncation?.truncated === true) {
          // Ticket 60: the copy runs BEFORE the "after" content probe. The probe is itself a Bash command through this binding, and every new
          // command spends the owner's latest capture, so a later copy was always BASH_COPY_DENIED. The copy writes only a new
          // /artifacts/factory-output-<uuid>.txt, outside the /workspace/checkout the probe measures.
          copyFailure = 'BASH_COPY_UNAVAILABLE';
          if (!completed || signal?.aborted || failed) throw new Error(copyFailure);
          const reply = await sandbox.executeTool(
            context,
            { name: 'bash', operation: 'copy-output', reference: completed.reference, callId: randomUUID() },
            undefined,
            signal,
          );
          if (signal?.aborted || failed) throw new Error(copyFailure);
          if (reply.status === 'failure') {
            copyFailure = ['BASH_COPY_DENIED', 'BASH_COPY_EFFECTS_OR_CAPTURE_UNKNOWN'].includes(reply.code) ? reply.code : 'BASH_COPY_UNAVAILABLE';
            throw new Error(copyFailure);
          }
          copyFailure = 'BASH_COPY_METADATA_INVALID';
          const { path } = copyReceipt(reply, context.workId);
          copyFailure = 'BASH_NATIVE_FOOTER_UNAVAILABLE';
          presented = guestPresentation(presented, path);
          copyFailure = undefined;
        }
        if (snapshot && !signal?.aborted) afterSha = await snapshot().catch(() => null);
        record(null);
        return presented;
      } catch {
        if (indeterminateCode !== undefined && !failed && !signal?.aborted) {
          record(indeterminateCode);
          throw new Error(indeterminateResultText(indeterminateCode));
        }
        if (snapshot && !signal?.aborted) afterSha = await snapshot().catch(() => null);
        record('BASH_EFFECTS_OR_CAPTURE_UNKNOWN');
        // critical() aborts the session signal, so an OUTSIDE abort is read before it (ticket 60).
        const aborted = signal?.aborted === true;
        critical(timeoutCause(input, startedAt));
        if (timeoutFailure) throw new Error(`Command timed out after ${input.timeout} seconds (effects unknown)`);
        if (aborted) throw new Error('Command aborted (effects unknown)');
        throw new Error(copyFailure ?? 'BASH_EFFECTS_OR_CAPTURE_UNKNOWN');
      }
    },
  };
}

/** What the model reads in place of the native "Full output" path of a truncated reviewer output (no copy exists, and a host path means nothing). */
const reviewerTruncationNotice = 'Output truncated and not recoverable: repeat the command with a smaller selection (head, a narrower search, one file)]';
/** The error a failed reviewer command answers with: the timeout, the abort or the Sandbox's own code. It ends nothing else. */
function reviewerFailure(code: string, options: DrainAwareOptions): Error {
  if (code === 'BASH_TIMEOUT_EFFECTS_UNKNOWN') return new Error(`timeout: ${options.timeout}`);
  return new Error(options.signal?.aborted ? 'aborted' : code);
}
/**
 * The Bash of a Standards or Spec reviewer: the native tool over the Sandbox's `bash`, which runs it as the guest's read-only user. Unlike the
 * Builder's, a failed, timed out or lost command is an ordinary tool error: the reviewer has no effects to protect, so its `read` goes on.
 * No output copy (a truncated output is repeated with a smaller selection), no gate evidence and no push policy.
 */
export function reviewerBash(context: ToolContext, sandbox: ToolProjection): ToolDefinition {
  const definition = createBashTool('/workspace', {
    exposeSessionEnvironment: false,
    spawnHook: ({ command }) => ({ command, cwd: bashCwd, env: {} }),
    operations: {
      async exec(command, _cwd, options: DrainAwareOptions) {
        if (typeof options.onDataAsync !== 'function') throw new Error('BASH_ASYNC_CAPTURE_REQUIRED');
        const result = await sandbox.executeTool(
          context,
          { name: 'bash', command, callId: randomUUID(), ...(options.timeout === undefined ? {} : { timeout: options.timeout }) },
          options.onDataAsync,
          options.signal,
        );
        if (result.status === 'failure') throw reviewerFailure(result.code, options);
        if (result.format !== 'text' || result.exitCode === undefined) throw new Error('BASH_RESULT_UNAVAILABLE');
        return { exitCode: result.exitCode };
      },
    },
  });
  let running = false;
  return {
    name: 'bash',
    label: 'bash',
    executionMode: 'sequential',
    description:
      'Run Bash as a user that only reads, in the Sandbox of the review: search, directory listing and git (log, diff, blame, show) over /workspace/checkout. ' +
      'It cannot write to the checkout or the artifacts, use Docker or reach a credential. A file seen here does not count as a required input read: use read. ' +
      'Fixed environment and /workspace cwd; one command at a time; UTF-8 text only. A truncated output is not recoverable.',
    parameters: definition.parameters,
    ...(definition.outputSchema === undefined ? {} : { outputSchema: definition.outputSchema }),
    async execute(callId, args, signal, onUpdate) {
      if (context.role === 'builder') throw new Error('BASH_ROLE_DENIED');
      if (running) throw new Error('BASH_IN_PROGRESS');
      running = true;
      try {
        const result = await definition.execute(callId, args as { command: string; timeout?: number }, signal, onUpdate);
        const host = result.details?.fullOutputPath;
        if (host === undefined) return result;
        const { fullOutputPath: _path, ...details } = result.details ?? {};
        return {
          ...result,
          content: result.content.map(block =>
            block.type === 'text' ? { ...block, text: block.text.replace(`. Full output: ${host}]`, `. ${reviewerTruncationNotice}`) } : block,
          ),
          details,
        };
      } finally {
        running = false;
      }
    },
  };
}
