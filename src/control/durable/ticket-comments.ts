import { createHash } from 'node:crypto';
import type { AccessDependencies, ExecutionView, TicketComments, TicketIssueText } from '../types.js';
import type { WorkRecord } from './admission.js';
import { readJiraContent } from './jira-evaluation.js';
import type { TicketRef } from '../../issue-tracker/index.js';
import type { TicketText } from '../rules/continuation.js';
import type { ReviewTicket } from '../rules/review-context.js';
import { ticketNotDelivered, ticketPage, ticketReading } from '../rules/ticket-reading.js';
import {
  boundTicketBody,
  boundTicketComments,
  githubTicketComments,
  jiraTicketComments,
  ticketCommentsBound,
  type SelectedComment,
} from '../rules/ticket-comments.js';

// The Control reads the text of the Ticket and its comments with its own adapters, selects and bounds them, and keeps them with the request:
// `read_ticket` delivers them to the Builder and to the Reviewers. What is not delivered here is not part of the Ticket.

type Access = Pick<AccessDependencies, 'tracker' | 'trackers'>;
type Unavailable = { kind: 'unavailable'; code: string };
const failed = (code: string): Unavailable => ({ kind: 'unavailable', code });

async function selectedComments(
  access: Access,
  ticket: TicketRef,
): Promise<{ kind: 'observed'; observedAt: string; selected: SelectedComment[] } | Unavailable> {
  if (ticket.tracker === 'jira') {
    const tracker = access.trackers?.jira;
    if (!tracker) return failed('JIRA_TRACKER_NOT_COMPOSED');
    const listing = await tracker.listComments(ticket).catch(() => failed('JIRA_READ_FAILED'));
    if (listing.kind !== 'observed') return failed(listing.code);
    return { kind: 'observed', observedAt: listing.observedAt, selected: jiraTicketComments(listing.comments) };
  }
  if (!access.tracker.readTicketComments) return failed('TICKET_COMMENTS_NOT_COMPOSED');
  const read = await access.tracker.readTicketComments(ticket).catch(() => failed('GITHUB_READ_FAILED'));
  if (read.kind !== 'observed') return failed(read.code);
  return { kind: 'observed', observedAt: read.observedAt, selected: githubTicketComments(read.comments) };
}

/**
 * The comments of a Ticket as its Builder receives them: GitHub, the Factory's own and those of authors with write access; Jira, every
 * comment of the Card, under one bound that holds a published Verdict whole.
 * An unreadable listing is `unavailable`: a Work never starts on a guess about its Ticket.
 */
export async function readTicketComments(access: Access, ticket: TicketRef): Promise<{ kind: 'observed'; comments: TicketComments } | Unavailable> {
  const read = await selectedComments(access, ticket);
  if (read.kind !== 'observed') return read;
  const bounded = boundTicketComments(read.selected, ticketCommentsBound);
  const sha256 = createHash('sha256').update(JSON.stringify(bounded.comments)).digest('hex');
  return { kind: 'observed', comments: { ...bounded, observedAt: read.observedAt, sha256 } };
}

type TicketRequest = Pick<ExecutionView['request'], 'ticket' | 'ticketContent' | 'ticketComments' | 'ticketIssue'>;
type TicketFields = Pick<ExecutionView['request'], 'ticketContent' | 'ticketComments' | 'ticketIssue'>;
const latestExecution = (work: Pick<WorkRecord, 'execution' | 'previousExecutions'>) => work.execution ?? work.previousExecutions?.at(-1) ?? null;
/**
 * The comments of the Ticket for a new Execution of a Work. Read only for the Work's FIRST Execution: they compose version v1 of the
 * Ticket. Every later Execution carries what the latest one carried, so a comment written after the first prompt never enters the Ticket
 * (it is not a scope change), and a Work started before comments were delivered keeps none.
 */
async function ticketCommentsFor(
  access: Access,
  work: Pick<WorkRecord, 'ticket' | 'execution' | 'previousExecutions'>,
): Promise<{ kind: 'observed'; comments: TicketComments | undefined } | Unavailable> {
  const latest = latestExecution(work);
  if (!latest) return readTicketComments(access, work.ticket);
  const carried = latest.request.ticketContent?.comments ?? latest.request.ticketComments;
  return { kind: 'observed', comments: carried ? structuredClone(carried) : undefined };
}
/**
 * The title and body of a GitHub issue for a new Execution, for the Reviewers. Like the comments: read only for the Work's FIRST Execution
 * (v1), carried unchanged by the later ones (an edit of the issue never enters), absent on a Work whose first Execution predates it.
 */
