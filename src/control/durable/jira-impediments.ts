import { randomUUID } from 'node:crypto';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { defineDoc } from '@earendil-works/pi-durable';
import type { JiraTicketRef } from '../../issue-tracker/index.js';
import type { JiraNoticeStatus, TicketSource } from '../types.js';
import { ticketKey } from '../rules/admission.js';
import type { JiraEvaluation, JiraReason } from '../rules/jira-admission.js';
import { headedBody, impedimentComment, impedimentNotice, type NoticeDecision } from '../rules/jira-notices.js';
import { readJiraComments, type JiraCommentEffect } from './jira-comments.js';
import type { JiraCandidateEvaluation, JiraSourceEvaluation } from './jira-evaluation.js';
import { admissionRefusals, cardNotified, recordCardRefusal, type CardRefusalRecord } from './refusals.js';
import type { Session } from './store.js';

// Jira ticket 05 (spec §3 step 4): pre-admission impediments of Jira Cards, indexed by Ticket and reason, WITHOUT a Work. A blocked Card
// whose intent (label just re-read) and audience are confirmed is told why and how to correct it, once per impediment; anything else is a
// local diagnosis visible in the Control's status. The Notice that tells the Card lives in the admission refusal record, as a refused
// Ticket's, and the conversation seam publishes it while the Card is refused for its reason.

type JiraSource = Extract<TicketSource, { tracker: 'jira' }>;
export type JiraImpedimentRecord = {
  ticketKey: string;
  ticket: JiraTicketRef;
  /** Latest fresh evaluation and what it led to; `reasons` include local-only diagnosis (neighbour identity) and are never posted. */
  latest: {
    at: string;
    observedAt: string;
    decision: JiraEvaluation['decision'];
    reasonKey: string | null;
    notice: NoticeDecision['kind'];
    localCode: string | null;
    reasons: JiraReason[];
  };
  /** Before storage format 9: the reason key of the last notice intended, and its Jira comments (the refusal record holds the Notices now). */
  notified?: string | null;
  effects?: string[];
  history: { at: string; decision: JiraEvaluation['decision']; reasonKey: string | null; notice: NoticeDecision['kind'] }[];
};
/** Storage format 3 document: pre-admission impediments by Jira Ticket key (never a fictitious Work). */
export const jiraImpediments = defineDoc<{ tickets: Record<string, JiraImpedimentRecord> }>({
  kind: 'factory.jira-impediment',
  version: 1,
  scope: 'session',
  initial: () => ({ tickets: {} }),
  checkpointWhen: () => true,
});
const keep = <T>(items: T[]) => items.slice(-20);

/**
 * Records ONE fresh evaluation of a Jira Card and, in the same commit, the Card's refusal with the intent of its Notice when the rule says to
 * tell it. The rule
 * confirms the audience only from observed facts: here, that the evaluation re-read this Card by ID from this source's site and project
 * (a route was computed, so the read succeeded and the label was present); the text check is the rule's. Otherwise nothing is told.
 */
export async function recordJiraImpediment(session: Session, source: JiraSource, candidate: JiraCandidateEvaluation): Promise<NoticeDecision> {
  const key = ticketKey(candidate.ticket);
  const cardReread = candidate.route !== null && candidate.ticket.siteId === source.siteId;
  return session.commit(async tx => {
    const document = await tx.doc(jiraImpediments);
    const refusals = await tx.doc(admissionRefusals);
    // Assigned, then read back: the document tracks what is written through it, never a detached object.
    refusals.cards ??= {};
    const cards = refusals.cards;
    const previous = document.tickets[key];
    const decision = impedimentNotice({ evaluation: candidate.evaluation, cardReread, notified: cardNotified(cards[key]) });
    const at = new Date().toISOString();
    const record: JiraImpedimentRecord = previous ?? { ticketKey: key, ticket: candidate.ticket, latest: undefined!, history: [] };
    record.ticket = candidate.ticket;
    record.latest = {
      at,
      observedAt: candidate.observedAt,
      decision: candidate.evaluation.decision,
      reasonKey: decision.reasonKey,
      notice: decision.kind,
      localCode: decision.kind === 'local' ? decision.code : null,
      reasons: candidate.evaluation.reasons.slice(0, 20),
    };
    const last = record.history.at(-1);
    if (!last || last.decision !== candidate.evaluation.decision || last.reasonKey !== decision.reasonKey || last.notice !== decision.kind) {
      record.history = keep([...record.history, { at, decision: candidate.evaluation.decision, reasonKey: decision.reasonKey, notice: decision.kind }]);
    }
    const refusal = cardRefusal(decision, randomUUID());
    if (refusal) recordCardRefusal(cards, candidate.ticket, refusal, at);
    document.tickets[key] = record;
    return decision;
  }, BACKGROUND_CONTEXT);
}

/**
 * What a decision says of the Card's refusal: told (its Notice under a reference of its own), standing, or gone; null while the Card's
 * impediment could not be evaluated (the Notice already recorded is kept for later).
 */
