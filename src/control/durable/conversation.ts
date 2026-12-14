import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { ReportTarget, TicketRef, TrackerKind } from '../../issue-tracker/index.js';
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
import { builderNoteOwed } from '../rules/builder-notes.js';
import { hasImpediment } from '../rules/cycles.js';
import { repositoryRemovedImpediment } from '../rules/definition-removal.js';
import { noticeDestination } from '../rules/notices.js';
import type { IncorporationReport, QuestionView } from '../types.js';
import { loadWork, type WorkRecord } from './work-record.js';
import { nextSequencedRef } from './references.js';
import { reportHistory, reportPullRequest } from './incorporation-reports.js';
import { mayOweNotices, noticeOwed, recordNotices } from './notices.js';
import { fixQuestionRef, questionPublished, questions, readQuestions } from './questions.js';
import { admissionRefusals, readCardRefusals, readRefusals, type CardRefusalRecord, type RefusalRecord } from './refusals.js';
import type { Session } from './store.js';

// The conversation seam: every comment the factory publishes on a tracker goes through ONE publication state machine
// (`rules/conversation.ts`), whatever the tracker. An adapter per destination reports facts and sends writes, as a `TriagePublisher`
// does; every decision is the pure rule's. The attempt is committed before the send, and the comment is confirmed only by a read, never by
// the answer of the send, so a restart, a lost answer or a killed controller all recover the same way: read, recognise the own copy,
// send only what is missing. The state of each comment lives in the artifact that publishes it.

/**
 * One comment to publish: its artifact kind, the artifact's identity (the reference the adapter marks it with), and its text. `ref`: the
 * short reference (`R-17`) of an adapter that heads its comments with one, fixed before the comment's first send.
 */
export type ConversationComment = {
  /**
   * `refusal`: the Notice of a refused admission; `cancellation`: the reply to `/factory cancel` on a Jira Card; `delivery`: the Delivery
   * report of a Jira Work; `note`: a Nota do Builder on the Work's Ticket.
   */
  kind: 'claim' | 'question' | 'notice' | 'refusal' | 'reply' | 'cancellation' | 'report' | 'delivery' | 'note';
  id: string;
  effectId: string;
  body: string;
  ref?: string;
};
/** What a Question's comment says, which each adapter writes in its destination's terms under the Question's short reference. */
export type QuestionText = { questionId: string; workId: string; executionId: string; question: string; context: string; ref: string | null };
/** What a Nota do Builder's comment says, which each adapter writes in its destination's terms, under the note's short reference. */
export type NoteText = { workId: string; executionId: string; text: string; ref: string | null };
/** A Work's own pull request on GitHub, where its Incorporation report goes. */
export type PullRequestDestination = Extract<ReportTarget, { kind: 'pull-request' }> & { tracker: 'github' };
/**
 * Where a comment goes, which chooses its adapter: a Ticket (a GitHub issue, or a pull request's conversation as GitHub serves it on the
 * issue comments endpoint, or a Jira Card), or the own pull request of an Incorporation report.
 */
export type ConversationDestination = TicketRef | PullRequestDestination;

/** What one destination's tracker gives the conversation (GitHub's in `conversation-github.ts`). It reports facts and sends writes. */
export type ConversationAdapter = {
  /** Characters of the comment's text the destination holds; a larger one is never sent. */
  commentLimit: number;
  /** Lines one comment may have, where the tracker stores a block per line; absent = any. */
  commentMaxLines?: number;
  /** The format the adapter sends the text in. */
  format: 'markdown' | 'adf';
  /** The adapter heads each comment with its short reference (`ref`), which the installation hands out once, before the first send. */
  referenced?: boolean;
  /** A fresh read of the destination's comments: the own copies of the comment's reference, and whether the read was complete. */
  read(destination: ConversationDestination, comment: ConversationComment): Promise<ConversationRead>;
  /** ONE send of the comment under its reference; `accepted` proves nothing until a read shows the comment. */
  send(destination: ConversationDestination, comment: ConversationComment): Promise<ConversationSent>;
  /** The text of a Question's comment on this adapter's destination. */
  questionBody(text: QuestionText): string;
  /** The text of a Nota do Builder's comment on this adapter's destination. */
  noteBody(text: NoteText): string;
};

