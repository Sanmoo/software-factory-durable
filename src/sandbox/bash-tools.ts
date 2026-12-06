import { z } from 'zod';
import { commandLifetime, profileQualified, referenceSchema, type ReadBinding, type GuestOwner, type ToolContext, type ReadResult } from './tool-binding.js';
import { boundStreamCopyTools } from './write-tools.js';
import { factoryCommitIdentity } from '../contracts/index.js';

// Match the native local backend's timer range; no invented global deadline.
export const bashTimeout = z.number().finite().positive().max(2147483.647);
const callId = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/);
export const bashCallSchema = z.union([
  z.strictObject({ name: z.literal('bash'), command: z.string().max(16384), timeout: bashTimeout.optional(), callId }),
  z.strictObject({ name: z.literal('bash'), operation: z.literal('copy-output'), reference: referenceSchema, callId }),
]);
export type BashCall = z.infer<typeof bashCallSchema>;
const safeCount = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
export const bashProgressSchema = z.strictObject({
  context: z.record(z.string(), z.string()),
  sequence: safeCount,
  bytes: safeCount,
  data: z
    .string()
    .min(4)
    .max(32768)
    .regex(/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/),
});
export type BashProgress = z.infer<typeof bashProgressSchema>;
// Guest-only fixed prelude (never run on the host). The token arrives on stdin, never in argv or the exec wire environment, and is exported
// only to this command's process tree as GH_TOKEN plus a gh credential helper for GitHub HTTPS (spec §8: no stored secret, no remote URL).
export const credentialPrelude =
  'umask 022; mkdir -p -m 700 "$HOME"; IFS= read -r GH_TOKEN || exit 97; export GH_TOKEN; export GH_HOST=github.com GH_PROMPT_DISABLED=1 GH_NO_UPDATE_NOTIFIER=1 ' +
  'GIT_TERMINAL_PROMPT=0 GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=credential.https://github.com.helper "GIT_CONFIG_VALUE_0=!/usr/bin/gh auth git-credential" ' +
  'GH_CONFIG_DIR="${GH_CONFIG_DIR:-/tmp/factory-gh-config}"; exec /bin/bash -c "$1"';

/**
 * v2 ticket 05 (V2-24): the fixed prelude of a Builder command on a guest reached over a channel (`guestConventions: 'ssh-channel'`,
 * the Lambda adapter). Guest-only, never run on the host. The reduced token is the command's explicit PROCESS ENVIRONMENT (`GH_TOKEN`,
 * delivered by the channel for this one program): it is in no argument, no stdin and no guest file. The prelude merges stderr into
 * stdout in the guest (the channel streams one ordered output), drops every inherited variable except the credential (the session's
 * ambient environment is not part of the contract), exports the given `NAME=value` arguments (commit identity, PATH, HOME) and, when there is
 * a credential, the Git credential helper that answers from that variable in memory. The helper is the shell function the clone uses;
 * `gh` (in the guest image since Operator decision 4) reads the same `GH_TOKEN`. NOT PROVEN in a real guest.
 */
export const channelPrelude = [
  'exec 2>&1',
  'for name in $(compgen -e); do [ "$name" = GH_TOKEN ] || unset "$name" 2>/dev/null; done',
  'command=$1; shift',
  'for entry in "$@"; do export "$entry"; done',
  'mkdir -p "$HOME"',
  'if [ -n "${GH_TOKEN:-}" ]; then export GH_TOKEN GH_HOST=github.com GH_PROMPT_DISABLED=1 GH_NO_UPDATE_NOTIFIER=1 GIT_TERMINAL_PROMPT=0 GIT_CONFIG_COUNT=1 ' +
    'GIT_CONFIG_KEY_0=credential.https://github.com.helper \'GIT_CONFIG_VALUE_0=!f() { test "$1" = get && printf "username=x-access-token\\npassword=%s\\n" "$GH_TOKEN"; }; f\' ' +
    'GH_CONFIG_DIR=/tmp/factory-gh-config; else unset GH_TOKEN; fi',
  'exec /bin/bash -c "$command"',
].join('\n');

