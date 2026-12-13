import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { builderNoteMaxChars } from '../../src/contracts/index.js';
import type { TicketRef } from '../../src/issue-tracker/index.js';
import { initialize } from '../../src/control/durable/admission.js';
import { createConversation, type ConversationAdapter, type ConversationComment } from '../../src/control/durable/conversation.js';
import { admissionRefusals, readCardRefusals, readRefusals } from '../../src/control/durable/refusals.js';
import { openStore } from '../../src/control/durable/store.js';
import type { WorkNotice } from '../../src/control/types.js';
import { githubConversation } from '../../src/control/durable/conversation-github.js';
import { jiraConversation } from '../../src/control/durable/conversation-jira.js';
import { githubDoubles, remoteIssue, ticket, type Remote } from './doubles.js';
import { card, jiraDoubles, refOf, type JiraRemote } from './jira-doubles.js';

// The contract of the conversation seam: one scenario, run against each adapter over its tracker double, proves that the adapters
// report the same facts the same way. A new adapter adds its world below and runs the same `contract`.

/** One tracker double behind an adapter, with the faults the scenario asks of it. */
type ConversationWorld = {
  adapter: ConversationAdapter;
  destination: TicketRef;
  comment: ConversationComment;
  /** The next read of the destination's comments fails: incomplete, denied to the factory, or incomplete with the tracker's wait. */
  readFails(kind: 'incomplete' | 'denied' | 'wait'): void;
  /** The next send is refused, nothing created, with the tracker's wait. */
  sendWaits(): void;
  /** Somebody edits the factory's copy on the tracker. */
  editCopy(): void;
  /** Where the admission refusal record keeps a refused Ticket of this tracker, whose Notice the seam publishes on `destination`. */
  refusals: 'tickets' | 'cards';
};

/**
 * One pass of the seam over the adapter, publishing the Notices of one refused Ticket on the world's destination (each under its own reason,
 * all still owed); then the Notices as recorded.
 */
async function seamPass(t: { after(fn: () => Promise<void>): void }, w: ConversationWorld, bodies: string[]) {
  const dir = await mkdtemp(join(tmpdir(), 'factory-conversation-contract-'));
  const store = await openStore(join(dir, 'control.sqlite'));
  t.after(async () => {
    await store.close();
    await rm(dir, { recursive: true, force: true });
  });
  await initialize(store.session);
  const at = new Date().toISOString();
  const notices: WorkNotice[] = bodies.map((body, n) => ({
    noticeId: `7a1d3c2e-0000-4000-8000-00000000003${n}`,
    key: 'refused',
    code: 'REFUSED',
    owner: 'developer',
    body,
    ref: `A-${n + 1}`,
    recordedAt: at,
    publication: { effectId: `7a1d3c2e-0000-4000-8000-00000000004${n}`, state: 'intended', failures: 0, comment: null, code: null, updatedAt: at },
  }));
  await store.session.commit(async tx => {
    const record = { ticketKey: 'refused', ticket: w.destination, current: { reasonKey: 'refused' }, notices, updatedAt: at };
    (await tx.doc(admissionRefusals))[w.refusals] = { refused: record } as never;
  }, BACKGROUND_CONTEXT);
  const conversation = createConversation({
    session: store.session,
    adapters: { [w.destination.tracker]: w.adapter },
    readWorks: async () => [],
    stopped: () => false,
    now: () => Date.now(),
  });
  await conversation.pass();
  const records = w.refusals === 'tickets' ? await readRefusals(store.session) : await readCardRefusals(store.session);
  return records[0]!.notices;
}

