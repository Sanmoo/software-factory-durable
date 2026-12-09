import { randomUUID } from 'node:crypto';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { defineDoc } from '@earendil-works/pi-durable';
import type { GitHubTicketRef, JiraTicketRef } from '../../issue-tracker/index.js';
import { refusalsOneToTwo } from '../rules/conversation-records.js';
import { refusalVerdict, ticketKey, type Hold, type RefusalVerdict } from '../rules/admission.js';
import type { CandidateView, RefusedTicketView, RepositoryRefusals, WorkNotice } from '../types.js';
import type { Session } from './store.js';

// The admission refusals of Tickets that have no Work: a Ticket with the admission label that the Factory does not admit for a reason a
// person lifts on GitHub is told on the Ticket by a Notice, once per reason, and listed by `status` while the refusal stands. The Notice is the
// Work's own: intent recorded before the effect, published through the conversation seam, never sent once its reason is gone.

/** A pull request that claims the Ticket, as much of it as `status` lists. */
type Claim = Pick<NonNullable<Hold['pullRequests']>[number], 'number' | 'url' | 'state' | 'merged'>;
export type RefusalRecord = {
  ticketKey: string;
  ticket: GitHubTicketRef;
  /** The refusal as the latest round that decided it left it; null once a round found it gone. `reasonKey` is the identity of its Notice. */
  current: { code: Hold['code']; reasonKey: string; nextStep: string; pullRequests: Claim[]; since: string; observedAt: string } | null;
  /** The Notices of this Ticket, the latest last: one per reason, as the Notices of a Work. */
  notices: WorkNotice[];
  updatedAt: string;
};
/**
 * A Jira Card the Factory did not admit (its evaluation stays in `factory.jira-impediment`): the impediment it is told now (`current`, null once
 * the Card's label is gone or it became eligible) and the Notices that tell it, the latest last, as a refused Ticket's. A Notice heads its
 * comment with the short reference (`ref`) it was recorded under.
 */
export type CardRefusalRecord = {
  ticketKey: string;
  ticket: JiraTicketRef;
  current: { reasonKey: string } | null;
  notices: (WorkNotice & { ref: string })[];
  updatedAt: string;
};
type Refusals = { tickets: Record<string, RefusalRecord>; cards?: Record<string, CardRefusalRecord> };
/**
 * Storage format 4 document: the admission refusals by Ticket, with the Notice each one owes. Version 2 = storage format 9: the Notices'
 * publication in the conversation seam's states, and the refused Jira Cards (`cards`), whose Notices left the Jira comment document; a version
 * 1 record is converted only by the explicitly requested factory-storage-8-to-9.
 */
export const admissionRefusals = defineDoc<Refusals>({
  kind: 'factory.admission-refusal',
  version: 2,
  scope: 'session',
  initial: () => ({ tickets: {} }),
  checkpointWhen: () => true,
  migrate: (value, fromVersion) => {
    if (fromVersion !== 1) throw new Error('STORAGE_FORMAT_UNSUPPORTED');
    return refusalsOneToTwo(value) as unknown as Refusals;
  },
});

/** Notices kept per Ticket, Tickets kept in all, and what `status` lists: the document and the view stay bounded however many Tickets are refused. */
const keptNotices = 5;
const keptTickets = 100;
const listedTickets = 20;
const listedPullRequests = 3;

const unsent = (notice: WorkNotice) => notice.publication.state === 'intended' || notice.publication.state === 'failed';
/** A Notice never sent is not sent any more: the reason it tells is not the Ticket's now. */
function withdrawUnsent(notice: WorkNotice, at: string) {
  if (unsent(notice)) Object.assign(notice.publication, { state: 'withdrawn', updatedAt: at });
}
const sameRepository = (record: RefusalRecord, repository: string) => record.ticket.repository.toLowerCase() === repository.toLowerCase();