function cardRefusal(decision: NoticeDecision, id: string): Parameters<typeof recordCardRefusal>[2] | null {
  if (decision.kind === 'notify') {
    const ref = `I-${id.slice(0, 8)}`;
    return { kind: 'tell', reasonKey: decision.reasonKey, ref, body: headedBody(impedimentComment({ ref, steps: decision.steps })) };
  }
  if (decision.reasonKey !== null) return { kind: 'stands', reasonKey: decision.reasonKey };
  return decision.kind === 'local' && (decision.code === 'JIRA_NOTICE_NOT_CANDIDATE' || decision.code === 'JIRA_NOTICE_ELIGIBLE') ? { kind: 'gone' } : null;
}

export type JiraNoticeRound = { decisions: { ticket: JiraTicketRef; notice: NoticeDecision }[] };
/**
 * Entry point for the poller (Jira tickets 04/10): after `evaluateJiraSource` (or one `evaluateJiraTicket`), record each refused or
 * unverifiable Card and, with it, the Notice the rule allows; the conversation seam tells it. Eligible Cards are recorded too (their unsent
 * Notice is withdrawn); admitting them is ticket 04's. Callers run one round at a time.
 */
export async function noticeJiraImpediments(input: {
  session: Session;
  source: JiraSource;
  evaluation: JiraSourceEvaluation | { kind: 'candidates'; candidates: JiraCandidateEvaluation[] };
  stopped?: () => boolean;
}): Promise<JiraNoticeRound> {
  const candidates = input.evaluation.kind === 'unavailable' ? [] : input.evaluation.candidates;
  const decisions: JiraNoticeRound['decisions'] = [];
  for (const candidate of candidates) {
    if (input.stopped?.()) break;
    decisions.push({ ticket: candidate.ticket, notice: await recordJiraImpediment(input.session, input.source, candidate) });
  }
  return { decisions };
}

export type JiraNoticesView = {
  impediments: (Pick<JiraImpedimentRecord, 'ticket'> &
    Pick<JiraImpedimentRecord['latest'], 'at' | 'decision' | 'reasonKey' | 'notice' | 'localCode'> & {
      notified: string | null;
      reasons: string[];
      told: JiraNoticeStatus['impediments'][number]['told'];
    })[];
  comments: Pick<JiraCommentEffect, 'effectId' | 'logicalRef' | 'destination' | 'state' | 'comment' | 'diagnostic' | 'purpose'>[];
};
/** Local diagnosis for status/inspection: every recorded Card (reason codes only) and every Jira comment effect with its state. */
export async function readJiraNotices(session: Session): Promise<JiraNoticesView> {
  // The documents are read together (one round of the Session's read line; status reads race nothing else).
  const [document, effects, refusals] = await Promise.all([
    session.snapshot(jiraImpediments, BACKGROUND_CONTEXT),
    readJiraComments(session),
    session.snapshot(admissionRefusals, BACKGROUND_CONTEXT),
  ]);
  const cards = refusals?.cards ?? {};
  const impediments = Object.values(document?.tickets ?? {})
    .sort((a, b) => a.ticketKey.localeCompare(b.ticketKey))
    .map(record => ({
      ticket: record.ticket,
      notified: cardNotified(cards[record.ticketKey]),
      told: toldOf(cards[record.ticketKey]),
      at: record.latest.at,
      decision: record.latest.decision,
      reasonKey: record.latest.reasonKey,
      notice: record.latest.notice,
      localCode: record.latest.localCode,
      reasons: record.latest.reasons.map(reason => reason.code),
    }));
  const comments = effects.map(({ effectId, logicalRef, destination, state, comment, diagnostic, purpose }) => ({
    effectId,
    logicalRef,
    destination,
    state,
    comment,
    diagnostic,
    purpose,
  }));
  return { impediments, comments };
}

/** The Notice that tells the Card's refusal now, as `status` shows a refused Ticket's: its reference, state and link; null while none does. */
function toldOf(record: CardRefusalRecord | undefined) {
  const notice = record?.current && record.notices.findLast(item => item.key === record.current!.reasonKey && item.publication.state !== 'withdrawn');
  return notice ? { ref: notice.ref, state: notice.publication.state, url: notice.publication.comment?.url ?? null } : null;
}

/** Status section (absent while no Jira Card was ever evaluated): the recorded Cards and the Jira comments not yet published. */
export async function jiraNoticeStatus(session: Session): Promise<{ jiraNotices?: JiraNoticeStatus }> {
  const view = await readJiraNotices(session);
  if (!view.impediments.length && !view.comments.length) return {};
  return {
    jiraNotices: {
      impediments: view.impediments.slice(-50),
      published: view.comments.filter(item => item.state === 'published').length,
      unpublished: view.comments.filter(item => item.state !== 'published').slice(-50),
    },
  };
}
