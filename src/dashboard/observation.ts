import type { ControlStatus } from '../control/index.js';
import type { Envelope } from '../protocol/index.js';
import { html, type Html } from './html.js';
import type { Observation } from './page.js';

/** The Painel's only way to the controller: it can send `inspect` and nothing else, which is what keeps it read-only. */
export interface ControllerClient {
  /** Rejects with a `ControllerError` when the controller gives no answer. */
  inspect(query: Envelope['payload'], runId: string | null): Promise<Envelope>;
}

/** Why the controller gave no usable answer: not reachable (or past the deadline), closed without one, or restarted mid-cycle. */
export class ControllerError extends Error {
  constructor(readonly state: 'unavailable' | 'incompatible' | 'stale') {
    super(state);
  }
}

export interface CycleScreen {
  /** Whether this screen's content is the one kept to show, dimmed, while the controller is out (the home list). */
  remember: boolean;
  render(status: ControlStatus, inspect: (query: Envelope['payload']) => Promise<Envelope>): Promise<Html>;
}

async function query(client: ControllerClient, payload: Envelope['payload'], runId: string | null) {
  const response = await client.inspect(payload, runId);
  if (response.kind === 'error' && response.payload.code === 'STALE_CONTROLLER') throw new ControllerError('stale');
  return response;
}

async function attempt(client: ControllerClient, screen: CycleScreen) {
  const response = await query(client, { kind: 'status' }, null);
  if (response.kind !== 'view') throw new ControllerError('incompatible');
  const status = response.payload as unknown as ControlStatus;
  // Only content drawn from views is worth keeping: a refusal shown now is never the last observation.
  let good = true;
  const content = await screen.render(status, async payload => {
    const answer = await query(client, payload, status.controller_run_id);
    if (answer.kind !== 'view') good = false;
    return answer;
  });
  return { status, content, good };
}

/** One cycle from `status`, redone once from `status` when the controller restarted under it. */
async function settled(client: ControllerClient, screen: CycleScreen) {
  try {
    return { ...(await attempt(client, screen)), stale: false };
  } catch (error) {
    if (!(error instanceof ControllerError && error.state === 'stale')) throw error;
    return { ...(await attempt(client, screen)), stale: true };
  }
}

type Cycle = { observation: Observation; content: Html };

/**
 * The page-load cycle with the Painel's only memory, two fixed positions: the last good `status` and the last good home content.
 * Each change of the controller's state writes one `log` line; a cycle that changes nothing writes none.
 */
export function observer(log: (entry: Record<string, unknown>) => void) {
  let state: string | undefined;
  let since = new Date(0);
  let last: { status: ControlStatus; observedAt: Date } | undefined;
  let home = html``;
  let restartedAt: Date | undefined;
  const enter = (next: string, at: Date) => {
    if (next !== state) log({ event: 'controller', state: next, at: at.toISOString() });
  };
  const answered = (observedAt: Date, screen: CycleScreen, { status, content, good, stale }: Awaited<ReturnType<typeof settled>>): Cycle => {
    // A restart is its own transition, also when it ends an unavailability: one line, not two.
    const restarted = stale || (last !== undefined && last.status.controller_run_id !== status.controller_run_id);
    if (restarted) restartedAt = observedAt;
    enter(restarted ? 'restarted' : 'available', observedAt);
    state = 'available';
    last = { status, observedAt };
    if (screen.remember && good) home = content;
    return { observation: { state: 'available', status, observedAt, ...(restartedAt ? { restartedAt } : {}) }, content };
  };
  const unanswered = (observedAt: Date, screen: CycleScreen, error: unknown): Cycle => {
    if (!(error instanceof ControllerError)) throw error;
    // A controller that restarts again within one cycle is not settled enough to answer: the same as unreachable.
    const next = error.state === 'incompatible' ? 'incompatible' : 'unavailable';
    if (state === undefined || state === 'available') since = observedAt;
    enter(next, observedAt);
    state = next;
    return { observation: { state: next, observedAt, since, ...(last ? { last } : {}) }, content: screen.remember && last ? home : html`` };
  };
  return (client: ControllerClient, observedAt: Date, screen: CycleScreen): Promise<Cycle> =>
    settled(client, screen).then(
      result => answered(observedAt, screen, result),
      error => unanswered(observedAt, screen, error),
    );
}