type Tx = Parameters<Parameters<Session['commit']>[0]>[0];
/**
 * A comment's publication as its artifact holds it now, whether it is still owed, and what its first publication also records. `holder`:
 * where the artifact keeps the comment's short reference, for an artifact an adapter may head with one.
 */
type Located = {
  publication: ConversationPublication;
  owed: boolean;
  /** In the commit of its first publication: the instant, and when the tracker created the comment, where it tells. */
  published?(at: string, createdAt?: string): void;
  holder?: { ref?: string };
};
/** A comment where it goes, its publication and whether it is owed as listed, and how a commit finds it again (null once its artifact is gone). */
type Owed = {
  comment: ConversationComment;
  destination: ConversationDestination;
  publication: ConversationPublication;
  owed: boolean;
  /** The comment's text as the destination's adapter writes it, for a kind whose text the adapter words (its `body` until then). */
  compose?(adapter: ConversationAdapter): string;
  /** The prefix of the comment's short reference (`R` of `R-17`), for an adapter that heads its comments with one. */
  prefix?: string;
  locate(tx: Tx): Promise<Located | null>;
};
/** A comment of a Work as one kind of artifact lists it, with whether it is owed as listed (a null destination is not this seam's). */
type Listed = {
  comment: ConversationComment;
  destination: ConversationDestination | null;
  publication: ConversationPublication;
  owed: boolean;
  compose?(adapter: ConversationAdapter): string;
};
/**
 * One kind of artifact of a Work the conversation publishes: the comments a Work still has to publish or decide, and, in a Work read inside
 * a commit, one of them located by its identity. A new kind of artifact is one more entry of `artifacts`.
 */
type ArtifactKind = {
  /** The prefix of the short reference of a comment of this kind (`R` of `R-17`), for an adapter that heads its comments with one. */
  prefix?: string;
  pending(work: WorkRecord, session: Session): Promise<Listed[]>;
  locate(tx: Tx, work: WorkRecord, id: string): Promise<Located | null>;
};

/** The comment of an artifact still to publish or decide, as listed: none once its publication is settled. */
function pendingComment<D extends ConversationDestination | null>(
  kind: ConversationComment['kind'],
  id: string,
  artifact: { publication: ConversationPublication; body: string; ref?: string | undefined },
  destination: D,
  owed: boolean,
): { comment: ConversationComment; destination: D; publication: ConversationPublication; owed: boolean }[] {
  const { publication, body, ref } = artifact;
  if (!conversationPending(publication)) return [];
  return [{ comment: { kind, id, effectId: publication.effectId, body, ...(ref ? { ref } : {}) }, destination, publication, owed }];
}

/** Where the report goes, as a destination: the own pull request, or the Work's Ticket (a Jira Card too). */
function reportDestination(work: WorkRecord, report: IncorporationReport): ConversationDestination {
  const pullRequest = reportPullRequest(work, report);
  return pullRequest ? { ...pullRequest, tracker: 'github' } : work.ticket;
}

/** The Claim on the Work's Ticket, owed while the Work is open with its label. */
const claims: ArtifactKind = {
  prefix: 'R',
  pending: async work => (claimPending(work.claim) ? pendingComment('claim', work.claim.claimId, work.claim, work.ticket, claimOwed(work)) : []),
  locate: async (_tx, work, id) => (work.claim?.claimId === id ? { publication: work.claim.publication, owed: claimOwed(work), holder: work.claim } : null),
};

