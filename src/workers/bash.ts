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

/** The command outlived its timeout and the Sandbox confirmed the end of its process group: an error of this call only. */
const timeoutTerminated = 'BASH_TIMEOUT_TERMINATED';
/**
 * The error the native tool receives for a failure that ends only its call (the invocation stays valid), or none: an indeterminate result
 * (v2 ticket 11: the channel dropped and the Sandbox ended the command), or a command ended for its timeout, which the native tool
 * presents with its partial output.
 */
function containedFailure(code: string, timeout: number | undefined): Error | undefined {
  if (code === timeoutTerminated) return new Error(`timeout:${timeout}`);
  return isIndeterminateResult(code) ? new Error(code) : undefined;
}
/** What the model reads for a contained failure. `native` is the native tool's error: for a timeout, the partial output and the timeout. */
function containedFailureText(code: string, native: Error, elapsedMs: number): string {
  if (code !== timeoutTerminated) return indeterminateResultText(code);
  return `${native.message}; it ran ${(elapsedMs / 1000).toFixed(1)} s and was ended with everything it started, except processes isolated with setsid. The session goes on.`;
}

type ExecOptions = Parameters<BashOperations['exec']>[2];

/**
 * The most output of one command the Factory passes to the native tool, which holds it in memory while the host disk is held: the worker's
 * memory bound per command. The Sandbox records keep the whole output.
 */
export const bashOutputCapBytes = 64 * 1024 * 1024;
const capMegabytes = bashOutputCapBytes / 1024 / 1024;
const capNotice = `\n\n[Output cut at ${capMegabytes}MB: only the first ${capMegabytes}MB of this command reached this result; the command ran to its end.]`;
/** The native tool's output callback, passed at most the cap of the command's bytes; `onCut` is called for each chunk with bytes past it. */
function capped(onData: ExecOptions['onData'], onCut: () => void): (data: Buffer) => void {
  let passed = 0;
  return data => {
    const room = bashOutputCapBytes - passed;
    passed += data.length;
    if (room >= data.length) return onData(data);
    if (room > 0) onData(data.subarray(0, room));
    onCut();
  };
}
/** The native result with, when its command passed the cap, the cap notice after its text, which the model reads. */
const withCapNotice = <T extends { content: unknown[] }>(result: T, cut: boolean): T =>
  cut ? { ...result, content: [...result.content, { type: 'text', text: capNotice }] } : result;

/** How the model is told to get a truncated output it cannot recover. */
const smallerSelection = 'repeat the command with a smaller selection (head, a narrower search, one file)]';
/** What the model reads in place of the native "Could not save the full output" footer, whose error names a host path. */
const unsavedNotice = `The full output was not saved: ${smallerSelection}`;
/** What the model reads in place of the host part of a footer with no copy: a reviewer's output, or the partial output of a thrown error. */
const unrecoverableNotice = `Output truncated and not recoverable: ${smallerSelection}`;
type NativeResult = Awaited<ReturnType<ReturnType<typeof createBashTool>['execute']>>;
type NativeUpdate = Parameters<ReturnType<typeof createBashTool>['execute']>[3];

