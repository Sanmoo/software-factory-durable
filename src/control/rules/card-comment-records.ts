import { jiraPublication, type StoredJiraComment } from './conversation-records.js';
import { reservedHeader } from './jira-notices.js';

// What `factory-storage-8-to-9` moves out of the Jira comment document besides the Claims' comments: the comments of a Jira Work's Notices,
// Incorporation reports, replies to its Card's `/factory` comments and Delivery report go onto the Work, and the Notices of the refused Cards
// onto the admission refusal record. Each comment keeps its reference, state, attempts, wait and diagnosis as its artifact's publication.

/** A Jira comment as `factory.jira-comment` v1 stores it, with what moving it reads of its purpose, destination and text. */
export type StoredCardComment = StoredJiraComment & {
  purpose: { kind: string; workId?: string; noticeId?: string; reportId?: string; request_id?: string; ticketKey?: string; reasonKey?: string };
  destination: { tracker: 'jira'; siteId: string; issueId: string; key: string; url: string };
  content: { header: string; lines: string[] };
};
/** The comments that move onto one Work, oldest first. */
export type CardComments = (workId: string) => readonly StoredCardComment[] | undefined;

const noCardComments: CardComments = () => undefined;

/** A Work as stored before the seam, in what the move reads and writes of it. */
type MovableWork = {
  work_id: string;
  notices?: { noticeId: string; ref?: string; publication: unknown }[];
  incorporationReports?: { reportId: string; ref?: string; publication: unknown }[];
  cardReplies?: unknown[];
  deliveryReport?: unknown;
};
const workKinds = new Set(['notice', 'incorporation-report', 'reply', 'delivery']);
const byRecorded = (a: StoredJiraComment, b: StoredJiraComment) => a.recordedAt.localeCompare(b.recordedAt);
/** Whether the Work still holds the artifact of the comment (a Notice or a report it kept), or takes it (a reply, its Delivery report). */
function holds(work: MovableWork, effect: StoredCardComment) {
  const { purpose } = effect;
  if (purpose.kind === 'notice') return (work.notices ?? []).some(item => item.noticeId === purpose.noticeId);
  if (purpose.kind === 'incorporation-report') return (work.incorporationReports ?? []).some(item => item.reportId === purpose.reportId);
  return workKinds.has(purpose.kind);
}

/**
 * The Jira comments that move onto the Works stored before the seam (`works`), by Work: the comment of each Notice and report the Work still
 * holds, every reply, and the latest Delivery report. Any other comment is left to `strandedJiraComments`.
 */
export function movedCardComments(effects: readonly StoredCardComment[], works: ReadonlyMap<string, MovableWork>): Map<string, StoredCardComment[]> {
  const moved = new Map<string, StoredCardComment[]>();
  for (const effect of [...effects].sort(byRecorded)) {
    const work = effect.purpose.workId === undefined ? undefined : works.get(effect.purpose.workId);
    if (!work || !holds(work, effect)) continue;
    const kept = (moved.get(work.work_id) ?? []).filter(item => effect.purpose.kind !== 'delivery' || item.purpose.kind !== 'delivery');
    moved.set(work.work_id, [...kept, effect]);
  }
  return moved;
}

const cancelled = (effect: StoredCardComment) => effect.content.header === reservedHeader('Cancelamento', effect.logicalRef);
/** The Delivery report's reference is the Work's, which its header names; its text is the rest of its single line. */
const deliveryPrefix = reservedHeader('Entrega', '');
function deliveryReport(effect: StoredCardComment) {
  const { header, lines } = effect.content;
  return {
    ref: header.slice(deliveryPrefix.length - 1, -1),
    body: (lines[0] ?? '').slice(header.length + 1),
    recordedAt: effect.recordedAt,
    publication: jiraPublication(effect),
  };
}
/** A reply as the Work records one: its reference, the text after its header, and whether it answers `/factory cancel`. */
const cardReply = (effect: StoredCardComment) => ({
  replyId: effect.effectId,
  request_id: effect.purpose.request_id ?? '',
  ...(cancelled(effect) ? { cancel: true as const } : {}),
  ref: effect.logicalRef,
  body: effect.content.lines.slice(1).join('\n'),
  recordedAt: effect.recordedAt,
  publication: jiraPublication(effect),
});

