import { randomUUID } from 'node:crypto';
import type { ControlStatus } from '../control/index.js';
import { connect, protocolVersion, type Envelope } from '../protocol/index.js';
import type { Observation } from './page.js';

/** The Painel's only way to the controller: it can send `inspect` and nothing else, which is what keeps it read-only. */
export interface ControllerClient {
  inspect(query: Envelope['payload'], runId: string | null): Promise<Envelope>;
}

export const queryDeadlineMs = 5000;

/** One `inspect` per connection to `<root>/run/control.sock`, closed at the deadline. */
export function controllerClient(endpoint: string): ControllerClient {
  return {
    async inspect(query, runId) {
      const channel = await connect(endpoint, 'local-operator');
      const deadline = setTimeout(() => channel.close(), queryDeadlineMs);
      const id = randomUUID();
      try {
        await channel.send({ protocol_version: protocolVersion, controller_run_id: runId, message_id: id, reply_to: null, kind: 'inspect', payload: query });
        for await (const response of channel.messages) {
          if (response.reply_to !== id || !response.controller_run_id) throw new Error('INVALID_RESPONSE');
          return response;
        }
        throw new Error('CONNECTION_LOST');
      } finally {
        clearTimeout(deadline);
        channel.close();
      }
    },
  };
}

/** The first step of every page load: `status` with no run id; the screen's own queries then carry `status.controller_run_id`. */
export async function observe(client: ControllerClient, observedAt: Date): Promise<Observation> {
  try {
    const response = await client.inspect({ kind: 'status' }, null);
    if (response.kind === 'view') return { state: 'available', status: response.payload as unknown as ControlStatus, observedAt };
  } catch {
    // Every failure to reach the controller is the same unavailable observation here.
  }
  return { state: 'unavailable', observedAt };
}
