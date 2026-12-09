import type { IssueTracker } from '../../issue-tracker/index.js';
import { publicationDue, publicationNotBefore } from '../rules/questions.js';
import type { WorkRecord } from './admission.js';
import { readQuestions, recordInputsCursor } from './questions.js';
import { ingestComment, recordReplyPublication, type ReplyUpdate } from './feedback.js';
import { mayOweNotices, recordNoticePublication, recordNotices } from './notices.js';
import { noticeDestination } from '../rules/notices.js';
import { readRefusals, recordRefusalPublication } from './refusals.js';
import { githubReportTarget } from './incorporation-reports.js';
import { recordReportPublication } from './incorporation-report-publication.js';
import type { Session } from './store.js';

const maxKnownFailures = 5;

type ReplySearch = Awaited<ReturnType<NonNullable<IssueTracker['findReply']>>> | undefined;
type PostResult = Awaited<ReturnType<IssueTracker['postComment']>> | undefined;
/** A reply or a Notice to publish: its publication and the operations on it. */
type OwnComment = {
  publication: { state: string; failures: number; notBefore?: string | null | undefined };
  record(update: ReplyUpdate): Promise<string>;
  find?(): Promise<ReplySearch>;
  post(): Promise<PostResult>;
};
const githubWork = (work: WorkRecord): work is WorkRecord & { ticket: { tracker: 'github' } } => work.ticket.tracker === 'github';

/** When a POST GitHub refused for a while (nothing sent) is attempted again, as recorded; null for any other outcome. */
function waitOf(result: PostResult, nowMs: number): string | null {
  const notBefore = result?.kind === 'failed' ? publicationNotBefore(result, nowMs) : null;
  return notBefore === null ? null : new Date(notBefore).toISOString();
}

/** The discovery of a reply's or Notice's marker, as its publication records it. */
function replyDiscoveryUpdate(search: ReplySearch): ReplyUpdate {
  if (!search || search.kind !== 'observed') return { kind: 'undetermined', code: search?.code ?? 'TRACKER_UNEXPECTED_FAILURE' };
  if (search.candidates.length === 1) return { kind: 'discovered', comment: { commentId: search.candidates[0]!.commentId, url: search.candidates[0]!.url } };
  return search.candidates.length === 0 ? { kind: 'absent' } : { kind: 'undetermined', code: 'REPLY_MULTIPLE_CANDIDATES' };
}

/** The outcome of a reply's or Notice's POST, as its publication records it. */
function replyPublicationResult(result: PostResult, nowMs: number): ReplyUpdate {
  if (!result) return { kind: 'unknown', code: 'TRACKER_UNEXPECTED_FAILURE' };
  if (result.kind === 'published') return { kind: 'published', comment: { commentId: result.commentId, url: result.url } };
  if (result.kind === 'unknown') return { kind: 'unknown', code: result.code };
  return { kind: 'failed', code: result.code, notBefore: waitOf(result, nowMs) };
}

/** Ticket 23: a Work that has run at least once (own PR, correction or Execution) may carry `/factory repair` on its Ticket. */
const hasRun = (work: WorkRecord) => Boolean(work.pullRequest || work.correction || work.execution);

/** The comment-listing cursor the Work recorded, when it is one. */
function inputsCursorOf(work: WorkRecord) {
  const cursor = work.inputs?.cursor ?? null;
  return typeof cursor === 'number' ? cursor : null;
}

/**
 * Answer ingestion and the publication of replies, Notices, refusals and Incorporation reports inside the existing owner loop (after each
 * polling iteration; no scheduler/broker); the Questions are published by the conversation seam (`conversation.ts`). Ingestion: complete
 * comment listings of Works with open Questions; strict `/factory` prefix, developers' human accounts and this Work's own Ticket only.
 * Publication: intent -> attempt commit -> postComment -> observation commit; after an unknown outcome the marker is DISCOVERED first.
 * No path launches anything.
 */