function contract(name: string, world: () => ConversationWorld) {
  test(`${name}: a complete read without a send finds no copy; the copy the send created is recognised as the factory's, exact`, async () => {
    const w = world();
    assert.deepEqual(await w.adapter.read(w.destination, w.comment), { kind: 'complete', copies: [] });
    assert.deepEqual(await w.adapter.send(w.destination, w.comment), { kind: 'accepted' });
    const read = await w.adapter.read(w.destination, w.comment);
    assert.equal(read.kind, 'complete');
    assert.deepEqual(read.kind === 'complete' && read.copies.map(copy => copy.exact), [true]);
  });

  test(`${name}: two sends of the same reference are two copies; an edited copy is not exact`, async () => {
    const w = world();
    await w.adapter.send(w.destination, w.comment);
    await w.adapter.send(w.destination, w.comment);
    const two = await w.adapter.read(w.destination, w.comment);
    assert.deepEqual(two.kind === 'complete' && two.copies.map(copy => copy.exact), [true, true]);
    w.editCopy();
    const edited = await w.adapter.read(w.destination, w.comment);
    assert.deepEqual(edited.kind === 'complete' && edited.copies.map(copy => copy.exact), [false, true]);
  });

  test(`${name}: an incomplete read, a denied read and the tracker's wait are reported as such, never as an absence`, async () => {
    const w = world();
    w.readFails('incomplete');
    const incomplete = await w.adapter.read(w.destination, w.comment);
    assert.equal(incomplete.kind, 'incomplete');
    assert.equal(incomplete.kind === 'incomplete' && incomplete.waitSeconds, undefined);
    w.readFails('denied');
    assert.equal((await w.adapter.read(w.destination, w.comment)).kind, 'denied');
    w.readFails('wait');
    const waiting = await w.adapter.read(w.destination, w.comment);
    assert.equal(waiting.kind === 'incomplete' && waiting.waitSeconds! > 0, true);
    w.sendWaits();
    const refused = await w.adapter.send(w.destination, w.comment);
    assert.equal(refused.kind === 'failed' && refused.waitSeconds! > 0, true);
    assert.deepEqual(await w.adapter.read(w.destination, w.comment), { kind: 'complete', copies: [] }, 'the refused send created nothing');
  });

  test(`${name}: the adapter declares the size it holds, and a comment of that size is sent whole`, async () => {
    const w = world();
    assert.equal(Number.isInteger(w.adapter.commentLimit) && w.adapter.commentLimit > 0, true);
    const largest = { ...w.comment, body: 'x'.repeat(w.adapter.commentLimit) };
    assert.deepEqual(await w.adapter.send(w.destination, largest), { kind: 'accepted' });
    const read = await w.adapter.read(w.destination, largest);
    assert.deepEqual(read.kind === 'complete' && read.copies.map(copy => copy.exact), [true]);
  });

  test(`${name}: the seam never sends a comment larger than the adapter holds; it fails as too large and is tried again after the wait`, async t => {
    const w = world();
    const { commentLimit, commentMaxLines } = w.adapter;
    const lines = commentMaxLines === undefined ? [] : [Array.from({ length: commentMaxLines + 1 }, () => 'x').join('\n')];
    const notices = await seamPass(t, w, ['It fits.', 'x'.repeat(commentLimit + 1), ...lines]);
    assert.deepEqual(
      notices.map(({ publication }) => [publication.state, publication.code, publication.failures]),
      [['published', null, 0], ...notices.slice(1).map(() => ['failed', 'COMMENT_TOO_LARGE', 1])],
    );
    for (const { noticeId, body, ref, publication } of notices) {
      const read = await w.adapter.read(w.destination, { kind: 'refusal', id: noticeId, effectId: publication.effectId, body, ...(ref ? { ref } : {}) });
      assert.equal(read.kind === 'complete' && read.copies.length, publication.state === 'published' ? 1 : 0, 'only the comment that fits was sent');
    }
  });
}

const claim: ConversationComment = {
  kind: 'claim',
  id: '7a1d3c2e-0000-4000-8000-000000000001',
  effectId: '7a1d3c2e-0000-4000-8000-000000000002',
  body: 'The Software Factory took this Ticket and works on it while it has the label `ready-for-agent`. To take it away from the Software Factory, remove the label.',
};

contract('GitHub', () => {
  const remote: Remote = { issues: [remoteIssue(3)], pulls: {} };
  const { tracker } = githubDoubles(remote);
  const comment = claim;
  const faults = {
    incomplete: { code: 'GITHUB_QUERY_FAILED' },
    denied: { code: 'GITHUB_ACCESS_DENIED' },
    wait: { code: 'GITHUB_RATE_LIMITED', waitSeconds: 60 },
  };
  return {
    adapter: githubConversation(tracker),
    destination: ticket(3),
    comment,
    readFails: kind => (remote.claimSearches ??= []).push(faults[kind]),
    sendWaits: () => (remote.claimOutcomes ??= []).push('rate-limited'),
    editCopy: () => {
      const copy = remote.claims![3]![0]!;
      copy.body = `${copy.body} (edited)`;
    },
    refusals: 'tickets',
  };
});

