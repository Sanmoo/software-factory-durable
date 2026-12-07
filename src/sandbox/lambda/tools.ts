import { randomUUID } from 'node:crypto';
import { effectDescriptionLimit, effectTextWithheld, type ChannelDropOutcome } from '../../contracts/index.js';
import type { BootRef } from '../lifecycle.js';
import type { EnvironmentRef } from '../prepare.js';
import { serveReadTools } from '../read-tools.js';
import { adapterToolBoundaries, contextSchema, type GuestOwner, type QualifiedProfileOrigin, type ReadBinding, type ToolContext } from '../tool-binding.js';
import {
  defaultLambdaObservationTimer,
  observeLambdaBoot,
  openLambdaBootChannel,
  readLambdaBoot,
  readLambdaChannelReport,
  recordLambdaChannelEntry,
  type LambdaBootDependencies,
  type LambdaChannelEntry,
  type LambdaObservation,
} from './boot.js';
import type { GuestExecRequest, GuestExecResult, GuestUser, LambdaChannel } from './transport.js';

/**
 * v2 ticket 05 (V2-02 Executar ferramenta, V2-20, V2-23, V2-24, V2-26): the role tools of the MVP over a Lambda boot. Nothing of the
 * tool contract is forked: the same owner transport (`serveReadTools`), the same guest programs and the same result codes run, with the
 * boot's SSH channel standing as the guest (`GuestOwner`).
 *
 * Authenticating the tunnel authorizes nothing. Each invocation is bound by the HOST to one role on one boot, and the role decides two
 * independent layers: the tools the binding accepts (reviewers: `read` and `bash`) and the guest Unix user its programs run as (`reviewer`:
 * owns nothing, no `docker` group, no forwarding). A context of another invocation, Work, environment or boot is refused.
 *
 * Residual risk, documented: the `reviewer` user can reach the guest's local ports over loopback (the hook agent on 9000, `sshd`,
 * the WebSocket listener, anything a container publishes) and the network of the Sandbox, because its `bash` is an ordinary command of that
 * user. It cannot write, use Docker or reach a credential; it can read whatever the user can read, the Builder's output copies included. */
export const lambdaToolOrigin: QualifiedProfileOrigin = adapterToolBoundaries.lambda.profileOrigin;
/** The guest Unix user of a role. Reviewers of either kind share the one read-only user. */
export const guestUserOfRole = (role: ToolContext['role']): GuestUser => (role === 'builder' ? 'builder' : 'reviewer');

const quote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;
/** Where a tool call registers its process in the guest (v2 ticket 11). `call` is a host-generated UUID: nothing in the guest can guess it. */
export const callMarker = (call: string) => `/tmp/factory-call-${call}`;
/**
 * The bash text of one tool program: the fixed argument vector of the tool backends, every word single-quoted. It carries no secret.
 *
 * `call` (v2 ticket 11): the program first writes its own PID to the call's marker. `sshd` runs each command as the leader of a new
 * session, and `exec` keeps that PID, so the PID is the process GROUP of everything the call starts; it is what `endCallProgram` kills
 * after a reconnection. Observed with OpenSSH 10.2 and bash 5.3 in a local container on 2026-11-22.
 */
export const toolScript = (argv: readonly string[], cwd = '/', call?: string) =>
  `${call === undefined ? '' : `echo $$ > ${quote(callMarker(call))} && `}cd ${quote(cwd)} && exec ${argv.map(quote).join(' ')}`;
/**
 * v2 ticket 11 (V2-21): ends the process group of a call whose connection dropped, over a NEW connection as the same guest user (the
 * proof showed a closed connection does not end the process). The group gets TERM, up to two seconds to stop, then KILL; a process the
 * call isolated with `setsid` left the group and is not ended. Prints `call-ended`, or `call-not-started` when the call never
 * registered; exit 5 (`call-alive`) when a member of the group still runs after the kill, exit 6 when the marker holds no usable PID.
 * It reads nothing the orphan wrote: there is no reattachment to its output.
 *
 * "Still runs" is read from `/proc`, never from `kill -0`. When the connection drops, the `sshd` session process ends and the orphan is
 * adopted by PID 1 of the guest. The Factory agent, the guest's init, reaps it, but a guest whose PID 1 reaps nothing keeps the killed
 * members as zombies for the rest of the boot, and a signal to a zombie succeeds. A zombie runs nothing and holds nothing, so only
 * members in another state count, in either guest. `kill -0` remains the fallback of a guest without `/proc`.
 */
