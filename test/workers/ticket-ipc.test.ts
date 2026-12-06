import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import {
  createOwnerSecretReceiver,
  createSecretPublisher,
  createTicketReader,
  secretSyncLimit,
  serveTicketRelay,
  type TicketPageAnswer,
} from '../../src/platform/host/index.js';

// Protocol level: the private read_ticket seam over a fake child channel (two linked emitters). No process, SDK or Control.
const context = { workId: 'w', executionId: 'e', invocationId: 'i', role: 'builder' as const, environmentRef: 'env', bootRef: 'boot', phaseId: 'p' };
function pair() {
  const worker = new EventEmitter() as EventEmitter & {
    connected: boolean;
    send(message: Record<string, unknown>, callback: (error: Error | null) => void): boolean;
  };
  const owner = new EventEmitter() as typeof worker;
  worker.connected = owner.connected = true;
  worker.send = (message, callback) => {
    setImmediate(() => {
      owner.emit('message', structuredClone(message));
      callback(null);
    });
    return true;
  };
  owner.send = (message, callback) => {
    setImmediate(() => {
      worker.emit('message', structuredClone(message));
      callback(null);
    });
    return true;
  };
  return { worker, owner };
}
const pagesOf =
  (...texts: string[]) =>
  async (offset: number): Promise<TicketPageAnswer> => {
    const starts = texts.map((_, index) => texts.slice(0, index).join('').length);
    const index = starts.indexOf(offset);
    return index < 0
      ? { status: 'refused', code: 'TICKET_OFFSET_INVALID' }
      : { status: 'page', text: texts[index]!, next: index === texts.length - 1 ? null : starts[index + 1]! };
  };
const noAbort = () => new AbortController().signal;

test('the owner has the Control give the page that starts where the worker asks, as often as it asks', async () => {
  const { worker, owner } = pair();
  const asked: number[] = [];
  const pages = pagesOf('first page, ', 'second page, ', 'last page');
  serveTicketRelay(
    owner,
    context,
    noAbort(),
    () => true,
    async offset => (asked.push(offset), pages(offset)),
  );
  const reader = createTicketReader(worker, context, noAbort(), 1000);
  assert.deepEqual(await reader.read(0), { status: 'page', text: 'first page, ', next: 12 });
  assert.deepEqual(await reader.read(12), { status: 'page', text: 'second page, ', next: 25 });
  assert.deepEqual(await reader.read(25), { status: 'page', text: 'last page', next: null });
  assert.deepEqual(await reader.read(0), { status: 'page', text: 'first page, ', next: 12 }, 'a part is served again');
  assert.deepEqual(asked, [0, 12, 25, 0]);
});

test('every role reads: the Reviewers get the text of the Ticket as the Builder does', async () => {
  for (const role of ['standards', 'spec'] as const) {
    const { worker, owner } = pair();
    const reviewer = { ...context, role };
    serveTicketRelay(owner, reviewer, noAbort(), () => true, pagesOf('the Ticket'));
    assert.deepEqual(await createTicketReader(worker, reviewer, noAbort(), 1000).read(0), { status: 'page', text: 'the Ticket', next: null }, role);
  }
});

test('a refusal of the Control reaches the worker with its code, and a read before the start is refused without asking the Control', async () => {
  const refused = pair();
  serveTicketRelay(
    refused.owner,
    context,
    noAbort(),
    () => true,
    async () => ({ status: 'refused', code: 'TICKETS_NOT_ENABLED' }),
  );
  assert.deepEqual(await createTicketReader(refused.worker, context, noAbort(), 1000).read(0), { status: 'refused', code: 'TICKETS_NOT_ENABLED' });
  const early = pair();
  let asked = false;
  serveTicketRelay(
    early.owner,
    context,
    noAbort(),
    () => false,
    async () => ((asked = true), { status: 'page', text: 'x', next: null }),
  );
  assert.deepEqual(await createTicketReader(early.worker, context, noAbort(), 1000).read(0), { status: 'refused', code: 'TICKET_CONTEXT_INVALID' });
  assert.equal(asked, false);
  const failing = pair();
  serveTicketRelay(
    failing.owner,
    context,
    noAbort(),
    () => true,
    () => Promise.reject(new Error('relay closed')),
  );
  assert.deepEqual(await createTicketReader(failing.worker, context, noAbort(), 1000).read(0), { status: 'refused', code: 'TICKET_UNAVAILABLE' });
});

