import assert from 'node:assert/strict';
import { createConnection } from 'node:net';
import { join } from 'node:path';
import { test } from 'node:test';
import { lambdaWorld, runComposedControl } from './composed-fixture.js';
import { inProcessOperator } from './triage-cli-fixture.js';
import { connect, protocolVersion, type Envelope } from '../../src/protocol/index.js';
import { remainingMs, until } from '../runner/budget.js';

async function exchange(endpoint: string, envelope: Envelope) {
  const channel = await connect(endpoint, 'local-operator');
  try {
    await channel.send(envelope);
    for await (const response of channel.messages) return response;
    assert.fail('missing controller response');
  } finally {
    channel.close();
  }
}
function request(kind: string, payload: Envelope['payload'], id: string, run: string | null): Envelope {
  return { protocol_version: protocolVersion, controller_run_id: run, message_id: id, reply_to: null, kind, payload };
}

test('lost ACK is queryable and concurrent identical ingress commits only once; conflicting content is refused', { timeout: remainingMs() }, async t => {
  // `after` hooks run in the order they were added: this one, before the world's, stops the Control and closes its socket while the
  // world's directory, where both live, still exists.
  const closers: (() => Promise<void> | void)[] = [];
  t.after(async () => {
    for (const close of closers) await close();
  });
  const before = { after: (fn: () => Promise<void> | void) => void closers.push(fn) };
  // The production composition in this process, served on the installation's operator socket: every request below goes through the raw
  // protocol. Its one Ticket lacks the admission label: no Work, so no worker is ever launched.
  const lambda = await lambdaWorld(t, { body: 'Not admitted.', labels: [] });
  const { control } = await runComposedControl(before, lambda, {
    launcher: () => assert.fail('no Work is dispatched'),
    describe: value => value,
  });
  await inProcessOperator(before, { root: lambda.world.root, control: () => control });
  const run = ((await control.inspect({ kind: 'status' })) as { controller_run_id: string }).controller_run_id;
  const endpoint = join(lambda.world.root, 'run/control.sock');
  const mutation = request('accept', { request_id: 'lost', operation: 'pause', origin: 'local-cli' }, 'lost', run);
  // Only delivery is observed here; no ACK is read or inferred from write's callback.
  const raw = createConnection(endpoint);
  await new Promise<void>((resolve, reject) => {
    raw.once('error', reject);
    raw.once('connect', resolve);
  });
  await new Promise<void>((resolve, reject) => raw.write(JSON.stringify(mutation) + '\n', error => (error ? reject(error) : resolve())));
  raw.destroy();
  const recovered: Envelope | undefined = await until(
    'lost request receipt queryable',
    async () => {
      try {
        const view = await exchange(endpoint, request('inspect', { kind: 'request', request_id: 'lost' }, 'lookup', run));
        return view.payload.receipt ? view : undefined;
      } catch {
        return undefined; /* A lost connection is not evidence of rollback. */
      }
    },
    10,
  );
  assert.equal(recovered?.kind, 'view', 'the Control must remain usable after ACK loss');
  assert.deepEqual(recovered.payload.receipt, { kind: 'durable', request_id: 'lost', operation: 'pause', paused: true, historySequence: 1 });
  const duplicates = await Promise.all(Array.from({ length: 8 }, () => exchange(endpoint, mutation)));
  for (const result of duplicates) assert.deepEqual(result.payload, recovered.payload.receipt);
  const conflict = await exchange(endpoint, request('accept', { request_id: 'lost', operation: 'unpause', origin: 'local-cli' }, 'lost', run));
  assert.deepEqual(conflict.payload, { kind: 'refused', code: 'REQUEST_ID_CONFLICT' });
  const unchanged = await exchange(endpoint, request('inspect', { kind: 'status' }, 'status-2', null));
  assert.equal(unchanged.payload.paused, true);
  assert.equal(unchanged.payload.historyLength, 1);
  const stale = await exchange(endpoint, request('accept', { request_id: 'old', operation: 'unpause', origin: 'local-cli' }, 'old', 'old-controller'));
  assert.equal(stale.payload.code, 'STALE_CONTROLLER');
  const invalid = await exchange(endpoint, request('accept', { request_id: 'worker', operation: 'unpause', origin: 'worker' }, 'worker', run));
  assert.equal(invalid.payload.code, 'INVALID_COMMAND');
});
