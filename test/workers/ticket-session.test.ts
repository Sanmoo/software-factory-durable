import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { SessionManager } from '#factory-pi';
import { ticketPage } from '../../src/control/rules/ticket-reading.js';
import type { ToolContext } from '../../src/sandbox/index.js';
import { containsSecret } from '../../src/workers/secret-scan.js';
import type { TicketChannel } from '../../src/workers/read-ticket.js';
import { nativeOwner } from '../sandbox/native-owner.fixture.js';
import { offlineProvider, offlineSession } from './offline-session.fixture.js';

// A session's `read_ticket`, by import: every role reads the Ticket through the host a part at a time, as a tool of the session and never a read
// of the Sandbox. The forked worker keeps the request and its answer over the inherited IPC (the Claude Code worker tests).
const secrets = ['synthetic-secret'];
const contextOf = (role: ToolContext['role']): ToolContext => ({
  workId: 'ticket-work',
  executionId: 'ticket-exec',
  invocationId: `${role}-1`,
  role,
  environmentRef: 'ticket-env',
  bootRef: 'ticket-boot',
  phaseId: 'ticket-phase',
});
const reading = `Ticket content: GitHub issue acme/project#3.\n${'The spec line, kept whole. '.repeat(2000)}END-OF-THE-TICKET`;
const hostGives = (reads: number[]): TicketChannel => ({
  async read(offset) {
    reads.push(offset);
    return { status: 'page', ...ticketPage(reading, offset) };
  },
  containsSecret: text => containsSecret(text, secrets),
});
const reviewPolicy = { review: { round: 1, attempt: 1, handoffIndexSha256: 'e'.repeat(64), required: [], missing: [] } };
const resultsOf = (file: unknown, directory: string) =>
  SessionManager.open(String(file), join(directory, 'sessions'))
    .buildSessionContext()
    .messages.filter(message => message.role === 'toolResult')
    .map(message => JSON.stringify(message));

for (const role of ['builder', 'standards', 'spec'] as const)
  test(`a ${role} session offers read_ticket and reads the whole Ticket part by part, through the host, never in the Sandbox`, async t => {
    const context = contextOf(role);
    let guestCalls = 0;
    const f = await nativeOwner(context, {
      exec() {
        guestCalls++;
        return { async *output() {}, result: Promise.resolve({ exitCode: 0 }) };
      },
    });
    t.after(() => f.close());
    const first = ticketPage(reading, 0);
    const second = ticketPage(reading, first.next!);
    const provider = offlineProvider(t, (body, request) => {
      assert.match(body, /"name":"read_ticket"/);
      if (request === 1) return { toolCalls: [{ id: 'ticket-1', name: 'read_ticket', arguments: {} }] };
      if (request === 2) return { toolCalls: [{ id: 'ticket-2', name: 'read_ticket', arguments: { offset: first.next } }] };
      if (request === 3) return { toolCalls: [{ id: 'ticket-3', name: 'read_ticket', arguments: { offset: second.next } }] };
      return { text: 'read it all' };
    });
    const reads: number[] = [];
    const session = await offlineSession(f, context, secrets, { tickets: hostGives(reads) });
    const result = await session.activate(role === 'builder' ? 'Implement the Ticket.' : 'Review round 1.', role === 'builder' ? {} : reviewPolicy);
    assert.equal(provider.requests(), 4);
    assert.deepEqual(reads, [0, first.next, second.next]);
    const [one, two, three] = resultsOf(result.sessionFile, session.directory);
    assert.ok(one!.includes(`Call read_ticket with offset ${first.next} to read the next part.`) && !one!.includes('END-OF-THE-TICKET'));
    assert.ok(two!.includes(`Call read_ticket with offset ${second.next} to read the next part.`));
    assert.ok(three!.includes('END-OF-THE-TICKET') && three!.includes('[read_ticket: end of the Ticket.]'));
    assert.equal(guestCalls, 0, 'the Ticket never goes through the Sandbox');
  });

for (const [what, channel, error] of [
  ['the host refuses the read', { read: async () => ({ status: 'refused' as const, code: 'TICKETS_NOT_ENABLED' }) }, 'TICKET_REFUSED_TICKETS_NOT_ENABLED'],
  ['the host is silent or gone', { read: async () => ({ status: 'unavailable' as const }) }, 'TICKET_UNAVAILABLE'],
  [
    'a part holds a known secret',
    { read: async () => ({ status: 'page' as const, text: 'the key is synthetic-secret', next: null }) },
    'TICKET_CONTAINS_SECRET',
  ],
] as const)
  test(`when ${what}, read_ticket is an error of the tool and never an empty or a partial Ticket`, async t => {
    const context = contextOf('builder');
    const f = await nativeOwner(context, { exec: () => ({ async *output() {}, result: Promise.resolve({ exitCode: 0 }) }) });
    t.after(() => f.close());
    offlineProvider(t, (_body, request) => (request === 1 ? { toolCalls: [{ id: 'ticket-1', name: 'read_ticket', arguments: {} }] } : { text: 'stopped' }));
    const session = await offlineSession(f, context, secrets, { tickets: { ...channel, containsSecret: text => containsSecret(text, secrets) } });
    const result = await session.activate('Implement the Ticket.');
    const [only] = resultsOf(result.sessionFile, session.directory);
    assert.ok(only!.includes(error) && only!.includes('"isError":true'), only);
    assert.ok(!only!.includes('synthetic-secret') && !only!.includes('end of the Ticket'));
  });

test('an offset that is not a position in the Ticket is refused by the session before the host is asked', async t => {
  const context = contextOf('builder');
  const f = await nativeOwner(context, { exec: () => ({ async *output() {}, result: Promise.resolve({ exitCode: 0 }) }) });
  t.after(() => f.close());
  offlineProvider(t, (_body, request) =>
    request === 1 ? { toolCalls: [{ id: 'ticket-1', name: 'read_ticket', arguments: { offset: -3 } }] } : { text: 'stopped' },
  );
  const reads: number[] = [];
  const session = await offlineSession(f, context, secrets, { tickets: hostGives(reads) });
  const result = await session.activate('Implement the Ticket.');
  const [refusal] = resultsOf(result.sessionFile, session.directory);
  assert.ok(refusal!.includes('"isError":true') && refusal!.includes('Validation failed for tool \\"read_ticket\\"'), refusal);
  assert.deepEqual(reads, []);
});