export function createQuestionDesk(deps: {
  session: Session;
  tracker: IssueTracker;
  readWorks(): Promise<WorkRecord[]>;
  stopped(): boolean;
  /** The calendar a rate-limited publication waits on (default `Date.now()`). */
  now?(): number;
}) {
  const { session, tracker } = deps;
  const now = () => deps.now?.() ?? Date.now();
  /** Whether a publication's wait for GitHub is over now. */
  const due = (notBefore: string | null | undefined) => publicationDue(notBefore ? Date.parse(notBefore) : null, now());
  let chain: Promise<void> = Promise.resolve();
  const unexpected = () => undefined;

  /** Whether a comment whose earlier POSTs failed may be POSTed again now: within its bound and past any wait for GitHub. */
  const retriable = (comment: OwnComment, state: string) =>
    state === 'failed' && comment.publication.failures < maxKnownFailures && due(comment.publication.notBefore);
  /** One reply or Notice: discovery after doubt, then at most one POST of a comment never sent or whose earlier POSTs failed (bounded). */
  async function publishOwn(comment: OwnComment) {
    let state = comment.publication.state;
    if (state === 'attempting' || state === 'ambiguous') {
      if (!comment.find) return; // no discovery composed: never republish blindly
      state = await comment.record(replyDiscoveryUpdate(await comment.find().catch(unexpected)));
    }
    if (!(state === 'intended' || retriable(comment, state)) || deps.stopped()) return;
    if ((await comment.record({ kind: 'begin' })) !== 'attempting') return;
    await comment.record(replyPublicationResult(await comment.post().catch(unexpected), now()));
  }

  /** The replies to `/factory` commands, on the Work's Ticket, with the same effect discipline as Questions. */
  async function publishReplies() {
    for (const work of await deps.readWorks()) {
      if (!githubWork(work)) continue;
      for (const { replyId: id, body, publication } of work.feedback?.replies ?? []) {
        if (deps.stopped()) return;
        await publishOwn({
          publication,
          record: update => recordReplyPublication(session, work.work_id, id, update),
          ...(tracker.findReply ? { find: () => tracker.findReply!(work.ticket, id) } : {}),
          post: () => tracker.postComment(work.ticket, { kind: 'reply', replyId: id, body }, { effectId: publication.effectId, replyId: id }),
        });
      }
    }
  }

  /** The intent of each Notice a GitHub Work owes (one in its cycle, or an ended one its label did not restart), recorded before any is published. */
  async function recordOwedNotices() {
    for (const work of await deps.readWorks()) {
      if (deps.stopped()) return;
      if (githubWork(work) && mayOweNotices(work)) await recordNotices(session, work.work_id);
    }
  }

  /**
   * The Notices on GitHub: those of GitHub Works on their Tickets, and those told on a Work's own pull request, of any Work. The intent of
   * each one owed is recorded first, then each is published as a reply.
   */
  async function publishNotices() {
    await recordOwedNotices();
    for (const work of await deps.readWorks()) {
      for (const notice of work.notices ?? []) {
        if (deps.stopped()) return;
        const { noticeId: id, body, publication } = notice;
        const destination = noticeDestination(work, notice);
        if (!destination) continue;
        await publishOwn({
          publication,
          record: update => recordNoticePublication(session, work.work_id, id, update),
          ...(tracker.findNotice ? { find: () => tracker.findNotice!(destination, id) } : {}),
          post: () => tracker.postComment(destination, { kind: 'notice', noticeId: id, body }, { effectId: publication.effectId, noticeId: id }),
        });
      }
    }
  }

  /**
   * The Notices of the Tickets whose admission is refused, on those Tickets, as a Work's: the intent was recorded with the refusal, and a Notice
   * whose reason is gone is withdrawn before the attempt.
   */
  async function publishRefusalNotices() {
    for (const record of await readRefusals(session)) {
      for (const { noticeId: id, body, publication } of record.notices) {
        if (deps.stopped()) return;
        await publishOwn({
          publication,
          record: update => recordRefusalPublication(session, record.ticketKey, id, update),
          ...(tracker.findNotice ? { find: () => tracker.findNotice!(record.ticket, id) } : {}),
          post: () => tracker.postComment(record.ticket, { kind: 'notice', noticeId: id, body }, { effectId: publication.effectId, noticeId: id }),
        });
      }
    }
  }

  /**
   * The Incorporation reports, on the own pull request of the Work (whatever its tracker) or on its GitHub Ticket: the intent was recorded
   * with the link of the tip the reconciliation published; each is published once, discovered after doubt.
   */
  async function publishIncorporationReports() {
    if (!tracker.postReport) return;
    for (const work of await deps.readWorks()) {
      for (const report of work.incorporationReports ?? []) {
        if (deps.stopped()) return;
        const target = githubReportTarget(work, report);
        if (!target) continue;
        const { reportId, body, publication } = report;
        await publishOwn({
          publication,
          record: update => recordReportPublication(session, work.work_id, reportId, update),
          ...(tracker.findReport ? { find: () => tracker.findReport!(target, reportId) } : {}),
          post: () => tracker.postReport!(target, { reportId, body }, { effectId: publication.effectId, reportId }),
        });
      }
    }
  }

  async function ingestAnswers() {
    for (const work of await deps.readWorks()) {
      if (deps.stopped()) return;
      if (work.result !== 'open' || work.ticket.tracker !== 'github') continue;
      // Ticket 23: the Ticket also carries `/factory repair` once the Work has run at least once (answered, refused with its next step when
      // there is no own PR yet). A Work only admitted reads no comments (admission stays read-minimal); its later command is still eligible.
      const open = (await readQuestions(session, work)).some(question => question.state === 'open');
      if (!open && !hasRun(work)) continue;

      const inputs = await tracker.readInputs(work.ticket, inputsCursorOf(work)).catch(unexpected);
      // Unavailable/partial listing: no conclusion and the cursor does not move.
      if (!inputs || inputs.kind !== 'observed') continue;
      // The single ingestion of `/factory` comments (answers and repairs; ticket 23); unauthorized ones leave a bounded summary only.
      for (const comment of inputs.comments) await ingestComment(session, work, comment);
      await recordInputsCursor(session, work.work_id, inputs.cursor);
    }
  }

  // One pass at a time in this owner (chained, none skipped): a kick during a polling pass runs right after it.
  function serial(task: () => Promise<void>) {
    const next = chain.then(() => (deps.stopped() ? undefined : task()));
    chain = next.catch(() => {});
    return next;
  }
  return {
    /** Publication then ingestion; persistence failures propagate (the owner fails), adapter failures stay observations. */
    cycle: () =>
      serial(async () => {
        await ingestAnswers();
        await publishReplies();
        await publishNotices();
        await publishRefusalNotices();
        await publishIncorporationReports();
      }),
    idle: () => chain,
  };
}