export const endCallProgram = (call: string): GuestExecRequest => ({
  program: 'end-call',
  script: [
    `marker=${quote(callMarker(call))}`,
    'pid=$(cat "$marker" 2>/dev/null) || { echo call-not-started; exit 0; }',
    'case "$pid" in \'\'|*[!0-9]*) exit 6;; esac',
    '[ "$pid" -gt 1 ] || exit 6',
    'alive() {',
    '  [ -r /proc/self/stat ] || { kill -0 -- "-$pid" 2>/dev/null || kill -0 "$pid" 2>/dev/null; return; }',
    '  local file line',
    '  for file in /proc/[0-9]*/stat; do',
    '    { IFS= read -r line < "$file"; } 2>/dev/null || continue',
    // After the command name (which may itself hold spaces and parentheses): state, parent, process group.
    '    set -- ${line##*) }',
    '    { [ "$3" = "$pid" ] || [ "$file" = "/proc/$pid/stat" ]; } && [ "$1" != Z ] && [ "$1" != X ] && return 0',
    '  done',
    '  return 1',
    '}',
    'kill -TERM -- "-$pid" 2>/dev/null || kill -TERM "$pid" 2>/dev/null || true',
    'for attempt in 1 2; do alive || break; sleep 1; done',
    'kill -KILL -- "-$pid" 2>/dev/null || kill -KILL "$pid" 2>/dev/null || true',
    'for attempt in 1 2 3 4 5; do alive || break; sleep 1; done',
    'if alive; then echo call-alive; exit 5; fi',
    'rm -f "$marker"',
    'echo call-ended',
  ].join('\n'),
});
/** The one-line answer of `endCallProgram`, when it is one of its own fixed words (nothing else of a guest's output is ever recorded). */
export const endCallOutcome = (stdout: string): string | undefined => /^call-[a-z-]{1,40}$/.exec(stdout.split('\n', 1)[0] ?? '')?.[0];

/** Reconnection of a dropped channel with the environment alive (V2-21): bounded, then the boot serves no more calls. Never a loop. */
export const lambdaReconnect = Object.freeze({ attempts: 5, intervalSeconds: 5 });
/**
 * What the tool owner of a boot gives each call to recover from a dropped channel. `condition` is the SERVICE's answer about the
 * environment (`unknown`: it could not be read, which is never taken as an end); `exhausted` latches once reconnection reached its limit.
 */
export type ChannelRecovery = {
  condition(): Promise<'active' | 'ended' | 'unknown'>;
  sleep(milliseconds: number): Promise<void>;
  exhausted(): boolean;
  exhaust(attempts: number): Promise<void>;
  /** Diagnostics only: one record per recovery step (what the service said, what was run over the new connection and how it ended). */
  attempted?(step: RecoveryStep): Promise<void>;
};
/** One step of a recovery, as recorded in the boot's `channel.jsonl`. It carries no output of a tool and no connection detail. */
export type RecoveryStep = Omit<Extract<LambdaChannelEntry, { kind: 'recovery' }>, 'kind' | 'at'>;
/** How a program run for a recovery ended. Only `end-call` has an `outcome`: a tool's own output is never part of a record. */
const stepEnd = (action: 'end-call' | 'rerun', result: GuestExecResult): Pick<RecoveryStep, 'action' | 'status' | 'code' | 'exitCode' | 'outcome'> => {
  const outcome = action === 'end-call' && result.status === 'exited' ? endCallOutcome(result.stdout) : undefined;
  return {
    action,
    status: result.status,
    ...(result.status === 'refused' ? { code: result.code } : {}),
    ...(result.status === 'exited' ? { exitCode: result.exitCode } : {}),
    ...(outcome === undefined ? {} : { outcome }),
  };
};
/** A record that cannot be written changes nothing of the recovery it describes. */
const noted = (recovery: ChannelRecovery | undefined, step: RecoveryStep) => recovery?.attempted?.(step).catch(() => {}) ?? Promise.resolve();
type Dropped = { status: 'dropped'; outcome: ChannelDropOutcome; /** Whether the program can have started in the guest. */ started: boolean };

/**
 * A call whose connection dropped, or could not be opened, with the host not having interrupted it. The service is consulted first:
 * an ended environment is not reconnected to (its path is the end of the activation). With the environment alive, a call that never
 * started is simply run again; one that started has its process group ended over a new connection and is reported as dropped.
 */