async function ticketIssueFor(
  access: Access,
  work: Pick<WorkRecord, 'ticket' | 'execution' | 'previousExecutions'>,
): Promise<{ kind: 'observed'; issue: TicketIssueText | undefined } | Unavailable> {
  const latest = latestExecution(work);
  if (latest) return { kind: 'observed', issue: latest.request.ticketIssue ? structuredClone(latest.request.ticketIssue) : undefined };
  if (work.ticket.tracker === 'jira') return { kind: 'observed', issue: undefined };
  if (!access.tracker.readTicketText) return failed('TICKET_TEXT_NOT_COMPOSED');
  const read = await access.tracker.readTicketText(work.ticket).catch(() => failed('GITHUB_READ_FAILED'));
  if (read.kind !== 'observed') return failed(read.code);
  const bounded = boundTicketBody(read.body);
  const sha256 = createHash('sha256')
    .update(JSON.stringify([read.title, bounded.body]))
    .digest('hex');
  return { kind: 'observed', issue: { observedAt: read.observedAt, title: read.title, body: bounded.body, truncated: bounded.truncated, sha256 } };
}
const refused = (reason: string, read: Unavailable) => ({ kind: 'unavailable' as const, reasons: [reason, read.code] });
/**
 * The Ticket text the Control keeps with a new Execution's request, for `read_ticket`. A Jira Card: its text, read now, with its comments
 * inside. A GitHub issue: its selected comments and its title and body. An unreadable Card, listing or issue never starts a Work on a guess.
 */
export async function ticketOf(
  access: Access,
  work: Pick<WorkRecord, 'ticket' | 'execution' | 'previousExecutions'>,
): Promise<{ kind: 'observed'; request: TicketFields } | { kind: 'unavailable'; reasons: string[] }> {
  if (work.ticket.tracker !== 'jira') {
    const comments = await ticketCommentsFor(access, work);
    if (comments.kind !== 'observed') return refused('TICKET_COMMENTS_UNAVAILABLE', comments);
    const issue = await ticketIssueFor(access, work);
    if (issue.kind !== 'observed') return refused('TICKET_TEXT_UNAVAILABLE', issue);
    return {
      kind: 'observed',
      request: { ...(comments.comments ? { ticketComments: comments.comments } : {}), ...(issue.issue ? { ticketIssue: issue.issue } : {}) },
    };
  }
  const content = await readJiraContent(access, work.ticket);
  if (content.kind !== 'observed') return refused('TICKET_CONTENT_UNAVAILABLE', content);
  const comments = await ticketCommentsFor(access, work);
  if (comments.kind !== 'observed') return refused('TICKET_COMMENTS_UNAVAILABLE', comments);
  return { kind: 'observed', request: { ticketContent: { ...content.content, ...(comments.comments ? { comments: comments.comments } : {}) } } };
}

/** The Ticket text an Execution's request carries: the Card's text, or the title, body and selected comments of a GitHub issue; null when it carries none. */
export function ticketTextOf(request: TicketRequest): TicketText | null {
  if (request.ticketContent) return request.ticketContent;
  if (!request.ticketComments && !request.ticketIssue) return null;
  return {
    tracker: 'github',
    url: request.ticket,
    ...(request.ticketComments ? { comments: request.ticketComments } : {}),
    ...(request.ticketIssue ? { issue: request.ticketIssue } : {}),
  };
}

/** What the Reviewers receive of the Ticket: the same text as the Builder, absent on a Work that predates it. */
export const reviewTicketOf = (request: TicketRequest): ReviewTicket => ({ content: ticketTextOf(request) });

/** The whole text of the Ticket an Execution's request carries, as `read_ticket` answers it: the same on every call, never an empty answer. */
export const ticketReadingOf = (request: TicketRequest): string => {
  const text = ticketTextOf(request);
  return text ? ticketReading(text) : ticketNotDelivered(request.ticket);
};

/** The handler of `read_ticket` for one Execution: the pages of the reading of its request, from the character the page asked for. */
export function ticketReader(request: TicketRequest) {
  const reading = ticketReadingOf(request);
  return async ({ offset }: { offset: number }) => ({ status: 'page' as const, ...ticketPage(reading, offset) });
}
