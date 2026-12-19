import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openControl } from './flow-storage.js';
import type { AdapterExecutionPorts, Control, ListView, RuntimeInventory, WorkView } from '../../src/control/types.js';
import { githubDoubles, manualClock, remoteIssue, scope, type Remote } from './doubles.js';
import { recoveryDoubles, type RecoveryScript, updateHost, workerWritesSettled } from './recovery-doubles.js';
import { untilHolds } from '../runner/budget.js';
import type { WorkerSessionRef } from '../../src/workers/index.js';

// The flow harness of the recovery tests: real Control + Pi Durable/SQLite + Records + the Workers receipt facet; doubled Sandbox host, Builder,
// credentials and GitHub. In-process owners (no crash), so a test restarts the controller by halting it and starting it again on the same directory.

export async function harness(
  t: { after(fn: () => Promise<void>): void },
  options: { issues?: number[]; capacity?: number; recoveryLimit?: number; repositoryId?: number } = {},
) {
  const dir = await mkdtemp(join(tmpdir(), 'factory-recovery-flow-'));
  const remote: Remote = { pulls: {}, issues: (options.issues ?? [3]).map(number => remoteIssue(number)) };
  const github = githubDoubles(remote);
  let current:
    | {
        control: Control;
        stop: AbortController;
        running: Promise<{ kind: string }>;
        time: ReturnType<typeof manualClock>;
        doubles: ReturnType<typeof recoveryDoubles>;
      }
    | undefined;
  async function start(
    scripts: RecoveryScript[],
    inventory: 'empty' | RuntimeInventory = 'empty',
    extra: {
      observeStart?: boolean;
      observeSession?: boolean;
      leftSession?: WorkerSessionRef | null | 'hang';
      credentials?: Pick<AdapterExecutionPorts, 'builderCredential' | 'reviewerCredentials'>;
      /** The boots whose host stop never confirms cessation: those the nth start (1-based) of this run creates, `true` for every one. */
      stuckBoots?: true | readonly number[];
    } = {},
  ) {
    const { stuckBoots, ...doublesOptions } = extra;
    const doubles = recoveryDoubles(dir, scripts, { world: remote, capacity: options.capacity ?? 1, ...doublesOptions });
    if (stuckBoots) {
      const started = doubles.sandbox.start;
      let boots = 0;
      doubles.sandbox.start = async request => {
        const result = await started(request);
        if (result.status === 'success' && (stuckBoots === true || stuckBoots.includes(++boots)))
          updateHost(dir, state => state.stuck.push(result.boot));
        return result;
      };
    }
    const time = manualClock();
    const control = await openControl({
      storagePath: join(dir, 'control.sqlite'),
      runtimeInventory: inventory,
      execution: doubles.ports,
      access: {
        tracker: github.tracker,
        repository: github.repository,
        repositories: [{ ...scope, ...(options.recoveryLimit === undefined ? {} : { recoveryLimit: options.recoveryLimit }) }],
        sources: [{ tracker: 'github', repository: scope.repository, discover: true }],
      },
      polling: { intervalSeconds: 60, clock: time.clock },
    });
    const stop = new AbortController();
    current = { control, stop, running: control.run(stop.signal), time, doubles };
    await time.sleeping();
    return current;
  }
  async function halt() {
    if (current && !current.stop.signal.aborted) {
      current.stop.abort();
      return current.running;
    }
    return null;
  }
  // `after` hooks run in the order they were added: the directory goes only once the controller writing in it has stopped.
  t.after(async () => {
    await halt();
    await workerWritesSettled(dir);
    await rm(dir, { recursive: true, force: true });
  });
  const work = async (number = 3) =>
    ((await current!.control.inspect({ kind: 'list' })) as ListView).works.find(item => item.ticket.number === number) as WorkView;
  const until = async (predicate: () => Promise<boolean> | boolean, label: string) => {
    await untilHolds(
      label,
      async () => {
        if (await predicate()) return true;
        if (current!.time.isSleeping()) current!.time.advance();
        return false;
      },
      5,
    );
  };
  const rounds = async (n: number) => {
    for (let i = 0; i < n; i++) {
      current!.time.advance();
      await current!.time.sleeping();
    }
  };
  return { dir, remote, start, halt, work, until, rounds, current: () => current! };
}
export const idle = (h: Awaited<ReturnType<typeof harness>>, count: number) =>
  h.until(async () => h.current().doubles.calls('activate').length === count && (await h.work()).execution?.slot.held === false, `${count} activations ended`);