async function recovered(
  first: GuestExecResult,
  run: () => Promise<GuestExecResult>,
  channel: LambdaChannel,
  call: string,
  signal: AbortSignal,
  recovery: ChannelRecovery,
): Promise<GuestExecResult | Dropped> {
  const down = (result: GuestExecResult) => result.status === 'lost' || (result.status === 'refused' && result.code === 'UNREACHABLE');
  if (!down(first) || signal.aborted) return first;
  let started = first.status === 'lost';
  if (recovery.exhausted()) return { status: 'dropped', outcome: 'channel-unrecoverable', started };
  for (let attempt = 1; attempt <= lambdaReconnect.attempts; attempt += 1) {
    const condition = await recovery.condition();
    if (signal.aborted) return { status: 'lost' };
    if (condition === 'active' && started) {
      const ended = await channel.exec(endCallProgram(call));
      await noted(recovery, { cause: 'drop', call, attempt, condition, ...stepEnd('end-call', ended) });
      if (ended.status === 'closed') return ended;
      if (ended.status === 'exited' && ended.exitCode === 0) return { status: 'dropped', outcome: 'orphan-ended', started };
    } else if (condition === 'active') {
      const again = await run();
      await noted(recovery, { cause: 'drop', call, attempt, condition, ...stepEnd('rerun', again) });
      if (!down(again)) return again;
      started ||= again.status === 'lost';
    } else {
      await noted(recovery, { cause: 'drop', call, attempt, condition });
      if (condition === 'ended') return { status: 'dropped', outcome: 'environment-ended', started };
    }
    if (attempt < lambdaReconnect.attempts) await recovery.sleep(lambdaReconnect.intervalSeconds * 1000);
  }
  await recovery.exhaust(lambdaReconnect.attempts);
  return { status: 'dropped', outcome: 'channel-unrecoverable', started };
}

