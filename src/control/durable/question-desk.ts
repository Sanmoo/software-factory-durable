import type { IssueTracker } from '../../issue-tracker/index.js';
import { claimPending } from '../rules/claims.js';
import {
  countedFailures,
  publicationDue,
  publicationNotBefore,
  questionCommentBody,
  questionNeedsDiscovery,
  questionPublishAllowed,
} from '../rules/questions.js';
import type { QuestionView } from '../types.js';
import type { WorkRecord } from './admission.js';
import { fixGitHubQuestionRef, readQuestions, recordInputsCursor, recordPublication } from './questions.js';
import { ingestComment, recordReplyPublication, type ReplyUpdate } from './feedback.js';
import { recordClaimPublication } from './claims.js';
import { mayOweNotices, recordNoticePublication, recordNotices } from './notices.js';
import { noticeDestination } from '../rules/notices.js';
import { readRefusals, recordRefusalPublication } from './refusals.js';
import { githubReportTarget } from './incorporation-reports.js';
import { recordReportPublication } from './incorporation-report-publication.js';
import type { Session } from './store.js';

const maxKnownFailures = 5;

type QuestionSearch = Awaited<ReturnType<IssueTracker['findQuestion']>> | undefined;
type ReplySearch = Awaited<ReturnType<NonNullable<IssueTracker['findReply']>>> | undefined;
type PostResult = Awaited<ReturnType<IssueTracker['postComment']>> | undefined;
type PublicationUpdate = Parameters<typeof recordPublication>[2];
/** A reply, a Notice or a Claim to publish: its publication and the operations on it. */
type OwnComment = {
  publication: { state: string; failures: number; notBefore?: string | null | undefined };
  /** Known failures after which it is no longer attempted (a Claim is attempted on each pass while its Work exists). */
  maxFailures?: number;
  record(update: ReplyUpdate): Promise<string>;
  find?(): Promise<ReplySearch>;
  post(): Promise<PostResult>;
};
const githubWork = (work: WorkRecord): work is WorkRecord & { ticket: { tracker: 'github' } } => work.ticket.tracker === 'github';

/** The discovery of a Question's marker, as its publication records it: only one complete candidate is a discovery. */
function questionDiscoveryUpdate(search: QuestionSearch): PublicationUpdate {
  if (!search || search.kind !== 'observed')
    return { kind: 'discovery' as const, outcome: 'discovery-incomplete' as const, code: search?.code ?? 'TRACKER_UNEXPECTED_FAILURE' };
  if (search.candidates.length === 1)
    return {
      kind: 'discovery' as const,
      outcome: 'discovered' as const,
      comment: { commentId: search.candidates[0]!.commentId, url: search.candidates[0]!.url },
    };
  return search.candidates.length === 0
    ? { kind: 'discovery' as const, outcome: 'absent' as const }
    : { kind: 'discovery' as const, outcome: 'multiple' as const };
}

/** When a POST GitHub refused for a while (nothing sent) is attempted again, as recorded; null for any other outcome. */
function waitOf(result: PostResult, nowMs: number): string | null {
  const notBefore = result?.kind === 'failed' ? publicationNotBefore(result, nowMs) : null;
  return notBefore === null ? null : new Date(notBefore).toISOString();
}
const waitStep = (notBefore: string) => `GitHub refused it for a while (its rate limit); nothing was sent. It is published again after ${notBefore}.`;