/** A Question's comment is owed while the Question waits for its answer and its Work is open. */
const questionOwed = (question: QuestionView, work: WorkRecord) => question.state === 'open' && work.result === 'open';
/** What a Question's comment says under its short reference, for the adapter of its destination to word. */
function questionText(question: QuestionView, ref: string | null): QuestionText {
  const { questionId, workId, executionId, content } = question;
  return { questionId, workId, executionId, question: content.question, context: content.context, ref };
}
/**
 * A Question on its Ticket or Card. Its short reference is fixed before its first send, so the published Question shows the command to copy.
 * Once published, the Work's comment listing starts after it, and on a Card only a comment Jira created later may answer it.
 */
const questionComments: ArtifactKind = {
  async pending(work, session) {
    const owed: Listed[] = [];
    for (const question of await readQuestions(session, work)) {
      const { destination, publication } = question;
      if (!conversationPending(publication)) continue;
      const fixed = question.github?.ref ?? question.jira?.ref;
      const ref = fixed ?? (questionOwed(question, work) ? await fixQuestionRef(session, question.questionId) : null);
      const text = questionText(question, ref);
      const comment: ConversationComment = { kind: 'question', id: question.questionId, effectId: publication.effectId, body: '', ...(ref ? { ref } : {}) };
      const compose = (adapter: ConversationAdapter) => adapter.questionBody(text);
      owed.push({ comment, destination: destination.ticket, publication, owed: questionOwed(question, work), compose });
    }
    return owed;
  },
  async locate(tx, work, id) {
    const question = (await tx.doc(questions, id, null)).question;
    if (!question || question.workId !== work.work_id) return null;
    return {
      publication: question.publication,
      owed: questionOwed(question, work),
      published(at, createdAt) {
        questionPublished(work, id, question.publication.comment!, at);
        if (question.jira) question.jira.publishedAt = createdAt ?? null;
      },
    };
  },
};
/**
 * The Notices, on the Work's Ticket (a Jira Card too) or on its own pull request (of any Work: the destination chooses the adapter). Owed
 * while the Work still owes its Impediment.
 */
const notices: ArtifactKind = {
  prefix: 'A',
  pending: async work =>
    (work.notices ?? []).flatMap(notice => pendingComment('notice', notice.noticeId, notice, noticeDestination(work, notice), noticeOwed(work, notice))),
  locate: async (_tx, work, id) => {
    const notice = work.notices?.find(item => item.noticeId === id);
    return notice ? { publication: notice.publication, owed: noticeOwed(work, notice), holder: notice } : null;
  },
};
/** The replies to `/factory` commands of a GitHub Ticket, on that Ticket: always owed once recorded. */
const replies: ArtifactKind = {
  pending: async work => (work.feedback?.replies ?? []).flatMap(reply => pendingComment('reply', reply.replyId, reply, work.ticket, true)),
  locate: async (_tx, work, id) => {
    const reply = work.feedback?.replies?.find(item => item.replyId === id);
    return reply ? { publication: reply.publication, owed: true } : null;
  },
};
/** The replies to the `/factory` comments of a Jira Card, on that Card, under the reference their receipts name: always owed once recorded. */
const cardReplies: ArtifactKind = {
  pending: async work =>
    (work.cardReplies ?? []).flatMap(reply => pendingComment(reply.cancel ? 'cancellation' : 'reply', reply.replyId, reply, work.ticket, true)),
  locate: async (_tx, work, id) => {
    const reply = work.cardReplies?.find(item => item.replyId === id);
    return reply ? { publication: reply.publication, owed: true } : null;
  },
};
/**
 * The Incorporation reports, on the Work's own pull request (whatever its tracker) or on its Ticket (a Jira Card too): always owed, never
 * withdrawn; the first publication enters the Work history.
 */