/** v2 ticket 11 (V2-21): the command started, its channel dropped and its process group was ended. Effects may have happened. */
export const bashResultIndeterminate = 'BASH_RESULT_INDETERMINATE';
/** The command outlived its timeout and the guest confirmed the end of its process group: nothing of it runs any more, the binding stays. */
export const bashTimeoutTerminated = 'BASH_TIMEOUT_TERMINATED';

/** Fixed guest PATH exported to every Builder/guest command (Alpine guest profile directories). */
export const guestPath = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';
/** Fixed guest HOME of every Builder command: tools derive their caches from it (Go: GOPATH, GOCACHE). Outside the checkout, so it is in no
 * content snapshot or publication, and on the workspace disk, so it lasts between the commands of an Execution. */
export const guestHome = '/workspace/home';
/** Fixed guest HOME of every reviewer command: the home of the `reviewer` guest user, outside the checkout and the artifacts. */
export const reviewerHome = '/home/reviewer';
/** The environment a reviewer command gets, chosen by the Host alone: no credential and no commit identity, and the checkout declared a safe
 * Git directory (it belongs to another user, and Git refuses `log`, `diff` and `blame` there otherwise). */
export const reviewerEnvironment = Object.freeze([
  `PATH=${guestPath}`,
  `HOME=${reviewerHome}`,
  'GIT_CONFIG_COUNT=1',
  'GIT_CONFIG_KEY_0=safe.directory',
  'GIT_CONFIG_VALUE_0=/workspace/checkout',
]);
/** Without a credential: create HOME, then the command alone (`$0` stays /bin/bash, as with the credential prelude). The Gondolin
 * guest daemon hands commands the umask `077`; a Builder command creates with `022`, so that the reviewer user reads what it made (the Builder's
 * HOME stays its own). */
const homePrelude = 'umask 022; mkdir -p -m 700 "$HOME"; exec /bin/bash -c "$1"';
/** The unprivileged guest user a Gondolin reviewer command switches to (Alpine `nobody`: no group, not in `docker`). */
export const gondolinReviewerUid = 65534;
/** HOME of a Gondolin reviewer command: the guest has no `reviewer` account, and `nobody` creates and owns this one itself. */
export const gondolinReviewerHome = '/tmp/factory-reviewer-home';
/**
 * The fixed prelude of a reviewer command on Gondolin, where every guest program runs as the Builder's user. Guest-only,
 * never run on the host. It drops every group and switches to `gondolinReviewerUid` (the model never chooses the user), checks that no id of
 * the Builder survived, creates its own private HOME (refusing one it does not own), and replaces itself with Bash under the reviewer's
 * fixed environment: the `reviewerEnvironment` rules with this HOME. The command is its last argument, data and never part of the program. Busybox `su` is not used: it keeps groups.
 */
export const gondolinReviewerPrelude = `import os, stat, sys
os.setgroups([])
os.setgid(${gondolinReviewerUid})
os.setuid(${gondolinReviewerUid})
if os.getresuid() != (${gondolinReviewerUid},) * 3 or os.getresgid() != (${gondolinReviewerUid},) * 3 or os.getgroups():
    os._exit(125)
os.umask(0o077)
try:
    os.mkdir(${JSON.stringify(gondolinReviewerHome)}, 0o700)
except FileExistsError:
    pass
info = os.lstat(${JSON.stringify(gondolinReviewerHome)})
if not stat.S_ISDIR(info.st_mode) or info.st_uid != ${gondolinReviewerUid} or info.st_mode & 0o077:
    os._exit(125)
os.execve("/bin/bash", ["/bin/bash", "-c", sys.argv[2]], ${JSON.stringify({
  ...Object.fromEntries(reviewerEnvironment.map(entry => entry.split('=', 2))),
  HOME: gondolinReviewerHome,
})})`;
const identityPart = /^[A-Za-z0-9 ._@+-]{1,128}$/;
export function commitIdentityEnv(identity: Readonly<{ name: string; email: string }> = factoryCommitIdentity): string[] {
  if (!identityPart.test(identity.name) || !identityPart.test(identity.email) || !identity.email.includes('@')) throw new Error('COMMIT_IDENTITY_INVALID');
  return [
    `GIT_AUTHOR_NAME=${identity.name}`,
    `GIT_AUTHOR_EMAIL=${identity.email}`,
    `GIT_COMMITTER_NAME=${identity.name}`,
    `GIT_COMMITTER_EMAIL=${identity.email}`,
  ];
}