test('an offset that is not a position in the text is never sent to the Control', async () => {
  const { worker, owner } = pair();
  let asked = 0;
  serveTicketRelay(
    owner,
    context,
    noAbort(),
    () => true,
    async () => (asked++, { status: 'page', text: 'x', next: null }),
  );
  const reader = createTicketReader(worker, context, noAbort(), 1000);
  for (const offset of [-1, 1.5, Number.NaN, 2 ** 40]) assert.deepEqual(await reader.read(offset), { status: 'unavailable' }, String(offset));
  assert.equal(asked, 0);
});

test('silence or channel loss is UNAVAILABLE, never an empty text; an aborted invocation reads nothing', async () => {
  const silent = pair();
  serveTicketRelay(
    silent.owner,
    context,
    noAbort(),
    () => true,
    () => new Promise(() => {}),
  );
  assert.deepEqual(await createTicketReader(silent.worker, context, noAbort(), 50).read(0), { status: 'unavailable' });
  const lost = pair();
  const pending = createTicketReader(lost.worker, context, noAbort(), 5000).read(0);
  lost.worker.connected = false;
  lost.worker.emit('disconnect');
  assert.deepEqual(await pending, { status: 'unavailable' });
  const aborted = new AbortController();
  aborted.abort();
  const { worker } = pair();
  assert.deepEqual(await createTicketReader(worker, context, aborted.signal, 1000).read(0), { status: 'unavailable' });
});

test('a read the channel cannot send is UNAVAILABLE at once, whether the send fails or throws; an answer the owner cannot send is no error', async () => {
  const failing = pair();
  failing.worker.send = (_message, callback) => {
    callback(new Error('EPIPE'));
    return false;
  };
  assert.deepEqual(await createTicketReader(failing.worker, context, noAbort(), 600000).read(0), { status: 'unavailable' });
  const throwing = pair();
  throwing.worker.send = () => {
    throw new Error('ERR_IPC_CHANNEL_CLOSED');
  };
  assert.deepEqual(await createTicketReader(throwing.worker, context, noAbort(), 600000).read(0), { status: 'unavailable' });
  const mute = pair();
  mute.owner.send = () => {
    throw new Error('ERR_IPC_CHANNEL_CLOSED');
  };
  serveTicketRelay(mute.owner, context, noAbort(), () => true, pagesOf('the Ticket'));
  assert.deepEqual(await createTicketReader(mute.worker, context, noAbort(), 50).read(0), { status: 'unavailable' });
});

test('the secret seams on the same channel ignore ticket messages instead of revoking the invocation', async () => {
  const { worker, owner } = pair();
  let ownerRevoked = false,
    workerRevoked = false;
  createOwnerSecretReceiver(
    owner,
    context,
    noAbort(),
    () => true,
    () => {},
    () => {
      ownerRevoked = true;
    },
    secretSyncLimit(150),
  );
  const publisher = createSecretPublisher(worker, context, noAbort(), 1000, () => {
    workerRevoked = true;
  });
  publisher.protectedStarted();
  serveTicketRelay(owner, context, noAbort(), () => true, pagesOf('the Ticket'));
  assert.deepEqual(await createTicketReader(worker, context, noAbort(), 1000).read(0), { status: 'page', text: 'the Ticket', next: null });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual([ownerRevoked, workerRevoked], [false, false]);
});
