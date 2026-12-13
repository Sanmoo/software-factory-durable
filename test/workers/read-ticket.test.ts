import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { piProfileId } from '../../src/contracts/index.js';
import { workerBootstrapSchema } from '../../src/platform/host/index.js';
import { createRecords } from '../../src/records/index.js';
import type { ToolContext } from '../../src/sandbox/index.js';
import { readTicketTool, recordTicketDocument, ticketPageChars } from '../../src/workers/read-ticket.js';
import { builderToolNames } from '../../src/workers/index.js';
import { fileGuest, nativeOwner } from '../sandbox/native-owner.fixture.js';
import { offlineProvider, offlineSession, type Turn } from './offline-session.fixture.js';

// The whole Ticket the controller read, served by read_ticket: recorded in the protected Records by the Workers facade before the launch,
// read by the worker from there by pages. Real Records; the Builder session runs by import under a scripted provider.
const context: ToolContext = {
  workId: 'ticket-work',
  executionId: 'ticket-exec',
  invocationId: 'ticket-invocation',
  role: 'builder',
  environmentRef: 'ticket-env',
  bootRef: 'ticket-boot',
  phaseId: 'builder-initial',
};
async function records(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'factory-ticket-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return createRecords({ root });
}
const text = (result: Awaited<ReturnType<ReturnType<typeof readTicketTool>['execute']>>) =>
  result.content.map(block => (block.type === 'text' ? block.text : '')).join('');
const read = (tool: ReturnType<typeof readTicketTool>, args: object = {}) => tool.execute('call', args, undefined, undefined, undefined as never);

test('a Ticket longer than a page comes whole, page after page, each naming the offset of the next', async t => {
  const store = await records(t);
  // Several chunks of the capture, with characters of more than one byte on every chunk boundary.
  const document = `Ticket: Jira Card PAG-42.\n${'ação 🔒 '.repeat(12000)}fim\n`;
  const ticket = await recordTicketDocument(store, context, document);
  assert.equal(ticket.bytes, Buffer.byteLength(document));
  const tool = readTicketTool(store, ticket);
  assert.equal(tool.name, 'read_ticket');
  let whole = '';
  let offset = 0;
  for (;;) {
    const page = text(await read(tool, { offset }));
    const notice = page.slice(page.lastIndexOf('\n') + 1);
    whole += page.slice(0, page.lastIndexOf('\n'));
    if (notice === `[end of the Ticket: ${document.length} characters]`) break;
    const next = offset + ticketPageChars;
    assert.equal(notice, `[characters ${offset} to ${next} of ${document.length}; the Ticket continues: call read_ticket with offset ${next}]`);
    offset = next;
  }
  assert.equal(whole, document);
  assert.equal(
    text(await read(tool)),
    `${document.slice(0, ticketPageChars)}\n[characters 0 to ${ticketPageChars} of ${document.length}; the Ticket continues: call read_ticket with offset ${ticketPageChars}]`,
  );
});

test('an offset outside the Ticket, or not a whole number, is an error of that call only', async t => {
  const store = await records(t);
  const tool = readTicketTool(store, await recordTicketDocument(store, context, 'Ticket: short.\n'));
  for (const offset of [-1, 1.5, '3', 16]) await assert.rejects(read(tool, { offset }), /OFFSET_INVALID/, String(offset));
  assert.equal(text(await read(tool, { offset: 15 })), '\n[end of the Ticket: 15 characters]');
});

test('a capture that is not the recorded Ticket is never served as one', async t => {
  const store = await records(t);
  const ticket = await recordTicketDocument(store, context, 'Ticket: short.\n');
  await assert.rejects(read(readTicketTool(store, { ...ticket, bytes: ticket.bytes + 1 })), /TICKET_UNAVAILABLE/);
  await assert.rejects(
    read(readTicketTool(store, { ...ticket, reference: { ...ticket.reference, id: '00000000-0000-4000-8000-000000000000' } })),
    /TICKET_UNAVAILABLE/,
  );
});

test('a Builder session with the Ticket served has read_ticket among its tools, and its calls return the whole Ticket', async t => {
  const f = await nativeOwner(context, fileGuest({}).vm, { profileOrigin: 'factory-lambda-ssh-channel-v1' });
  t.after(() => f.close());
  const bodies: string[] = [];
  const script: Turn[] = [{ toolCalls: [{ id: 'call-ticket', name: 'read_ticket', arguments: {} }] }];
  offlineProvider(t, (body, request) => {
    bodies.push(body);
    return script[request - 1] ?? { text: 'done' };
  });
  const session = await offlineSession(f, context, [], {}, join(f.root, 'records'));
  const document = `Ticket: GitHub issue acme/project#3.\nComment 1 of 1, by dona (OWNER) at t:\n${'Spec of ten kilobytes. '.repeat(500)}\n`;
  const ticket = await recordTicketDocument(await createRecords({ root: session.recordsRoot }), context, document);
  const result = await session.activate('Implement the Ticket.', { ticket });
  assert.equal(result.status, 'completed');
  const tools = (body: string) => ((JSON.parse(body) as { tools?: { function: { name: string } }[] }).tools ?? []).map(item => item.function.name).sort();
  for (const body of bodies) assert.deepEqual(tools(body), ['bash', 'read_ticket', 'ticket_note', 'write']);
  assert.ok(bodies[1]!.includes(JSON.stringify(document.slice(0, 300)).slice(1, -1)), 'the tool result carries the Ticket');
  assert.ok('sessionTools' in result);
  assert.deepEqual(result.sessionTools, ['bash', 'read_ticket', 'ticket_note', 'write'], 'the tool is part of the session a continuation is matched against');
  assert.deepEqual(builderToolNames({ handoff: false, ticket: true }), ['ask_user', 'bash', 'read_ticket', 'ticket_note', 'write']);
  assert.deepEqual(builderToolNames({ handoff: false }), ['ask_user', 'bash', 'ticket_note', 'write']);
});

test('the worker bootstrap carries the Ticket capture of its own Work, for the Builder and the Reviewers, never for the activation that publishes', () => {
  const base = {
    version: 1,
    context,
    endpoint: '/run/x',
    recordsRoot: '/r',
    knownSecrets: [],
    prompt: 'p',
    profile: {
      id: piProfileId,
      systemPrompt: 's',
      auth: 'factory-oauth',
      providerId: 'openai',
      modelId: 'gpt-6-luna',
      api: 'openai-responses',
      directory: '/d',
    },
  };
  const ticket = { reference: { workId: 'ticket-work', id: '00000000-0000-4000-8000-000000000001' }, bytes: 10 };
  const accepted = (input: object) => workerBootstrapSchema.safeParse({ ...base, ...input }).success;
  const head = 'a'.repeat(40);
  assert.equal(accepted({ ticket }), true);
  assert.equal(accepted({ ticket, context: { ...context, role: 'spec' } }), true, 'a reviewer');
  assert.equal(accepted({ ticket, pushPolicy: { branch: 'factory/7-0123abcd', expected: null, head, wip: true } }), true, 'the WIP push');
  assert.equal(accepted({ ticket, pushPolicy: { branch: 'factory/7-0123abcd', expected: null, head } }), false, 'the publication push');
  assert.equal(accepted({ ticket: { ...ticket, reference: { ...ticket.reference, workId: 'other-work' } } }), false, 'another Work');
  assert.equal(accepted({ ticket: { ...ticket, bytes: 1_048_577 } }), false, 'over the bound');
  assert.equal(accepted({ ticket: { ...ticket, text: 'the Ticket itself' } }), false, 'never the text');
});