/** How long the command's own output may still arrive after its main process exited (a background process may hold the capture). */
const exitGraceMs = 1000;
const graceAfterExit = () =>
  new Promise<'grace'>(resolve => {
    setTimeout(() => resolve('grace'), exitGraceMs).unref();
  });
/**
 * Consumes the command's output while `write` records it. An owner that reports the end of a command with its main process lets a command
 * that left a process in the background return there, and only a bounded grace lets the tail of the command's own output arrive. An owner
 * that reports the end only when every holder of the capture closes still waits for it.
 */
async function drainOutput(process: ReturnType<GuestOwner['exec']>, write: (chunk: { data: Buffer }) => Promise<void>) {
  const chunks = process.output()[Symbol.asyncIterator]();
  const exited = process.result.then(
    () => 'exit' as const,
    () => 'exit' as const,
  );
  // The outstanding read is kept across a race the exit wins, so no chunk a lost race resolved is dropped.
  let pending = chunks.next();
  try {
    for (;;) {
      const raced = await Promise.race([pending, exited]);
      if (raced === 'exit') break;
      if (raced.done) return;
      await write(raced.value);
      pending = chunks.next();
    }
    // One deadline for the whole tail, never renewed by a background process that keeps writing to the capture.
    const grace = graceAfterExit();
    for (;;) {
      const tail = await Promise.race([pending, grace]);
      if (tail === 'grace') return;
      if (tail.done) return;
      await write(tail.value);
      pending = chunks.next();
    }
  } finally {
    // A read left outstanding by the cut must not surface later as an unhandled rejection.
    void pending.catch(() => {});
  }
}
/**
 * What the role changes in a Bash command. A reviewer has the Bash only where the adapter offers it (Host-only flag), never the output copy
 * and no uncertain effect: it has no write effects to protect, so a failed command answers an error and its `read` goes on (`invalidate`).
 */
function rolePolicy(options: ReadBinding, role: ToolContext['role'], revoke: () => void) {
  const reviewer = role !== 'builder';
  return {
    reviewer,
    denied: reviewer && options.reviewerBash !== true,
    copyAllowed: !reviewer && options.copyOutput === true && profileQualified(options.profileOrigin),
    invalidate: reviewer ? noop : revoke,
    uncertainEffect: reviewer ? undefined : options.uncertainEffect,
  };
}
function noop() {}
/** The fixed variables and the program name of a command: the reviewer's own environment, or the Builder's identity, PATH and HOME. */
function commandEnvironment(reviewer: boolean, identity: readonly string[]) {
  return reviewer
    ? { name: 'factory-reviewer', fixed: [...reviewerEnvironment] }
    : { name: 'factory-builder', fixed: [...identity, `PATH=${guestPath}`, `HOME=${guestHome}`] };
}

/** The guest argv of one command: the channel prelude (Lambda), the reviewer's user switch (Gondolin) or the Builder's own preludes. */
function commandArgv(channel: boolean, reviewer: boolean, credential: string | undefined, identity: readonly string[], command: string) {
  const { name, fixed } = commandEnvironment(reviewer, identity);
  if (channel) return ['/bin/bash', '-c', channelPrelude, name, command, ...fixed];
  if (reviewer) return ['/usr/bin/env', '-i', '/usr/bin/python3', '-I', '-S', '-c', gondolinReviewerPrelude, name, command];
  if (credential === undefined) return ['/usr/bin/env', '-i', ...fixed, '/bin/bash', '-c', homePrelude, name, command];
  return ['/usr/bin/env', '-i', ...fixed, '/bin/bash', '-c', credentialPrelude, 'factory-builder-credential', command];
}

/**
 * The timeout of one command. When it expires, an adapter that can end the program ends its process group; without that, or when the end
 * is not confirmed, only the host side of the command is abandoned (`lifetime`) and its effects stay unknown.
 */