function refuse(
  record: RefusalRecord | undefined,
  view: CandidateView & { ticket: GitHubTicketRef },
  verdict: Extract<RefusalVerdict, { kind: 'refused' }>,
  at: string,
): RefusalRecord {
  const next: RefusalRecord = record ?? { ticketKey: ticketKey(view.ticket), ticket: view.ticket, current: null, notices: [], updatedAt: at };
  const { hold, notice } = verdict;
  next.ticket = view.ticket;
  next.current = {
    code: hold.code,
    reasonKey: notice.key,
    nextStep: hold.nextStep,
    pullRequests: (hold.pullRequests ?? []).map(({ number, url, state, merged }) => ({ number, url, state, merged })),
    since: next.current?.reasonKey === notice.key ? next.current.since : at,
    observedAt: view.observedAt,
  };
  for (const other of next.notices) if (other.key !== notice.key) withdrawUnsent(other, at);
  if (!next.notices.some(told => told.key === notice.key && told.publication.state !== 'withdrawn'))
    next.notices = [
      ...next.notices,
      {
        noticeId: randomUUID(),
        key: notice.key,
        code: hold.code,
        owner: 'developer' as const,
        body: notice.body,
        recordedAt: at,
        publication: { effectId: randomUUID(), state: 'intended' as const, failures: 0, comment: null, code: null, updatedAt: at },
      },
    ].slice(-keptNotices);
  next.updatedAt = at;
  return next;
}

function lift(record: RefusalRecord, at: string) {
  record.current = null;
  for (const notice of record.notices) withdrawUnsent(notice, at);
  record.updatedAt = at;
}

/** The oldest Tickets no longer refused whose Notices are settled leave the document first, whatever the number of Tickets refused over time. */
function prune(tickets: Record<string, RefusalRecord>) {
  const settled = Object.values(tickets)
    .filter(record => !record.current && record.notices.every(notice => notice.publication.state === 'published' || notice.publication.state === 'withdrawn'))
    .sort((a, b) => a.updatedAt.localeCompare(b.updatedAt));
  for (const record of settled.slice(0, Math.max(0, Object.keys(tickets).length - keptTickets))) delete tickets[record.ticketKey];
}

export type RefusalRound = {
  repository: string;
  /** The admission label of the repository: the Notice names it. */
  label: string;
  /** What the round decided for each Ticket it listed; the repository's listing was observed completely. */
  views: readonly CandidateView[];
};

/**
 * Records, in ONE commit and before any effect, what a round that listed a repository says of the refusals of its Tickets: a refusal that
 * stands is recorded (with the intent of its Notice when this reason was not told yet), a refusal the round found gone, or whose Ticket left
 * the listing, ends and withdraws the Notice that was never sent. A round that did not read what holds a Ticket decides nothing about it.
 * Nothing is written while no Ticket was ever refused.
 */
export async function recordRefusals(session: Session, round: RefusalRound): Promise<void> {
  const verdicts = round.views.flatMap(view =>
    view.ticket.tracker === 'github' ? [{ view: { ...view, ticket: view.ticket }, verdict: refusalVerdict(view, round.label) }] : [],
  );
  const before = await session.snapshot(admissionRefusals, BACKGROUND_CONTEXT);
  const standing = Object.values(before?.tickets ?? {}).some(record => record.current && sameRepository(record, round.repository));
  if (!standing && !verdicts.some(item => item.verdict.kind === 'refused')) return;
  await session.commit(async tx => {
    const { tickets } = await tx.doc(admissionRefusals);
    const at = new Date().toISOString();
    const listed = new Set(round.views.map(view => ticketKey(view.ticket)));
    for (const { view, verdict } of verdicts) {
      const key = ticketKey(view.ticket);
      const record = tickets[key];
      if (verdict.kind === 'refused') tickets[key] = refuse(record, view, verdict, at);
      else if (verdict.kind === 'gone' && record?.current) lift(record, at);
    }
    // A Ticket that is not listed any more (the label went, it closed) is not refused any more.
    for (const record of Object.values(tickets))
      if (record.current && sameRepository(record, round.repository) && !listed.has(record.ticketKey)) lift(record, at);
    prune(tickets);
  }, BACKGROUND_CONTEXT);
}

/** The records of the Tickets, as the conversation seam lists their Notices (a copy: it records what it did in its own commits). */
export async function readRefusals(session: Session): Promise<RefusalRecord[]> {
  return Object.values((await session.snapshot(admissionRefusals, BACKGROUND_CONTEXT))?.tickets ?? {});
}
/** The records of the refused Jira Cards, as the conversation seam lists their Notices (a copy). */
export async function readCardRefusals(session: Session): Promise<CardRefusalRecord[]> {
  return Object.values((await session.snapshot(admissionRefusals, BACKGROUND_CONTEXT))?.cards ?? {});
}