/** The fixed start of the native truncation footer, up to the host part (its full output path or the error of its spill). */
const nativeFooterStart =
  /^\n\n\[Showing (?:lines [0-9]+-[0-9]+ of [0-9]+(?: \([0-9.]+(?:B|KB|MB) limit\))?|last [0-9.]+(?:B|KB|MB) of line [0-9]+ \(line is [0-9.]+(?:B|KB|MB)\))\. /;
/** The native status after the footer, when the command did not end with 0 (a result) or ended by a timeout or an abort (a thrown error). */
const nativeStatus =
  /(?:\n\n)?(?:Command exited with code -?[0-9]+|Command aborted|Command terminated without an exit code|Command timed out after +[0-9.]+ seconds(?:\. The shell exited with code -?[0-9]+ after [0-9.]+ seconds, but background processes it started kept writing output until the timeout\.)?)$/;
/**
 * The single point where a truncated native text loses its host part: everything between the fixed footer start and the native status is
 * replaced by `notice`, so no host path or host error reaches the model whatever the native tool writes there. Null when the footer does
 * not start as the native one does: the caller refuses the text.
 */
export function hostlessText(text: string, notice: string): string | null {
  const status = nativeStatus.exec(text)?.[0] ?? '';
  const start = text.lastIndexOf('\n\n[Showing ');
  const footer = start < 0 ? '' : text.slice(start, text.length - status.length);
  const kept = nativeFooterStart.exec(footer)?.[0];
  return kept && footer.endsWith(']') ? text.slice(0, start) + kept + notice + status : null;
}
/** The truncated native result told with `notice` in place of its host part; refused when its footer is not the native one. */
function hostlessResult(result: NativeResult, notice: string): NativeResult {
  if (result.details?.truncation?.truncated !== true) return result;
  const content = result.content.map(block => {
    if (block.type !== 'text') return block;
    const text = hostlessText(block.text, notice);
    if (text === null) throw new Error('BASH_NATIVE_FOOTER_UNAVAILABLE');
    return { ...block, text };
  });
  return { ...result, content };
}
/** The native result, with the footer of a full output that could not be saved told without its host error. */
const withUnsavedNotice = (result: NativeResult) => (result.details?.fullOutputError === undefined ? result : hostlessResult(result, unsavedNotice));
/**
 * A native thrown error (timeout, abort) told without the host part of its footer, keeping its status (the cause); when its output was
 * truncated but the footer is not the native one, only the status. A thrown error carries no details: `truncated` comes from the updates.
 */
function hostlessError(error: Error, truncated: boolean): Error {
  if (!truncated) return error;
  return new Error(hostlessText(error.message, unrecoverableNotice) ?? nativeStatus.exec(error.message)?.[0].trim() ?? 'BASH_NATIVE_FOOTER_UNAVAILABLE');
}
/** The caller's update callback, forwarded, remembering whether the native output was truncated (the last update says it). */
function watchTruncation(onUpdate: NativeUpdate) {
  const watch = {
    truncated: false,
    update: (partial => {
      watch.truncated = partial.details?.truncation !== undefined;
      onUpdate?.(partial);
    }) as NonNullable<NativeUpdate>,
  };
  return watch;
}

/** A truncated native result whose full output was saved: one that could not be saved has nothing to copy. */
const copyable = (result: NativeResult) => result.details?.truncation?.truncated === true && result.details.fullOutputError === undefined;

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
  const native = (completed?: (result: Extract<ReadResult, { status: 'success' }>) => void, contained?: (code: string) => void, cut?: () => void) =>
    createBashTool('/workspace', {
      exposeSessionEnvironment: false,
      // Replace, never inherit the SDK's parent environment clone. Owner independently
      // selects its fixed guest env (no parent variable) and /workspace, regardless of this untrusted callback input.
      spawnHook: ({ command }) => ({ command, cwd: bashCwd, env: {} }),
      operations: {
        async exec(command, _cwd, options) {
          if (failed) throw new Error('BASH_INVOCATION_REVOKED');
          if (options.signal?.aborted) {
            critical();
            throw new Error('aborted');
          }
          const result = await sandbox.executeTool(
            context,
            { name: 'bash', command, callId: randomUUID(), ...(options.timeout === undefined ? {} : { timeout: options.timeout }) },
            capped(options.onData, () => cut?.()),
            options.signal,
          );
          if (result.status === 'failure') {
            // Ticket 46: recorded before critical() aborts the session, so the reachable message names the timeout. It stays critical:
            // the Sandbox could not end the command or confirm its cessation.
            if (result.code === 'BASH_TIMEOUT_EFFECTS_UNKNOWN') timeoutFailure = true;
            const callOnly = containedFailure(result.code, options.timeout);
            if (callOnly) {
              contained?.(result.code);
              throw callOnly;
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
      'Run Bash in the bound Builder guest with a fixed environment (no inherited variable; PATH, HOME=/workspace/home kept between commands) and fixed /workspace cwd. UTF-8 text only; binary output unsupported. With explicit Host policy, completed native-truncated output is copied to a generated guest artifact; otherwise fullOutputPath is protected host metadata, not a guest path. With that policy, native Read is confined to copies published by this invocation. A command that leaves a process in the background may keep the call open after its own main process ends, because that process holds the command output: redirect the background process output to a file, or the call runs until its timeout. A command that outlives its timeout is ended with everything it started, except processes isolated with setsid, and answers an error; the session goes on. If the sandbox cannot confirm that end, the session ends. An abort does not prove physical cessation.',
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
      // Ticket 60: the closed code of a failed copy of THIS command's completed capture, or of its native footer (recorded and thrown instead of "Command aborted").
      let copyFailure: string | undefined;
      // The code of a failure of THIS command that ends only this call (never critical). An indeterminate result (v2 ticket 11) takes no
      // "after" probe as its evidence; a command ended for its timeout does, as its whole process group is confirmed ended.
      let containedCode: string | undefined;
      let cut = false;
      const watch = watchTruncation(onUpdate);
      const probe = async () => (snapshot && !signal?.aborted ? snapshot().catch(() => null) : null);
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
        beforeSha = await probe();
        let presented = await native(
          value => {
            completed = value;
          },
          code => {
            containedCode = code;
          },
          () => {
            cut = true;
          },
        ).execute(callId, input, signal, watch.update);
        copyFailure = 'BASH_NATIVE_FOOTER_UNAVAILABLE';
        presented = withUnsavedNotice(presented);
        copyFailure = undefined;
        if (copyEnabled && copyable(presented)) {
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
        afterSha = await probe();
        record(null);
        return withCapNotice(presented, cut);
      } catch (error) {
        if (containedCode !== undefined && !failed && !signal?.aborted) {
          if (containedCode === timeoutTerminated) afterSha = await probe();
          record(containedCode);
          throw new Error(containedFailureText(containedCode, hostlessError(error as Error, watch.truncated), performance.now() - startedAt));
        }
        afterSha = await probe();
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
/** The error a failed reviewer command answers with: the timeout, the abort or the Sandbox's own code. It ends nothing else. */
function reviewerFailure(code: string, options: ExecOptions): Error {
  if (code === 'BASH_TIMEOUT_EFFECTS_UNKNOWN' || code === 'BASH_TIMEOUT_TERMINATED') return new Error(`timeout: ${options.timeout}`);
  return new Error(options.signal?.aborted ? 'aborted' : code);
}
/**
 * The Bash of a Standards or Spec reviewer: the native tool over the Sandbox's `bash`, which runs it as the guest's read-only user. Unlike the
 * Builder's, a failed, timed out or lost command is an ordinary tool error: the reviewer has no effects to protect, so its `read` goes on.
 * No output copy (a truncated output is repeated with a smaller selection), no gate evidence and no push policy.
 */
export function reviewerBash(context: ToolContext, sandbox: ToolProjection): ToolDefinition {
  let cut = false;
  /** The error this call's exec threw: the native tool rethrows it as is, unless it is a timeout or an abort, which it formats. */
  let failure: Error | undefined;
  const definition = createBashTool('/workspace', {
    exposeSessionEnvironment: false,
    spawnHook: ({ command }) => ({ command, cwd: bashCwd, env: {} }),
    operations: {
      async exec(command, _cwd, options) {
        const result = await sandbox.executeTool(
          context,
          { name: 'bash', command, callId: randomUUID(), ...(options.timeout === undefined ? {} : { timeout: options.timeout }) },
          capped(options.onData, () => {
            cut = true;
          }),
          options.signal,
        );
        if (result.status === 'failure') throw (failure = reviewerFailure(result.code, options));
        if (result.format !== 'text' || result.exitCode === undefined) throw (failure = new Error('BASH_RESULT_UNAVAILABLE'));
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
      cut = false;
      failure = undefined;
      const watch = watchTruncation(onUpdate);
      try {
        const result = await definition.execute(callId, args as { command: string; timeout?: number }, signal, watch.update).catch((error: Error) => {
          throw error === failure ? error : hostlessError(error, watch.truncated);
        });
        const notice = result.details?.fullOutputError === undefined ? unrecoverableNotice : unsavedNotice;
        const { fullOutputPath: _path, ...details } = result.details ?? {};
        return withCapNotice({ ...hostlessResult(result, notice), ...(result.details === undefined ? {} : { details }) }, cut);
      } finally {
        running = false;
      }
    },
  };
}