/** Whole input of one program. The channel delivers stdin in one piece, so a streamed source is gathered first, up to this bound. */
const stdinLimit = 64 * 1024 * 1024;
async function gather(stdin: string | AsyncIterable<Buffer> | undefined): Promise<Buffer> {
  if (stdin === undefined || typeof stdin === 'string') return Buffer.from(stdin ?? '', 'utf8');
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of stdin) {
    bytes += chunk.length;
    if (bytes > stdinLimit) throw new Error('TOOL_INPUT_TOO_LARGE');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/**
 * What a channel outcome means to the tool backends. ONLY an exit status of the program is a result; a connection that was refused, lost
 * or closed gives none, and the backends then answer with their own "effects unknown" codes, as for an exec that did not settle.
 * A drop under a program that STARTED carries how the adapter left it (v2 ticket 11): the backends report the uncertain effect and, when
 * the orphan was ended, answer "indeterminate" instead of ending the invocation.
 */
const settled = (outcome: GuestExecResult | Dropped): { exitCode: number | null; channel?: ChannelDropOutcome } =>
  outcome.status === 'dropped'
    ? { exitCode: null, ...(outcome.started ? { channel: outcome.outcome } : {}) }
    : { exitCode: outcome.status === 'exited' ? outcome.exitCode : null };

/**
 * The boot's channel as the exec boundary of the tool backends. One program per connection, as the bound Unix user of `channel`. `env`
 * travels as the program's explicit process environment (the only place a secret is put), stdout is streamed as it arrives and stderr is
 * given once at the end (Bash merges it in the guest instead). `signal` closes the connection; that is not proof the program stopped.
 * With `recovery`, a connection that drops without the host having closed it is recovered (`recovered`); without it, as in ticket 05.
 * `gone` (v2 ticket 10, V2-15) aborts once the service confirmed the end of the environment: the call in flight has its connection closed
 * and answers `environment-ended`, and a later call is answered the same way without anything being sent.
 * `interrupts` (v2 ticket 09, V2-13) registers each call in flight so the adapter can interrupt it when half the rotation margin of
 * the boot is left: its connection is closed, its process group is ended over a new connection (a closed connection does not end the
 * program) and the call answers as one whose result is not known (`orphan-ended`: "indeterminate", the invocation goes on).
 * `terminate` (a command that outlived its timeout) ends the call the same way and confirms it when `end-call` answered `call-ended`.
 */
export function lambdaGuestOwner(channel: LambdaChannel, recovery?: ChannelRecovery, gone?: AbortSignal, interrupts?: Set<() => void>): GuestOwner {
  return {
    exec(argv, options) {
      const pending: Buffer[] = [];
      let wake: (() => void) | null = null;
      let finished = false;
      const cut = new AbortController();
      // Why the adapter cut the call, and whether end-call then confirmed the end of its group.
      let cause: 'interrupt' | 'timeout' = 'interrupt';
      let groupEnded = false;
      const outcome = (async (): Promise<GuestExecResult | Dropped> => {
        const stdin = await gather(options.stdin);
        if (options.signal.aborted) return { status: 'lost' };
        if (gone?.aborted) return { status: 'dropped', outcome: 'environment-ended', started: false };
        const call = randomUUID();
        const interrupt = () => cut.abort();
        const signal = AbortSignal.any([options.signal, cut.signal, ...(gone ? [gone] : [])]);
        const run = () =>
          channel.exec(
            { program: 'tool', script: toolScript(argv, options.cwd, call), environment: options.env ?? {}, ...(stdin.length > 0 ? { stdin } : {}) },
            {
              signal,
              onData: data => {
                pending.push(data);
                wake?.();
              },
            },
          );
        interrupts?.add(interrupt);
        let first: GuestExecResult;
        try {
          first = await run();
        } finally {
          interrupts?.delete(interrupt);
        }
        // v2 ticket 09: interrupted by the adapter (not by the host of the invocation, not by the end of the environment), or ended for
        // its timeout. Nothing is reconnected for it: its process group is ended and the call has no result. It may have started; it is
        // never "not executed".
        if (cut.signal.aborted && !options.signal.aborted && !gone?.aborted && first.status !== 'exited') {
          const ended = await channel.exec(endCallProgram(call));
          await noted(recovery, { cause, call, attempt: 1, ...stepEnd('end-call', ended) });
          groupEnded = ended.status === 'exited' && ended.exitCode === 0;
          return { status: 'dropped', outcome: groupEnded ? 'orphan-ended' : 'channel-unrecoverable', started: true };
        }
        const outcome = recovery && !gone?.aborted ? await recovered(first, run, channel, call, options.signal, recovery) : first;
        // The environment ended under this call: whatever the connection reported, the program may have started and has no result.
        if (gone?.aborted && !options.signal.aborted && outcome.status !== 'exited' && outcome.status !== 'dropped') {
          return { status: 'dropped', outcome: 'environment-ended', started: first.status !== 'refused' };
        }
        return outcome;
      })()
        .catch((): GuestExecResult => ({ status: 'lost' }))
        .finally(() => {
          finished = true;
          wake?.();
        });
      // shortcut: the channel reports the end of a command only when the connection closes, so a background process that kept the capture
      // descriptors makes the result wait for it; only the guest program can report the main process's exit. Upgrade here when a background
      // command must return at the main process on this adapter.
      return {
        async terminate() {
          cause = 'timeout';
          cut.abort();
          await outcome;
          return groupEnded;
        },
        result: outcome.then(settled),
        async *output() {
          for (;;) {
            while (pending.length > 0) yield { stream: 'stdout' as const, data: pending.shift()! };
            if (finished) break;
            await new Promise<void>(resolve => {
              wake = resolve;
            });
            wake = null;
          }
          const end = await outcome;
          if (options.stderr === 'pipe' && end.status === 'exited' && end.stderr.length > 0)
            yield { stream: 'stderr' as const, data: Buffer.from(end.stderr, 'utf8') };
        },
      };
    },
  };
}

/** What the host states for one invocation. The adapter's qualification and guest conventions are the adapter's, never the caller's. */
export type LambdaToolBinding = Omit<ReadBinding, 'profileOrigin' | 'guestConventions' | 'uncertainEffect'>;
export type LambdaTools = {
  /**
   * Binds one invocation to its role on THIS boot and serves its tools on `endpoint` (the worker's `connectReadTools` side is unchanged).
   * Refused: a context of another Work, environment or boot, and an invocation this boot already bound.
   */
  bind(binding: LambdaToolBinding): Promise<
    | { status: 'bound'; endpoint: string; close(): Promise<void> }
    | {
        status: 'refused';
        /** `CHANNEL_UNRECOVERABLE` (v2 ticket 11): reconnection reached its limit on this boot; it serves no more calls. */
        /** `ENVIRONMENT_ENDED` (v2 ticket 10): the service confirmed the end of this boot's environment; nothing is bound to it any more. */
        code: 'STALE_TOOL_CONTEXT' | 'TOOL_BINDING_INVALID' | 'CHANNEL_UNRECOVERABLE' | 'ENVIRONMENT_ENDED';
      }
  >;
  /**
   * v2 ticket 09 (V2-13): interrupts the calls in flight of one invocation (half the rotation margin of the boot is left and its call
   * has not returned). Returns how many were interrupted. The binding stays: the invocation goes on and reads that the result of the
   * call is not known.
   */
  interruptCalls(invocationId: string): number;
  /** Ends every binding and closes the boot's connections. It does not stop the boot. */
  close(): Promise<void>;
};

/** v2 ticket 10: what the service said when it confirmed the end of a boot's environment (the reason is the service's own text). */
export type LambdaEnvironmentEnd = { reason: string | null; terminatedAt: string | null };

/**
 * The tool owner of one ACTIVE Lambda boot, for the host process that launches its workers (ticket 06). Opened from the boot's record, so
 * it does not depend on the process that started the boot.
 *
 * v2 ticket 10 (V2-15): while it serves, it WATCHES the environment: one read of the service per observation interval of the profile
 * (kept in the boot's record), whether or not a call is in flight. It watches the environment, never the work: a long command or a
 * silent agent ends nothing, and a read that fails or shows an in-between state is "unknown", after which the watch simply goes on.
 * Confirmed cessation (by the watch, or by a dropped call's own query) is latched: the calls in flight are cancelled and answered
 * `SANDBOX_ENVIRONMENT_ENDED`, every later call and binding is denied without touching the channel, nothing is ever reconnected, and
 * `environmentEnded` is told once the cancelled calls have answered (the owner then ends the workers; Control ends the activation).
 */
export async function serveLambdaTools(
  dependencies: LambdaBootDependencies,
  { environment, boot }: { environment: EnvironmentRef; boot: BootRef },
  { environmentEnded }: { environmentEnded?: (observed: LambdaEnvironmentEnd) => void } = {},
): Promise<{ status: 'serving'; tools: LambdaTools } | { status: 'unavailable'; code: string }> {
  const { adapter } = dependencies;
  const record = await readLambdaBoot(dependencies.root, environment, boot, adapter);
  if (!record) return { status: 'unavailable', code: 'BOOT_NOT_FOUND' };
  const channels = new Map<GuestUser, LambdaChannel>();
  for (const user of ['builder', 'reviewer'] as const) {
    const opened = await openLambdaBootChannel(dependencies, { environment, boot, user });
    if (opened.status !== 'open') {
      for (const channel of channels.values()) channel.close();
      return { status: 'unavailable', code: opened.code };
    }
    channels.set(user, opened.channel);
  }
  const owners: { close(): Promise<void>; idle(): Promise<void> }[] = [];
  // Once-only claim of an invocation, never released: an uncertain binding must not invite a replacement under the same identity.
  const invocations = new Set<string>();
  // v2 ticket 09: the calls in flight of each bound invocation.
  const inFlight = new Map<string, Set<() => void>>();
  let closing: Promise<void> | undefined;
  // v2 ticket 11: the service's word on the environment, the wait between attempts on the boot's clock, and the latch of the limit.
  let exhausted = (await readLambdaChannelReport(dependencies.root, environment, boot, adapter)).unrecoverable !== null;
  // v2 ticket 10: the latch of the confirmed cessation, and the life of the watch.
  const gone = new AbortController();
  const watching = new AbortController();
  let ending: Promise<void> | undefined;
  const end = (observed: LambdaObservation) =>
    (ending ??= (async () => {
      // Synchronously, before anything else can run: no new call or binding from here on, and the connections in flight are closed.
      gone.abort();
      watching.abort();
      // The cancelled calls answer (and record their uncertain effect) before anyone ends the workers that made them.
      await Promise.allSettled(owners.map(owner => owner.idle()));
      for (const channel of channels.values()) channel.close();
      try {
        environmentEnded?.({ reason: observed.lifecycle?.stateReason ?? null, terminatedAt: observed.lifecycle?.terminatedAt ?? null });
      } catch {
        /* The latch stands whatever the listener does. */
      }
    })());
  /** The service's word on the environment. `observeLambdaBoot` records a death nobody asked for as the boot's end, with its reason. */
  const condition = async (): Promise<'active' | 'ended' | 'unknown'> => {
    if (gone.signal.aborted) return 'ended';
    const observed = await observeLambdaBoot(dependencies, { environment, boot }).catch(() => null);
    if (observed?.condition === 'stopped') {
      void end(observed);
      return 'ended';
    }
    return observed?.condition === 'active' ? 'active' : 'unknown';
  };
  if (record.observationIntervalSeconds !== undefined) {
    const milliseconds = record.observationIntervalSeconds * 1000;
    const timer = dependencies.observationTimer ?? defaultLambdaObservationTimer;
    void (async () => {
      while (!watching.signal.aborted) {
        await timer(milliseconds, watching.signal);
        if (watching.signal.aborted) return;
        // `unknown` is never cessation: the next interval asks again.
        await condition();
      }
    })().catch(() => {});
  }
  const recovery: ChannelRecovery = {
    condition,
    sleep: milliseconds => dependencies.clock.sleep(milliseconds),
    exhausted: () => exhausted,
    async exhaust(attempts) {
      if (exhausted) return;
      exhausted = true;
      await recordLambdaChannelEntry(
        dependencies.root,
        environment,
        boot,
        { kind: 'unrecoverable', at: new Date(dependencies.clock.now()).toISOString(), attempts },
        adapter,
      );
    },
    attempted: step =>
      recordLambdaChannelEntry(
        dependencies.root,
        environment,
        boot,
        { kind: 'recovery', at: new Date(dependencies.clock.now()).toISOString(), ...step },
        adapter,
      ),
  };
  return {
    status: 'serving',
    tools: {
      async bind(binding) {
        const context = contextSchema.safeParse(binding.context);
        if (gone.signal.aborted) return { status: 'refused', code: 'ENVIRONMENT_ENDED' };
        if (exhausted) return { status: 'refused', code: 'CHANNEL_UNRECOVERABLE' };
        if (
          closing ||
          binding.signal.aborted ||
          !context.success ||
          context.data.workId !== record.workId ||
          context.data.environmentRef !== environment ||
          context.data.bootRef !== boot ||
          invocations.has(context.data.invocationId)
        )
          return { status: 'refused', code: 'STALE_TOOL_CONTEXT' };
        invocations.add(context.data.invocationId);
        // The role the host bound picks the guest user; no call, tunnel or guest answer can change it afterwards.
        const calls = new Set<() => void>();
        inFlight.set(context.data.invocationId, calls);
        const vm = lambdaGuestOwner(channels.get(guestUserOfRole(context.data.role))!, recovery, gone.signal, calls);
        const { executionId, invocationId, role } = context.data;
        // Written on the host before the call answers: the record does not depend on the session, the worker or this process surviving.
        // MVP §12.2: the text of the call (a Bash command, a path) passes the Records secret filter of this binding BEFORE it is written to
        // the boot's host file, from where Control copies it into the Work document and a substitute's prompt. A filter that cannot be
        // applied never releases the raw text: the effect is still recorded, with its text withheld.
        const described = (text: string) => {
          try {
            return binding.records.filterText(text).slice(0, effectDescriptionLimit);
          } catch {
            return effectTextWithheld;
          }
        };
        const uncertainEffect: ReadBinding['uncertainEffect'] = effect =>
          recordLambdaChannelEntry(
            dependencies.root,
            environment,
            boot,
            {
              kind: 'effect',
              at: new Date(dependencies.clock.now()).toISOString(),
              executionId,
              invocationId,
              role,
              ...effect,
              description: described(effect.description),
            },
            adapter,
          );
        let owner: Awaited<ReturnType<typeof serveReadTools>>;
        try {
          owner = await serveReadTools({
            ...binding,
            context: context.data,
            vm,
            profileOrigin: adapterToolBoundaries[adapter].profileOrigin,
            guestConventions: adapterToolBoundaries[adapter].guestConventions,
            uncertainEffect,
            environmentEnded: () => gone.signal.aborted,
          });
        } catch {
          return { status: 'refused', code: 'TOOL_BINDING_INVALID' };
        }
        if (closing) {
          await owner.close();
          return { status: 'refused', code: 'STALE_TOOL_CONTEXT' };
        }
        owners.push(owner);
        return { status: 'bound', endpoint: owner.endpoint, close: owner.close };
      },
      interruptCalls(invocationId) {
        const calls = [...(inFlight.get(invocationId) ?? [])];
        for (const interrupt of calls) interrupt();
        return calls.length;
      },
      close() {
        watching.abort();
        return (closing ??= Promise.allSettled(owners.map(owner => owner.close())).then(() => {
          for (const channel of channels.values()) channel.close();
        }));
      },
    },
  };
}