test('GitHub: each kind of comment is sent and read under its own marker, and a report on the own pull request goes to its conversation', async () => {
  const remote: Remote = { issues: [remoteIssue(3)], pulls: {} };
  const { tracker } = githubDoubles(remote);
  const adapter = githubConversation(tracker);
  const id = (n: number) => `7a1d3c2e-0000-4000-8000-00000000001${n}`;
  const kinds = ['notice', 'reply', 'report'] as const;
  for (const [n, kind] of kinds.entries()) {
    const comment: ConversationComment = { kind, id: id(n), effectId: id(n + 5), body: `the ${kind}` };
    assert.deepEqual(await adapter.send(ticket(3), comment), { kind: 'accepted' }, kind);
    const read = await adapter.read(ticket(3), comment);
    assert.deepEqual(read.kind === 'complete' && read.copies.map(copy => copy.exact), [true], kind);
  }
  assert.deepEqual(
    (remote.comments?.[3] ?? []).map(item => item.body),
    kinds.map((kind, n) => `<!-- software-factory:${kind}:${id(n)} -->\nthe ${kind}`),
  );
  const pull = { tracker: 'github', kind: 'pull-request', repository: 'acme/project', repositoryId: ticket(3).repositoryId, number: 4 } as const;
  const report: ConversationComment = { kind: 'report', id: id(9), effectId: id(8), body: 'on the pull request' };
  assert.deepEqual(await adapter.send(pull, report), { kind: 'accepted' });
  const read = await adapter.read(pull, report);
  assert.deepEqual(read.kind === 'complete' && read.copies.map(copy => copy.comment.url.includes('/pull/4#')), [true]);
  assert.equal((await adapter.send(pull, { ...report, kind: 'notice' })).kind, 'failed', 'only a report goes to a pull request target');
});

test("GitHub: only GitHub's rate limit is a wait the tracker asked for; a refused transport is a failure the factory's wait counts", async () => {
  const remote: Remote = { issues: [remoteIssue(3)], pulls: {}, claimOutcomes: ['transport-failed', 'rate-limited'] };
  const adapter = githubConversation(githubDoubles(remote).tracker);
  assert.deepEqual(await adapter.send(ticket(3), claim), { kind: 'failed', code: 'GITHUB_TRANSPORT_UNAVAILABLE' });
  assert.deepEqual(await adapter.send(ticket(3), claim), { kind: 'failed', code: 'GITHUB_RATE_LIMITED', waitSeconds: 120 });
});

contract('Jira', () => {
  const pag = card('81017', 'PAG-42');
  const remote: JiraRemote = { cards: [pag] };
  const doubles = jiraDoubles(remote);
  const faults = {
    incomplete: { code: 'JIRA_COMMENTS_INCOMPLETE' },
    denied: { code: 'JIRA_FORBIDDEN' },
    wait: { code: 'JIRA_RATE_LIMITED', waitSeconds: 60 },
  };
  return {
    adapter: jiraConversation(doubles.tracker),
    destination: refOf(pag),
    comment: { ...claim, ref: 'R-7' },
    readFails: kind => (remote.listingFailures ??= []).push(faults[kind]),
    sendWaits: () => (remote.claimOutcomes ??= []).push('rate-limited'),
    editCopy: () => {
      const copy = doubles.claims[pag.issueId]![0]!;
      copy.text = `${copy.text} (edited)`;
    },
    refusals: 'cards',
  };
});

test('Jira: a copy published before the conversion, in plain text, is still the exact one the factory reads back', async () => {
  const pag = card('81017', 'PAG-42');
  const doubles = jiraDoubles({ cards: [pag] });
  const adapter = jiraConversation(doubles.tracker);
  const body = 'Primeira linha.\n\nTerceira linha, com `código` e [um link](https://example.org).';
  const comment = { ...claim, ref: 'R-7', body };
  const plain = `[Software Factory · Reivindicação R-7]\n${body}`;
  doubles.write(pag.issueId, plain);
  const read = await adapter.read(refOf(pag), comment);
  assert.deepEqual(read.kind === 'complete' && read.copies.map(copy => copy.exact), [true], 'the blank line of the plain text is still the projection');
});