/**
 * Inside the commit of a Card's evaluation: what it says of the Card's refusal. `tell` = the impediment is told (a new Notice, under `ref`,
 * when the Card's latest one does not tell it); `stands` = the impediment stands, told already or not provably to the Card's audience; `gone` =
 * the Card is not refused any more (nothing is recorded for a Card never refused). Every Notice not sent for another impediment is withdrawn.
 */
export function recordCardRefusal(
  cards: Record<string, CardRefusalRecord>,
  ticket: JiraTicketRef & { key: string },
  outcome: { kind: 'tell'; reasonKey: string; body: string; ref: string } | { kind: 'stands'; reasonKey: string } | { kind: 'gone' },
  at: string,
) {
  const key = ticketKey(ticket);
  // A Card never refused is not recorded when it is found not refused.
  if (outcome.kind === 'gone' && !cards[key]) return;
  cards[key] ??= { ticketKey: key, ticket, current: null, notices: [], updatedAt: at };
  const record = cards[key];
  record.ticket = ticket;
  record.current = outcome.kind === 'gone' ? null : { reasonKey: outcome.reasonKey };
  for (const notice of record.notices) if (notice.key !== record.current?.reasonKey) withdrawUnsent(notice, at);
  if (outcome.kind === 'tell')
    record.notices = [
      ...record.notices,
      {
        noticeId: randomUUID(),
        key: outcome.reasonKey,
        code: 'JIRA_ADMISSION_IMPEDIMENT',
        owner: 'developer' as const,
        body: outcome.body,
        ref: outcome.ref,
        recordedAt: at,
        publication: { effectId: randomUUID(), state: 'intended' as const, failures: 0, comment: null, code: null, updatedAt: at },
      },
    ].slice(-keptNotices);
  record.updatedAt = at;
}
/** The impediment a Card was told last, by its latest Notice not withdrawn: the same one is not told again while it stands. */
export const cardNotified = (record: CardRefusalRecord | undefined) => {
  const latest = record?.notices.at(-1);
  return latest && latest.publication.state !== 'withdrawn' ? latest.key : null;
};

function viewOf(record: RefusalRecord & { current: NonNullable<RefusalRecord['current']> }): RefusedTicketView {
  const { current } = record;
  const notice = record.notices.findLast(item => item.key === current.reasonKey && item.publication.state !== 'withdrawn');
  return {
    ticket: { number: record.ticket.number, url: record.ticket.url },
    code: current.code,
    nextStep: current.nextStep,
    pullRequests: current.pullRequests.slice(0, listedPullRequests),
    morePullRequests: Math.max(0, current.pullRequests.length - listedPullRequests),
    since: current.since,
    observedAt: current.observedAt,
    notice: notice ? { state: notice.publication.state, url: notice.publication.comment?.url ?? null } : null,
  };
}

/**
 * The refusals `status` shows, by repository (lower case): how many Tickets each repository refuses and the first ones, oldest first. The
 * whole view lists at most 20 Tickets, so `status` stays small whatever the number of Tickets refused.
 */
export async function refusalStatus(session: Session): Promise<Map<string, RepositoryRefusals>> {
  const standing = (await readRefusals(session)).flatMap(record => (record.current ? [{ ...record, current: record.current }] : []));
  const byRepository = new Map<string, typeof standing>();
  for (const record of standing.sort((a, b) => a.current.since.localeCompare(b.current.since) || a.ticket.number - b.ticket.number))
    byRepository.set(record.ticket.repository.toLowerCase(), [...(byRepository.get(record.ticket.repository.toLowerCase()) ?? []), record]);
  let room = listedTickets;
  const view = new Map<string, RepositoryRefusals>();
  for (const [repository, records] of [...byRepository].sort(([a], [b]) => a.localeCompare(b))) {
    const listed = records.slice(0, room).map(viewOf);
    room -= listed.length;
    view.set(repository, { total: records.length, tickets: listed });
  }
  return view;
}