/** The outcome of a Question's POST, as its publication records it; no answer from the adapter is an unknown outcome. */
function questionPublicationResult(result: PostResult, revocation: { revocation?: string }, nowMs: number): PublicationUpdate {
  if (!result)
    return { kind: 'result', outcome: 'unknown', code: 'TRACKER_UNEXPECTED_FAILURE', nextStep: 'Unexpected adapter failure; discover before republishing.' };
  if (result.kind === 'published') return { kind: 'result', outcome: 'published', comment: { commentId: result.commentId, url: result.url }, ...revocation };
  if (result.kind === 'unknown') return { kind: 'result', outcome: 'unknown', code: result.code, nextStep: result.nextStep, ...revocation };
  const notBefore = waitOf(result, nowMs);
  return { kind: 'result', outcome: 'failed', code: result.code, nextStep: notBefore ? waitStep(notBefore) : result.nextStep, notBefore, ...revocation };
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
 * Question publication and answer ingestion inside the existing owner loop (after each polling iteration; no scheduler/broker).
 * Publication: intent (already committed with the Question) -> attempt commit -> postComment -> observation commit. After an
 * unknown outcome or an attempt interrupted by a crash, the marker is DISCOVERED first; an incomplete search never proves absence, several
 * candidates are never chosen and a complete empty search after a possible send is `unconfirmed`, never a repost. Ingestion: complete comment listings of Works with open Questions; strict `/factory` prefix,
 * developers' human accounts and this Work's own Ticket only. Replies and Notices follow the same discipline. No path launches anything.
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
  /** Whether a Question in `state` may be POSTed now: within the bound of known failures and past any wait for GitHub. */
  const sendable = (publication: QuestionView['publication'], state: QuestionView['publication']['state']) =>
    questionPublishAllowed(state, countedFailures(publication.attempts), maxKnownFailures) && due(publication.notBefore);
  let chain: Promise<void> = Promise.resolve();
  const unexpected = () => undefined;

  async function publishPending() {
    for (const work of await deps.readWorks()) {
      // Ticket 27/25: a Work that is no longer open (cancelled, delivered, closed) gets NO new POST, but a POST that may already have been
      // sent is still DISCOVERED (safe read): late effects of a cancellation are reconciled, never repeated.
      const open = work.result === 'open';
      for (const question of await readQuestions(session, work)) {
        if (deps.stopped()) return;
        if (question.state === 'answered' || question.destination.kind !== 'issue') continue;
        // The GitHub desk publishes only on GitHub origins; another origin's Questions wait for its own publisher (never redirected).
        if (question.destination.ticket.tracker !== 'github') continue;
        if (!open && !questionNeedsDiscovery(question.publication.state)) continue;
        let state = question.publication.state;
        const ticket = question.destination.ticket;
        if (questionNeedsDiscovery(state)) {
          const search = await tracker.findQuestion(ticket, question.questionId).catch(unexpected);
          const update = questionDiscoveryUpdate(search);
          const next = await recordPublication(session, question.questionId, update);
          if (next === 'stale') continue;
          state = next;
        }
        if (!open || !sendable(question.publication, state) || deps.stopped()) continue;
        // The short reference is fixed before the first POST, so the published Question shows the command to copy.
        const ref = await fixGitHubQuestionRef(session, question.questionId);
        if ((await recordPublication(session, question.questionId, { kind: 'begin' })) !== 'attempting') continue;
        const body = questionCommentBody({
          questionId: question.questionId,
          workId: question.workId,
          executionId: question.executionId,
          question: question.content.question,
          context: question.content.context,
          ref,
        });
        const result = await tracker
          .postComment(
            ticket,
            { kind: 'question', questionId: question.questionId, body },
            { effectId: question.publication.effectId, questionId: question.questionId },
          )
          .catch(unexpected);
        const revocation = result?.revocation ? { revocation: result.revocation } : {};
        await recordPublication(session, question.questionId, questionPublicationResult(result, revocation, now()));
      }
    }
  }

  /** Whether a comment whose earlier POSTs failed may be POSTed again now: within its bound and past any wait for GitHub. */
  const retriable = (comment: OwnComment, state: string) =>
    state === 'failed' && comment.publication.failures < (comment.maxFailures ?? maxKnownFailures) && due(comment.publication.notBefore);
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

  /**
   * The Claim of each GitHub Work on its Ticket, recorded at admission: published once, withdrawn when no longer owed, and a failure does not
   * stop the Work nor become an Impediment: it is attempted again on each pass.
   */
  async function publishClaims() {
    for (const work of await deps.readWorks()) {
      if (deps.stopped()) return;
      const claim = work.claim;
      if (!githubWork(work) || !claimPending(claim)) continue;
      const { claimId, body, publication } = claim;
      await publishOwn({
        publication,
        maxFailures: Infinity,
        record: update => recordClaimPublication(session, work.work_id, update),
        ...(tracker.findClaim ? { find: () => tracker.findClaim!(work.ticket, claimId) } : {}),
        post: () => tracker.postComment(work.ticket, { kind: 'claim', claimId, body }, { effectId: publication.effectId, claimId }),
      });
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
        await publishClaims();
        await publishPending();
        await ingestAnswers();
        await publishReplies();
        await publishNotices();
        await publishRefusalNotices();
        await publishIncorporationReports();
      }),
    /** Publication right after a Question commit, independent of cessation (not awaited by the worker ACK). */
    kick() {
      void serial(publishPending).catch(() => {});
    },
    idle: () => chain,
  };
}
