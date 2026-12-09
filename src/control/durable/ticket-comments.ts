import { createHash } from 'node:crypto';
import type { ExecutionView, TicketComments } from '../types.js';
import type { WorkRecord } from './work-record.js';
import type { TicketRef } from '../../issue-tracker/index.js';
import type { TicketBrief, TicketText } from '../rules/continuation.js';
import { ticketDocument } from '../rules/ticket-document.js';
import { boundTicketComments, ticketCommentsBound } from '../rules/ticket-comments.js';
import type { TicketAccess, TicketAccessOf, TicketUnavailable } from './ticket-access.js';

// The Control reads the comments of the Ticket through the access to the Ticket, bounds them, and hands them to
// the Builder with the request. The Builder never fetches comments: what is not delivered here is not part of the Ticket.

/**
 * The comments of a Ticket as its Builder receives them: GitHub, the Factory's own and those of authors with write access; Jira, every
 * comment of the Card, under one bound that holds a published Verdict whole.
 * An unreadable listing is `unavailable`: a Work never starts on a guess about its Ticket.
 */
async function readTicketComments(access: TicketAccess): Promise<{ kind: 'observed'; comments: TicketComments } | TicketUnavailable> {
  const read = await access.readComments();
  if (read.kind !== 'observed') return read;
  const bounded = boundTicketComments(read.selected, ticketCommentsBound);
  const sha256 = createHash('sha256').update(JSON.stringify(bounded.comments)).digest('hex');
  return { kind: 'observed', comments: { ...bounded, observedAt: read.observedAt, sha256 } };
}

type TicketRequest = Pick<ExecutionView['request'], 'ticket' | 'ticketContent' | 'ticketComments' | 'ticketIssue'>;
type TicketFields = Pick<ExecutionView['request'], 'ticketContent' | 'ticketComments' | 'ticketIssue'>;
type TicketWork = Pick<WorkRecord, 'ticket' | 'execution' | 'previousExecutions'>;
const latestExecution = (work: Pick<WorkRecord, 'execution' | 'previousExecutions'>) => work.execution ?? work.previousExecutions?.at(-1) ?? null;
/**
 * The comments of the Ticket for a new Execution of a Work. Read only for the Work's FIRST Execution: they compose version v1 of the
 * Ticket. Every later Execution carries what the latest one carried, so a comment written after the first prompt never enters the Ticket
 * (it is not a scope change), and a Work started before comments were delivered keeps none.
 */
async function ticketCommentsFor(
  access: TicketAccess,
  work: TicketWork,
): Promise<{ kind: 'observed'; comments: TicketComments | undefined } | TicketUnavailable> {
  const latest = latestExecution(work);
  if (!latest) return readTicketComments(access);
  const carried = latest.request.ticketContent?.comments ?? latest.request.ticketComments;
  return { kind: 'observed', comments: carried ? structuredClone(carried) : undefined };
}
/**
 * The title and body of a GitHub issue for a new Execution, for the Reviewers. Like the comments: read only for the Work's FIRST Execution
 * (v1), carried unchanged by the later ones (an edit of the issue never enters), absent on a Work whose first Execution predates it.
 */
async function ticketIssueFor(access: TicketAccess, work: TicketWork) {
  const latest = latestExecution(work);
  if (latest) return { kind: 'observed' as const, issue: latest.request.ticketIssue ? structuredClone(latest.request.ticketIssue) : undefined };
  const read = await access.readText();
  if (read.kind !== 'observed') return read;
  return { kind: 'observed' as const, issue: read.text.kind === 'issue' ? read.text.issue : undefined };
}
const refused = (reason: string, read: TicketUnavailable) => ({ kind: 'unavailable' as const, reasons: [reason, read.code] });
type TicketOf = Promise<{ kind: 'observed'; request: TicketFields } | { kind: 'unavailable'; reasons: string[] }>;
/** A GitHub issue: its selected comments (the Builder reads the issue itself) and, for the Reviewers only, its title and body. */
async function issueRequest(access: TicketAccess, work: TicketWork): TicketOf {
  const comments = await ticketCommentsFor(access, work);
  if (comments.kind !== 'observed') return refused('TICKET_COMMENTS_UNAVAILABLE', comments);
  const issue = await ticketIssueFor(access, work);
  if (issue.kind !== 'observed') return refused('TICKET_TEXT_UNAVAILABLE', issue);
  return {
    kind: 'observed',
    request: { ...(comments.comments ? { ticketComments: comments.comments } : {}), ...(issue.issue ? { ticketIssue: issue.issue } : {}) },
  };
}
/** A Card: its text, read for every Execution (the Builder has no Jira access), with the comments of the first one inside. */
async function cardRequest(access: TicketAccess, work: TicketWork): TicketOf {
  const text = await access.readText();
  if (text.kind !== 'observed') return refused('TICKET_CONTENT_UNAVAILABLE', text);
  if (text.text.kind !== 'card') return { kind: 'unavailable', reasons: ['TICKET_CONTENT_UNAVAILABLE'] };
  const comments = await ticketCommentsFor(access, work);
  if (comments.kind !== 'observed') return refused('TICKET_COMMENTS_UNAVAILABLE', comments);
  return { kind: 'observed', request: { ticketContent: { ...text.text.content, ...(comments.comments ? { comments: comments.comments } : {}) } } };
}
/**
 * The Ticket text the Control hands to the Builder with a new Execution's request, as the Ticket's tracker shapes it. An unreadable Card,
 * listing or issue never starts a Work on a guess.
 */
export const ticketOf = (ticketAccess: TicketAccessOf, work: TicketWork): TicketOf =>
  (work.ticket.tracker === 'jira' ? cardRequest : issueRequest)(ticketAccess(work.ticket), work);

/** The Ticket text an Execution's request carries (the Card's text, or the selected comments of a GitHub issue). */
function ticketTextOf(request: TicketRequest): TicketText | null {
  if (request.ticketContent) return request.ticketContent;
  return request.ticketComments ? { tracker: 'github', url: request.ticket, comments: request.ticketComments } : null;
}

/** The reference and summary of the Ticket every Builder and Reviewer prompt carries, from what the request persisted. */
export function ticketBriefOf(ticket: TicketRef, request: TicketRequest): TicketBrief {
  if (ticket.tracker === 'jira')
    return {
      tracker: 'jira',
      reference: ticket.key,
      url: ticket.url,
      title: request.ticketContent?.summary ?? null,
      body: request.ticketContent?.description ?? null,
    };
  const issue = request.ticketIssue;
  return { tracker: 'github', reference: `${ticket.repository}#${ticket.number}`, url: ticket.url, title: issue?.title ?? null, body: issue?.body ?? null };
}

/** The whole Ticket the request persisted, as the text `read_ticket` serves to the Builder and the Reviewers of the Execution. */
export const ticketDocumentOf = (ticket: TicketRef, request: TicketRequest): string =>
  ticketDocument(ticketBriefOf(ticket, request), { content: ticketTextOf(request), issue: request.ticketIssue ?? null });
/** The whole Ticket `read_ticket` serves: to the Builder that does the work and to its Reviewers, never to the activation that publishes. */
export const workingTicket = (work: { ticket: TicketRef }, request: ExecutionView['request']) =>
  request.publication ? {} : { ticketDocument: ticketDocumentOf(work.ticket, request) };
