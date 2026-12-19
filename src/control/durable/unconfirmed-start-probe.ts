import { readWork, type WorkRecord } from './work-record.js';
import { reconcileExecution } from './recovery.js';
import { isUnconfirmedStart } from '../rules/recovery.js';
import type { AdapterExecutionPorts, PollingClock } from '../types.js';
import type { Session } from './store.js';

/** The period of the probe of an Unconfirmed start while one of its Holds exists: 5 minutes. */
const probeIntervalMs = 5 * 60 * 1000;

/**
 * The periodic probe of Unconfirmed starts, in the existing owner loop (no daemon): every 5 minutes of this controller run, when a
 * Work holds an Execution under an Unconfirmed start Hold, the Sandbox module's reconciliation port runs in probe mode for the adapter
 * of that Hold. Only when the adapter's own inventory proves the Sandbox absent does the same reconciliation the controller start runs
 * settle the held Execution. A probe that cannot answer leaves the Hold intact for the next probe; without an Unconfirmed start Hold no
 * inventory call is made at all.
 */
export function createUnconfirmedStartProbe(deps: {
  session: Session;
  /** The live execution ports, read on every pass: a definition applied meanwhile replaces the reconciliation port. */
  ports(): AdapterExecutionPorts | undefined;
  controllerRunId: string;
  readWorks(): Promise<WorkRecord[]>;
  live(executionId: string): boolean;
  clock: PollingClock;
  stopped(): boolean;
}) {
  let nextProbeAt = deps.clock.monotonic() + probeIntervalMs;
  const isHeld = (work: WorkRecord) => {
    const execution = work.execution;
    return Boolean(
      execution &&
      execution.state === 'held' &&
      isUnconfirmedStart(execution.held?.code) &&
      execution.adapter !== undefined &&
      !deps.live(execution.executionId),
    );
  };
  const byAdapter = (held: readonly WorkRecord[]) => {
    const grouped = new Map<string, WorkRecord[]>();
    for (const work of held) {
      const adapter = work.execution!.adapter!;
      grouped.set(adapter, [...(grouped.get(adapter) ?? []), work]);
    }
    return grouped;
  };
  /**
   * The same reconciliation the controller start runs, only for the Works whose unanswered start the adapter closed: a Work whose
   * start record was not closed keeps its Hold and is probed again.
   */
  async function settleClosed(ports: AdapterExecutionPorts, adapter: string, workIds: readonly string[]) {
    for (const workId of workIds) {
      if (deps.stopped()) return;
      const work = await readWork(deps.session, workId);
      if (!work || !isHeld(work) || work.execution?.adapter !== adapter) continue;
      await reconcileExecution({ session: deps.session, ports, controllerRunId: deps.controllerRunId, inventory: 'empty' }, work, 'probe').catch(() => {
        // The Hold stays and the next probe tries again: the adapter already closed the unanswered start.
      });
    }
  }
  async function probeAdapter(
    ports: AdapterExecutionPorts,
    reconcile: NonNullable<AdapterExecutionPorts['reconcile']>,
    adapter: string,
    works: readonly WorkRecord[],
  ) {
    if (deps.stopped()) return;
    let answer;
    try {
      answer = await reconcile({ adapter, workIds: works.map(work => work.work_id) });
    } catch {
      // The probe could not ask the adapter: the Hold stays intact and the next probe asks again.
      return;
    }
    if (answer.status !== 'probed' || !answer.proven) return;
    const requested = new Set(works.map(work => work.work_id));
    await settleClosed(
      ports,
      adapter,
      [...new Set(answer.closed.map(start => start.workId))].filter(workId => requested.has(workId)),
    );
  }
  async function probeDue() {
    const ports = deps.ports();
    const reconcile = ports?.reconcile;
    if (!ports || !reconcile) return;
    const held = (await deps.readWorks()).filter(isHeld);
    // Without an Unconfirmed start Hold there is no inventory call at all.
    if (held.length === 0) return;
    for (const [adapter, works] of byAdapter(held)) await probeAdapter(ports, reconcile, adapter, works);
  }
  return {
    /** One pass of the owner loop: does nothing until the next 5-minute probe is due. */
    async pass(): Promise<void> {
      const now = deps.clock.monotonic();
      if (now < nextProbeAt) return;
      nextProbeAt = now + probeIntervalMs;
      await probeDue();
    },
  };
}
