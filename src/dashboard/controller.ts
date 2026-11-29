import { randomUUID } from 'node:crypto';
import { connect, protocolVersion } from '../protocol/index.js';
import { ControllerError, type ControllerClient } from './observation.js';

export const queryDeadlineMs = 5000;
/** Calls `expire` once the query's deadline passes; the returned function cancels it. */
export type Deadline = (expire: () => void) => () => void;
const fiveSeconds: Deadline = expire => {
  const timer = setTimeout(expire, queryDeadlineMs);
  return () => clearTimeout(timer);
};

/**
 * One `inspect` per connection to `<root>/run/control.sock`, closed at the deadline. A socket that cannot be reached and a
 * deadline that fires are `unavailable`; a channel that closes or answers out of protocol is `incompatible`.
 */
export function controllerClient(endpoint: string, deadline: Deadline = fiveSeconds): ControllerClient {
  return {
    async inspect(query, runId) {
      const channel = await connect(endpoint, 'local-operator').catch(() => {
        throw new ControllerError('unavailable');
      });
      let expired = false;
      const cancel = deadline(() => {
        expired = true;
        channel.close();
      });
      const id = randomUUID();
      try {
        await channel.send({ protocol_version: protocolVersion, controller_run_id: runId, message_id: id, reply_to: null, kind: 'inspect', payload: query });
        for await (const response of channel.messages) {
          if (response.reply_to !== id || !response.controller_run_id) break;
          return response;
        }
        throw new Error('closed without an answer');
      } catch {
        // The deadline closes the channel too, so only the flag tells it apart from a controller that hung up.
        throw new ControllerError(expired ? 'unavailable' : 'incompatible');
      } finally {
        cancel();
        channel.close();
      }
    },
  };
}
