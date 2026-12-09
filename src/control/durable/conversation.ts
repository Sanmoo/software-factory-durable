import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { TicketRef, TrackerKind } from '../../issue-tracker/index.js';
import {
  awaitsRead,
  conversationPending,
  conversationTransition,
  mayBegin,
  type ConversationClock,
  type ConversationOutcome,
  type ConversationPublication,
  type ConversationRead,
  type ConversationSent,
} from '../rules/conversation.js';
import { claimOwed, claimPending } from '../rules/claims.js';
import { questionCommentBody } from '../rules/questions.js';
import type { QuestionView } from '../types.js';
import { works, type WorkRecord } from './admission.js';
import { fixGitHubQuestionRef, questionPublished, questions, readQuestions } from './questions.js';
import type { Session } from './store.js';

// The conversation seam: every comment the factory publishes on a tracker goes through ONE publication state machine
// (`rules/conversation.ts`), whatever the tracker. An adapter per destination reports facts and sends writes, as a `TriagePublisher`
// does; every decision is the pure rule's. The attempt is committed before the send, and the comment is confirmed only by a read, never by
// the answer of the send, so a restart, a lost answer or a killed controller all recover the same way: read, recognise the own copy,
// send only what is missing. The state of each comment lives in the artifact that publishes it.

/** One comment to publish: its artifact kind, the artifact's identity (the reference the adapter marks it with), and its text. */
export type ConversationComment = { kind: 'claim' | 'question'; id: string; effectId: string; body: string };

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

/** A comment of a Work, where it goes, its publication as stored in the artifact and whether the artifact still owes it. */
type Owed = { comment: ConversationComment; destination: TicketRef; publication: ConversationPublication; owed: boolean };
type Tx = Parameters<Parameters<Session['commit']>[0]>[0];
/** One comment's publication in a Work read inside a commit, whether it is still owed, and what its artifact records once it is published. */
type Located = { publication: ConversationPublication; owed: boolean; published?(at: string): void };
/**
 * One kind of artifact the conversation publishes: the comments a Work still has to publish or decide, and, in a Work read inside a commit,
 * one of them located by its identity. A new kind of artifact is one more entry of `artifacts`.
 */
type ArtifactKind = {
  pending(work: WorkRecord, session: Session): Promise<Owed[]>;
  locate(tx: Tx, work: WorkRecord, id: string): Promise<Located | null>;
};

/** The Claim on the Work's Ticket, owed while the Work is open with its label. */
const claims: ArtifactKind = {
  pending: async work =>
    claimPending(work.claim)
      ? [
          {
            comment: { kind: 'claim', id: work.claim.claimId, effectId: work.claim.publication.effectId, body: work.claim.body },
            destination: work.ticket,
            publication: work.claim.publication,
            owed: claimOwed(work),
          },
        ]
      : [],
  locate: async (_tx, work, id) => (work.claim?.claimId === id ? { publication: work.claim.publication, owed: claimOwed(work) } : null),
};

/** A Question's comment is owed while the Question waits for its answer and its Work is open. */
const questionOwed = (question: QuestionView, work: WorkRecord) => question.state === 'open' && work.result === 'open';
/**
 * A Question on its GitHub Ticket. Its short reference is fixed before its first send, so the published Question shows the command to copy;
 * a Question of a Jira Work still goes through the Jira comment desk. Once published, the Work's comment listing starts after it.
 */
const questionComments: ArtifactKind = {
  async pending(work, session) {
    const owed: Owed[] = [];
    for (const question of await readQuestions(session, work)) {
      const { destination, publication } = question;
      if (destination.kind !== 'issue' || destination.ticket.tracker !== 'github' || !conversationPending(publication)) continue;
      const ref = question.github?.ref ?? (questionOwed(question, work) ? await fixGitHubQuestionRef(session, question.questionId) : null);
      const { questionId, workId, executionId, content } = question;
      const body = questionCommentBody({ questionId, workId, executionId, question: content.question, context: content.context, ref });
      const comment: ConversationComment = { kind: 'question', id: questionId, effectId: publication.effectId, body };
      owed.push({ comment, destination: destination.ticket, publication, owed: questionOwed(question, work) });
    }
    return owed;
  },
  async locate(tx, work, id) {
    const question = (await tx.doc(questions, id, null)).question;
    if (!question || question.workId !== work.work_id) return null;
    return {
      publication: question.publication,
      owed: questionOwed(question, work),
      published: at => questionPublished(work, id, question.publication.comment!, at),
    };
  },
};
const artifacts: Record<ConversationComment['kind'], ArtifactKind> = { claim: claims, question: questionComments };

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
      const found = work ? await artifacts[comment.kind].locate(tx, work, comment.id) : null;
      if (!found) return null;
      const now = clock();
      const before = found.publication.state;
      const next = conversationTransition(found.publication, outcome(found.owed), now);
      if (!next) return null;
      Object.assign(found.publication, next);
      if (next.state === 'published' && before !== 'published') found.published?.(now.at);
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
    if (publication && mayBegin(publication, clock().at, owed.owed) && !deps.stopped()) await send(work.work_id, adapter, owed);
  }

  /** Every comment of every Work still to publish or decide, one turn each. */
  async function everyComment() {
    for (const work of await deps.readWorks())
      for (const kind of Object.values(artifacts))
        for (const owed of await kind.pending(work, session)) {
          if (deps.stopped()) return;
          await turn(work, owed);
        }
  }
  // One pass at a time (chained, none skipped): two turns of the same comment at once could each read it absent and send it twice.
  let chain: Promise<void> = Promise.resolve();
  function serial() {
    const next = chain.then(() => (deps.stopped() ? undefined : everyComment()));
    chain = next.catch(() => {});
    return next;
  }

  return {
    /** One pass; persistence failures propagate, adapter failures are outcomes. */
    pass: serial,
    /** A pass right after a comment was recorded (a Question), not awaited by whoever recorded it. */
    kick() {
      void serial().catch(() => {});
    },
    /** Settles once the passes already asked for are done. */
    idle: () => chain,
  };
}