const reports: ArtifactKind = {
  prefix: 'I',
  pending: async work =>
    (work.incorporationReports ?? []).flatMap(report => pendingComment('report', report.reportId, report, reportDestination(work, report), true)),
  locate: async (_tx, work, id) => {
    const report = work.incorporationReports?.find(item => item.reportId === id);
    if (!report) return null;
    const url = () => report.publication.comment?.url ?? report.reportId;
    return {
      publication: report.publication,
      owed: true,
      published: () => reportHistory(work, 'incorporation-report-published', report, url()),
      holder: report,
    };
  },
};
/**
 * The Notas do Builder, on the Work's Ticket (a Jira Card too): one comment each, owed until the Work is cancelled and never edited. A note
 * whose Work was cancelled is withdrawn before anything is sent.
 */
const builderNotes: ArtifactKind = {
  prefix: 'N',
  pending: async work =>
    (work.builderNotes ?? []).flatMap(note => {
      const held = builderNoteOwed(work);
      return pendingComment(
        'note',
        note.noteId,
        { publication: note.publication, body: note.text, ...(note.ref ? { ref: note.ref } : {}) },
        work.ticket,
        held,
      ).map(listed => ({
        ...listed,
        compose: (adapter: ConversationAdapter) =>
          adapter.noteBody({ workId: work.work_id, executionId: note.executionId, text: note.text, ref: note.ref ?? null }),
      }));
    }),
  locate: async (_tx, work, id) => {
    const note = (work.builderNotes ?? []).find(item => item.noteId === id);
    return note ? { publication: note.publication, owed: builderNoteOwed(work), holder: note } : null;
  },
};
/** The Delivery report of a Jira Work, on its Card, headed by the Work's reference: once per Work, always owed, never withdrawn. */
const deliveries: ArtifactKind = {
  pending: async work => (work.deliveryReport ? pendingComment('delivery', work.work_id, work.deliveryReport, work.ticket, true) : []),
  locate: async (_tx, work) => (work.deliveryReport ? { publication: work.deliveryReport.publication, owed: true } : null),
};
const artifacts: readonly ArtifactKind[] = [claims, questionComments, notices, replies, cardReplies, reports, deliveries, builderNotes];

/** The comments of a Work still to publish or decide, each found again in its Work inside a commit. */
async function workComments(work: WorkRecord, session: Session): Promise<Owed[]> {
  const owed: Owed[] = [];
  for (const kind of artifacts)
    for (const { comment, destination, publication, owed: still, compose } of await kind.pending(work, session))
      if (destination)
        owed.push({
          comment,
          destination,
          publication,
          owed: still,
          ...(compose ? { compose } : {}),
          ...(kind.prefix ? { prefix: kind.prefix } : {}),
          locate: async (tx: Tx) => {
            const current = await loadWork(tx, work.work_id);
            return current ? kind.locate(tx, current, comment.id) : null;
          },
        });
  return owed;
}
/**
 * The Notices of the refused Tickets and Jira Cards (`book`: where the refusal record keeps them), on those Tickets: owed while the refusal
 * still stands for the reason each one tells.
 */
function refusalComments(records: readonly (RefusalRecord | CardRefusalRecord)[], book: 'tickets' | 'cards'): Owed[] {
  return records.flatMap(record =>
    record.notices.flatMap(notice =>
      pendingComment('refusal', notice.noticeId, notice, record.ticket, record.current?.reasonKey === notice.key).map(listed => ({
        ...listed,
        locate: async (tx: Tx) => {
          const current = (await tx.doc(admissionRefusals))[book]?.[record.ticketKey];
          const found = current?.notices.find(item => item.noticeId === notice.noticeId);
          return current && found ? { publication: found.publication, owed: current.current?.reasonKey === found.key } : null;
        },
      })),
    ),
  );
}

/** The comment's short reference, handed out once by the installation when its artifact holds one and has none yet. */
async function fixRef(tx: Tx, owed: Owed, found: Located) {
  const { holder } = found;
  if (holder && !holder.ref && owed.prefix) holder.ref = await nextSequencedRef(tx, owed.prefix);
}

