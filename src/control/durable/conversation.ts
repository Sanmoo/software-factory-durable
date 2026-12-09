import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { TicketRef, TrackerKind } from '../../issue-tracker/index.js';
import {
  awaitsRead,
  conversationTransition,
  mayBegin,
  type ConversationClock,
  type ConversationOutcome,
  type ConversationPublication,
  type ConversationRead,
  type ConversationSent,
} from '../rules/conversation.js';
import { claimOwed, claimPending } from '../rules/claims.js';
import { works, type WorkRecord } from './admission.js';
import type { Session } from './store.js';

// The conversation seam: every comment the factory publishes on a tracker goes through ONE publication state machine
// (`rules/conversation.ts`), whatever the tracker. An adapter per destination reports facts and sends writes, as a `TriagePublisher`
// does; every decision is the pure rule's. The attempt is committed before the send, and the comment is confirmed only by a read, never by
// the answer of the send, so a restart, a lost answer or a killed controller all recover the same way: read, recognise the own copy,
// send only what is missing. The state of each comment lives in the artifact that publishes it.

/** One comment to publish: its artifact kind, the artifact's identity (the reference the adapter marks it with), and its text. */
export type ConversationComment = { kind: 'claim'; id: string; effectId: string; body: string };

/** What one destination's tracker gives the conversation (GitHub's in `conversation-github.ts`). It reports facts and sends writes. */
export type ConversationAdapter = {
  /** Characters of the comment's text the destination holds; a larger one is never sent. */
  commentLimit: number;
  /** Lines one comment may have, where the tracker stores a block per line; absent = any. */
  commentMaxLines?: number;
  /** The format the adapter sends the text in. */
  format: 'markdown' | 'adf';
  /** A fresh read of the destination's comments: the own copies of the comment's reference, and whether the read was complete. */
  read(destination: TicketRef, comment: ConversationComment): Promise<ConversationRead>;
  /** ONE send of the comment under its reference; `accepted` proves nothing until a read shows the comment. */
  send(destination: TicketRef, comment: ConversationComment): Promise<ConversationSent>;
};

/** A comment of a Work, where it goes and its publication as stored in the artifact. */
type Owed = { comment: ConversationComment; destination: TicketRef; publication: ConversationPublication };
/**
 * One kind of artifact the conversation publishes: the comments a Work still has to publish or decide, and, in a Work read inside a commit,
 * the publication of one of them with whether it is still owed. A new kind of artifact is one more entry of `artifacts`.
 */
type ArtifactKind = {
  pending(work: WorkRecord): Owed[];
  locate(work: WorkRecord, id: string): { publication: ConversationPublication; owed: boolean } | null;
};

/** The Claim on the Work's Ticket, owed while the Work is open with its label. */
const claims: ArtifactKind = {
  pending: work =>
    claimPending(work.claim)
      ? [
          {
            comment: { kind: 'claim', id: work.claim.claimId, effectId: work.claim.publication.effectId, body: work.claim.body },
            destination: work.ticket,
            publication: work.claim.publication,
          },
        ]
      : [],
  locate: (work, id) => (work.claim?.claimId === id ? { publication: work.claim.publication, owed: claimOwed(work) } : null),
};
const artifacts: Record<ConversationComment['kind'], ArtifactKind> = { claim: claims };

const fits = (adapter: ConversationAdapter, body: string) =>
  body.length <= adapter.commentLimit && (adapter.commentMaxLines === undefined || body.split('\n').length <= adapter.commentMaxLines);
const unexpectedRead = (): ConversationRead => ({ kind: 'incomplete', code: 'TRACKER_UNEXPECTED_FAILURE' });
const unexpectedSend = (): ConversationSent => ({ kind: 'unknown', code: 'TRACKER_UNEXPECTED_FAILURE' });

export function createConversation(deps: {
  session: Session;
  /** The adapter of each destination's tracker; a destination without one is not published by this seam. */
  adapters: Partial<Record<TrackerKind, ConversationAdapter>>;
  readWorks(): Promise<WorkRecord[]>;
  stopped(): boolean;
  now(): number;
}) {
  const { session } = deps;

  /** The instant of a transition, read from the injected calendar. */
  const clock = (): ConversationClock => {
    const ms = deps.now();
    return { at: new Date(ms).toISOString(), after: seconds => new Date(ms + seconds * 1000).toISOString() };
  };
  /** One outcome on the comment's publication, in a commit that reads its Work again; null when the outcome no longer applies. */
  function record(work_id: string, comment: ConversationComment, outcome: (owed: boolean) => ConversationOutcome) {
    return session.commit(async tx => {
      const work: WorkRecord | null = (await tx.doc(works, work_id, null)).work;
      const found = work ? artifacts[comment.kind].locate(work, comment.id) : null;
      if (!found) return null;
      const next = conversationTransition(found.publication, outcome(found.owed), clock());
      if (!next) return null;
      Object.assign(found.publication, next);
      return next;
    }, BACKGROUND_CONTEXT);
  }
  /** A fresh read of the destination, recorded on the comment's publication. */
  async function read(work_id: string, adapter: ConversationAdapter, owed: Owed) {
    const observed = await adapter.read(owed.destination, owed.comment).catch(unexpectedRead);
    return record(work_id, owed.comment, () => ({ kind: 'read', read: observed }));
  }
  /** The attempt committed before ONE send, and the send confirmed only by the read that follows it. */
  async function send(work_id: string, adapter: ConversationAdapter, owed: Owed) {
    const { comment } = owed;
    const begun = await record(work_id, comment, still => ({ kind: 'begin', owed: still, fits: fits(adapter, comment.body) }));
    if (begun?.state !== 'attempting') return;
    const sent = await adapter.send(owed.destination, comment).catch(unexpectedSend);
    const after = await record(work_id, comment, () => ({ kind: 'sent', sent }));
    if (after?.state === 'attempting') await read(work_id, adapter, owed);
  }
  /** One comment: a read when its send may have gone out, then at most one send. */
  async function turn(work: WorkRecord, owed: Owed) {
    const adapter = deps.adapters[owed.destination.tracker];
    if (!adapter) return;
    const publication = awaitsRead(owed.publication, clock().at) ? await read(work.work_id, adapter, owed) : owed.publication;
    const listed = artifacts[owed.comment.kind].locate(work, owed.comment.id);
    if (publication && listed && mayBegin(publication, clock().at, listed.owed) && !deps.stopped()) await send(work.work_id, adapter, owed);
  }

  return {
    /** Every comment of every Work still to publish or decide, one turn each; persistence failures propagate, adapter failures are outcomes. */
    async pass() {
      for (const work of await deps.readWorks())
        for (const kind of Object.values(artifacts))
          for (const owed of kind.pending(work)) {
            if (deps.stopped()) return;
            await turn(work, owed);
          }
    },
  };
}