/** In place, onto a Work stored before the seam: each of its Jira comments becomes its artifact's publication, with its reference. */
function withCardComments(work: MovableWork, comments: readonly StoredCardComment[]) {
  for (const effect of comments) {
    const { purpose } = effect;
    const publication = jiraPublication(effect);
    if (purpose.kind === 'notice')
      Object.assign(
        work.notices!.find(item => item.noticeId === purpose.noticeId)!,
        { ref: effect.logicalRef, publication },
      );
    else if (purpose.kind === 'incorporation-report')
      Object.assign(
        work.incorporationReports!.find(item => item.reportId === purpose.reportId)!,
        { ref: effect.logicalRef, publication },
      );
    else if (purpose.kind === 'reply') work.cardReplies = [...(work.cardReplies ?? []), cardReply(effect)];
    else work.deliveryReport = deliveryReport(effect);
  }
}

/** A Work's record (`factory.work` v4, already in v5's states) with its Jira comments moved onto it (`comments`); the same record when none do. */
export function workCardComments<T extends { work?: unknown }>(value: T, comments: CardComments = noCardComments): T {
  const recorded = value.work as MovableWork | null | undefined;
  const moved = recorded ? comments(recorded.work_id) : undefined;
  if (!moved?.length) return value;
  const work = JSON.parse(JSON.stringify(recorded)) as MovableWork;
  withCardComments(work, moved);
  return { ...value, work };
}

/** A Card's evaluation as `factory.jira-impediment` v1 stores it, in what the move reads of it. */
export type StoredImpediment = {
  ticket: StoredCardComment['destination'];
  latest: { decision: string; reasonKey: string | null };
  notified?: string | null;
};
/** A refused Card as the admission refusal record holds it (`CardRefusalRecord`). */
export type CardRefusal = {
  ticketKey: string;
  ticket: StoredCardComment['destination'];
  current: { reasonKey: string } | null;
  notices: Record<string, unknown>[];
  updatedAt: string;
};
/** The impediment the Card's latest evaluation still tells: its own, the one told last while it could not be evaluated, none once it left. */
function currentOf(record: StoredImpediment | undefined): CardRefusal['current'] {
  if (!record) return null;
  const { decision, reasonKey } = record.latest;
  if (reasonKey !== null) return { reasonKey };
  if (decision === 'not-candidate' || decision === 'eligible') return null;
  return record.notified ? { reasonKey: record.notified } : null;
}
const cardNotice = (effect: StoredCardComment) => ({
  noticeId: effect.effectId,
  key: effect.purpose.reasonKey ?? '',
  code: 'JIRA_ADMISSION_IMPEDIMENT',
  owner: 'developer',
  body: effect.content.lines.slice(1).join('\n'),
  ref: effect.logicalRef,
  recordedAt: effect.recordedAt,
  publication: jiraPublication(effect),
});

/**
 * The refused Cards the Notices of the Jira comment document move onto, by Ticket key: every impediment comment, oldest first, as the Card's
 * Notices, and the impediment its evaluation (`impediments`, by Ticket key) still tells.
 */
export function movedCardRefusals(effects: readonly StoredCardComment[], impediments: Readonly<Record<string, StoredImpediment>>): Record<string, CardRefusal> {
  const cards: Record<string, CardRefusal> = {};
  for (const effect of [...effects].sort(byRecorded)) {
    const key = effect.purpose.kind === 'impediment' ? effect.purpose.ticketKey : undefined;
    if (key === undefined) continue;
    const record = impediments[key];
    const card = (cards[key] ??= {
      ticketKey: key,
      ticket: record?.ticket ?? effect.destination,
      current: currentOf(record),
      notices: [],
      updatedAt: effect.updatedAt,
    });
    card.notices.push(cardNotice(effect));
    if (card.updatedAt < effect.updatedAt) card.updatedAt = effect.updatedAt;
  }
  return cards;
}