/** When the tracker created the copy a read found, where it tells. */
const createdOf = (outcome: ConversationOutcome) =>
  outcome.kind === 'read' && outcome.read.kind === 'complete' ? outcome.read.copies[0]?.createdAt : undefined;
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
  /**
   * One outcome on the comment's publication, in a commit that finds its artifact again; null when the outcome no longer applies. A send that
   * begins for an adapter that heads its comments with a short reference fixes the comment's reference first, in the same commit.
   */
  function record(owed: Owed, outcome: (still: boolean) => ConversationOutcome, referenced = false) {
    return session.commit(async tx => {
      const found = await owed.locate(tx);
      if (!found) return null;
      const now = clock();
      const before = found.publication.state;
      const happened = outcome(found.owed);
      const next = conversationTransition(found.publication, happened, now);
      if (!next) return null;
      Object.assign(found.publication, next);
      if (next.state === 'published' && before !== 'published') found.published?.(now.at, createdOf(happened));
      if (referenced && next.state === 'attempting') await fixRef(tx, owed, found);
      return { ...next, ref: found.holder?.ref };
    }, BACKGROUND_CONTEXT);
  }
  /** A fresh read of the destination, recorded on the comment's publication. */
  async function read(adapter: ConversationAdapter, owed: Owed) {
    const observed = await adapter.read(owed.destination, owed.comment).catch(unexpectedRead);
    return record(owed, () => ({ kind: 'read', read: observed }));
  }
  /** The attempt committed before ONE send, and the send confirmed only by the read that follows it. */
  async function send(adapter: ConversationAdapter, owed: Owed) {
    const { comment } = owed;
    const begin = (still: boolean): ConversationOutcome => ({ kind: 'begin', owed: still, fits: fits(adapter, comment.body) });
    const begun = await record(owed, begin, adapter.referenced);
    if (begun?.state !== 'attempting') return;
    const referenced: Owed = { ...owed, comment: { ...comment, ...(begun.ref ? { ref: begun.ref } : {}) } };
    const sent = await adapter.send(owed.destination, referenced.comment).catch(unexpectedSend);
    const after = await record(owed, () => ({ kind: 'sent', sent }));
    if (after?.state === 'attempting') await read(adapter, referenced);
  }
  /** One comment: a read when its send may have gone out, then at most one send (or its withdrawal, when it is no longer owed). */
  async function turn(listed: Owed) {
    const adapter = deps.adapters[listed.destination.tracker];
    if (!adapter) return;
    const owed = listed.compose ? { ...listed, comment: { ...listed.comment, body: listed.compose(adapter) } } : listed;
    const publication = awaitsRead(owed.publication, clock().at) ? await read(adapter, owed) : owed.publication;
    if (publication && mayBegin(publication, clock().at, owed.owed) && !deps.stopped()) await send(adapter, owed);
  }
  /** The intent of each Notice a Work owes (one in its cycle, or an ended one its label did not restart), recorded before any is published. */
  async function recordOwedNotices() {
    for (const work of await deps.readWorks()) {
      if (deps.stopped()) return;
      if (mayOweNotices(work)) await recordNotices(session, work.work_id);
    }
  }

  /**
   * A Work whose repository left the Factory definition in force reads and writes nothing of it, its comments on that Ticket or own pull
   * request included: what it still owes waits for the repository to come back.
   */
  const readable = (work: WorkRecord) => !hasImpediment(work, repositoryRemovedImpediment);

  /** Every comment still to publish or decide, one turn each. */
  async function everyComment() {
    await recordOwedNotices();
    for (const work of await deps.readWorks()) {
      if (!readable(work)) continue;
      for (const owed of await workComments(work, session)) {
        if (deps.stopped()) return;
        await turn(owed);
      }
    }
    for (const owed of [...refusalComments(await readRefusals(session), 'tickets'), ...refusalComments(await readCardRefusals(session), 'cards')]) {
      if (deps.stopped()) return;
      await turn(owed);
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