function commandDeadline(seconds: number | undefined, lifetime: ReturnType<typeof commandLifetime>) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let ending: Promise<boolean> | undefined;
  return {
    expired: () => ending !== undefined,
    arm(process: ReturnType<GuestOwner['exec']>) {
      if (seconds === undefined) return;
      timer = setTimeout(() => {
        ending = process.terminate ? process.terminate().catch(() => false) : Promise.resolve(false);
        void ending.then(confirmed => confirmed || lifetime.abort());
      }, seconds * 1000);
    },
    disarm: () => clearTimeout(timer),
    /** Whether a program that gave no exit status was ended for the timeout with the end confirmed; unconfirmed, its effects are unknown. */
    async terminated(exitCode: number | null, valid: () => boolean) {
      if (ending === undefined || exitCode !== null) return false;
      if (!(await ending) || !valid() || lifetime.signal.aborted) throw new Error('BASH_EFFECTS_UNKNOWN');
      return true;
    },
  };
}

/** Existing owner only. The callback's cwd/env never crosses this authority boundary.
 * UTF-8 is intentionally fatal (Records default): arbitrary binary Bash is OPEN.
 */
export function boundBashTools(options: ReadBinding & { vm: GuestOwner }, valid: () => boolean, revoke: () => void, publishedCopies = new Set<string>()) {
  const bound = Object.freeze({ ...options.context });
  // Trusted host snapshot precedes any await. JSON cannot qualify a VM or
  // select policy. Host must select native-truncated output; no second truncator.
  const { reviewer, denied, copyAllowed, invalidate, uncertainEffect } = rolePolicy(options, bound.role, revoke);
  const copy = boundStreamCopyTools(options, valid, revoke, publishedCopies);
  // Builder-only, host-delivered holder; its CURRENT value is snapshotted per command (renewal reaches new commands only).
  const holder = bound.role === 'builder' ? options.credential : undefined;
  // Host snapshot before any await; tool JSON can never set it.
  const identity = commitIdentityEnv(options.commitIdentity);
  let latest: { reference: { workId: string; id: string }; bytes: number; callId: string } | undefined;
  let running = false;
  return async (context: ToolContext, call: BashCall, progress: (frame: BashProgress) => Promise<void>): Promise<ReadResult> => {
    const failure = (code: string): ReadResult => ({ status: 'failure', code });
    if (!valid() || Object.keys(bound).some(key => bound[key as keyof ToolContext] !== context[key as keyof ToolContext])) return failure('STALE_TOOL_CONTEXT');
    if (denied) return failure('BASH_ROLE_DENIED');
    if ('operation' in call) {
      if (
        !copyAllowed ||
        publishedCopies.size >= 32 ||
        running ||
        !latest ||
        latest.callId === call.callId ||
        latest.reference.id !== call.reference.id ||
        latest.reference.workId !== call.reference.workId
      )
        return failure('BASH_COPY_DENIED');
      const capture = latest;
      latest = undefined; // Spend synchronously before the FIRST await; no retry.
      running = true;
      try {
        return await copy(call.callId, capture);
      } finally {
        running = false;
      }
    }
    if (running) return failure('BASH_IN_PROGRESS');
    running = true;
    // Synchronous snapshot before the first await: this command and its subprocesses keep this value even if a renewal arrives meanwhile.
    const credential = holder?.current();
    latest = undefined; // Every new command invalidates its predecessor before effects.
    const lifetime = commandLifetime(options.signal);
    const deadline = commandDeadline(call.timeout, lifetime);
    let attempted = false;
    let output: Awaited<ReturnType<typeof options.records.openOutput>> | undefined;
    let completed = false;
    let sequence = 0;
    let bytes = 0;
    const emit = async (text: string) => {
      const filtered = Buffer.from(text);
      for (let offset = 0; offset < filtered.length; offset += 24576) {
        if (!valid()) throw new Error('STALE_TOOL_CONTEXT');
        const chunk = filtered.subarray(offset, offset + 24576);
        bytes += chunk.length;
        if (!Number.isSafeInteger(bytes) || !Number.isSafeInteger(sequence + 1)) throw new Error('BASH_PROGRESS_LIMIT');
        await progress({ context: bound, sequence: sequence++, bytes, data: chunk.toString('base64') });
      }
    };
    try {
      const { phaseId: _phase, ...captureContext } = bound;
      output = await options.records.openOutput({ ...captureContext, callId: call.callId });
      if (!valid()) throw new Error('STALE_TOOL_CONTEXT');
      const sink = output;
      attempted = true;
      // Gondolin merges env:{} with its VM default and omits an empty wire env;
      // the guest daemon may retain gEnv. Clear it at the fixed guest exec boundary.
      // Both guest executables are profile prerequisites, never host fallbacks.
      // A fixed, EXPORTED guest PATH (ticket 14 real run): with `env -i` bash only has an unexported default PATH, so child programs that
      // resolve executables from their environment (gh resolving git) found none. Never the host's PATH.
      const channel = options.guestConventions === 'ssh-channel';
      const argv = commandArgv(channel, reviewer, credential, identity, call.command);
      const process = options.vm.exec(argv, {
        stdout: 'pipe',
        stderr: 'pipe',
        signal: lifetime.signal,
        windowBytes: 65536,
        env: channel && credential !== undefined ? { GH_TOKEN: credential } : {},
        cwd: '/workspace',
        stdin: channel || credential === undefined ? '' : `${credential}\n`,
      });
      void process.result.catch(() => {});
      deadline.arm(process);
      // SDK's ordered output stream preserves stdout/stderr arrival order. Every
      // release awaits protected Records.write BEFORE awaited native capture admission.
      // Capture completion, not each progress frame, establishes synced evidence.
      await drainOutput(process, async chunk => {
        if (!valid() || lifetime.signal.aborted) throw new Error('BASH_ABORTED');
        for (let offset = 0; offset < chunk.data.length; offset += 65536) {
          await emit(await sink.write(chunk.data.subarray(offset, offset + 65536)));
        }
      });
      const result = await process.result;
      if (await deadline.terminated(result.exitCode, valid)) {
        // The partial output the filter still held back reaches the session, as at a normal exit.
        await emit((await output.finish()).tail);
        completed = true;
        return failure(bashTimeoutTerminated);
      }
      // v2 ticket 11: the channel dropped under a command that had started. The host records the effect as uncertain; when the adapter
      // ended the orphan, the session gets "indeterminate" and keeps this binding (nothing more can come from that command).
      if (result.channel !== undefined && valid() && !lifetime.signal.aborted) {
        await uncertainEffect?.({ tool: 'bash', callId: call.callId, description: call.command, outcome: result.channel });
        if (result.channel === 'orphan-ended' && valid() && !lifetime.signal.aborted) return failure(bashResultIndeterminate);
      }
      if (!valid() || lifetime.signal.aborted || !Number.isInteger(result.exitCode) || result.exitCode === null || result.exitCode < 0 || result.exitCode > 255)
        throw new Error('BASH_EFFECTS_UNKNOWN');
      deadline.disarm();
      const capture = await output.finish();
      await emit(capture.tail);
      if (!valid()) throw new Error('STALE_TOOL_CONTEXT');
      completed = true;
      latest = { reference: capture.reference, bytes: capture.bytes, callId: call.callId };
      return {
        status: 'success',
        format: 'text',
        reference: capture.reference,
        bytes: capture.bytes,
        encoding: 'base64',
        data: '',
        nextOffset: 0,
        exitCode: result.exitCode,
        progressFrames: sequence,
      };
    } catch {
      // Abort requests are NOT proof of physical cessation. Never retry or claim
      // known non-effect after transport/capture failure or null exit.
      invalidate();
      lifetime.abort();
      if (deadline.expired()) return failure('BASH_TIMEOUT_EFFECTS_UNKNOWN');
      return failure(attempted ? 'BASH_EFFECTS_OR_CAPTURE_UNKNOWN' : 'PROTECTED_BASH_UNAVAILABLE');
    } finally {
      running = false;
      deadline.disarm();
      lifetime.abort();
      if (output && !completed) {
        try {
          await output.abort();
        } catch {
          invalidate();
        }
      }
    }
  };
}