test('Jira: the factory recognises its copy by its account, the reserved header and the content; another account or reference is not its copy', async () => {
  const pag = card('81017', 'PAG-42');
  const doubles = jiraDoubles({ cards: [pag] });
  const adapter = jiraConversation(doubles.tracker);
  const comment = { ...claim, ref: 'R-7' };
  const text = `[Software Factory · Reivindicação R-7]\n${claim.body}`;
  doubles.write(pag.issueId, text, { accountId: 'acc-stranger' });
  doubles.write(pag.issueId, `[Software Factory · Reivindicação R-8]\n${claim.body}`);
  assert.deepEqual(await adapter.read(refOf(pag), comment), { kind: 'complete', copies: [] });
  assert.equal(adapter.format, 'adf');
  assert.deepEqual(await adapter.send(refOf(pag), comment), { kind: 'accepted' });
  assert.deepEqual(
    doubles.claims[pag.issueId]!.map(copy => copy.text),
    [text],
    'one paragraph per line: the header, then the text',
  );
  doubles.write(pag.issueId, text, { restricted: true });
  const read = await adapter.read(refOf(pag), comment);
  assert.deepEqual(read.kind === 'complete' && read.copies.map(copy => copy.exact), [true, false], 'a restricted copy is not exact');
});

/** The identity a Nota do Builder carries when it reaches an adapter: its Note id and the publication effect the Control persisted. */
const noteIdentity = { id: '7a1d3c2e-0000-4000-8000-000000000051', effectId: '7a1d3c2e-0000-4000-8000-000000000052' };

test('Jira: the Nota do Builder goes under its reserved header, one plain paragraph per line, with the text as the Builder wrote it', async () => {
  const pag = card('81017', 'PAG-42');
  const doubles = jiraDoubles({ cards: [pag] });
  const adapter = jiraConversation(doubles.tracker);
  const text = '**Causa:** o `cache` não era invalidado na escrita.\n\n- Medição antes: 1,2 s.';
  const comment = {
    kind: 'note' as const,
    ...noteIdentity,
    body: adapter.noteBody({ workId: 'work', executionId: 'execution', text, ref: 'N-3' }),
    ref: 'N-3',
  };
  assert.deepEqual(await adapter.send(refOf(pag), comment), { kind: 'accepted' });
  const [posted, ...more] = doubles.comments[pag.issueId]!;
  assert.deepEqual(more, []);
  assert.equal(
    posted!.text,
    `[Software Factory · Nota do Builder N-3]\n${text}`,
    'the reserved header of the other factory comments, then the note: plain paragraphs, nothing of it turned into Jira markup',
  );
  const read = await adapter.read(refOf(pag), comment);
  assert.deepEqual(read.kind === 'complete' && read.copies.map(copy => copy.exact), [true], 'the note the factory posted is its own copy');
});

test('Jira: the largest note the Builder may record fits the comment the adapter respects and is posted whole', async () => {
  const pag = card('81017', 'PAG-42');
  const doubles = jiraDoubles({ cards: [pag] });
  const adapter = jiraConversation(doubles.tracker);
  // One paragraph per line, as the Builder writes them, up to the characters the tool accepts: the whole note has to fit.
  const text = Array.from({ length: 1000 }, (_, n) => `Medição ${String(n).padStart(4, '0')}`)
    .join('\n')
    .slice(0, builderNoteMaxChars);
  assert.equal(text.length, builderNoteMaxChars);
  const comment = {
    kind: 'note' as const,
    ...noteIdentity,
    body: adapter.noteBody({ workId: 'work', executionId: 'execution', text, ref: 'N-4' }),
    ref: 'N-4',
  };
  const { commentLimit, commentMaxLines } = adapter;
  assert.equal(comment.body.length <= commentLimit, true, `the note of ${comment.body.length} characters fits the comment of ${commentLimit}`);
  assert.equal(comment.body.split('\n').length <= commentMaxLines!, true, 'one block per line fits the blocks the adapter reads back');
  assert.deepEqual(await adapter.send(refOf(pag), comment), { kind: 'accepted' });
  const posted = doubles.comments[pag.issueId]![0]!;
  assert.equal(posted.text, `[Software Factory · Nota do Builder N-4]\n${text}`, 'the Card holds the whole note');
  assert.equal(
    posted.text.length <= commentLimit,
    true,
    `the comment of ${posted.text.length} characters, the reserved header included, fits the ${commentLimit} the adapter respects`,
  );
  assert.equal(
    posted.text.split('\n').length <= commentMaxLines!,
    true,
    'the header and a paragraph per line of the note fit the blocks the adapter reads back',
  );
  const read = await adapter.read(refOf(pag), comment);
  assert.deepEqual(
    read.kind === 'complete' && read.copies.map(copy => copy.exact),
    [true],
    'the note is read back whole, so the factory never posts it a second time',
  );
});
