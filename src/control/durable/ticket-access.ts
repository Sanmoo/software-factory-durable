import type { DependencyObservation, GitHubTicketRef, JiraTicketRef, TicketRef, TriageWriteResult } from '../../issue-tracker/index.js';
import type { SelectedComment } from '../rules/ticket-comments.js';
import type { AccessDependencies, TicketContent, TicketIssueText } from '../types.js';
import type { WorkRecord } from './work-record.js';

// The access to an admitted Ticket: what the Control reads on the Ticket, from the tracker it came from. One implementation per tracker
// only reports facts; what the Control does with them stays neutral. The implementation is resolved by the Ticket's persisted tracker, so
// no Control rule chooses a tracker client. An operation on an admitted Ticket is added here and in each implementation.

export type TicketUnavailable = { kind: 'unavailable'; code: string };
export const ticketUnavailable = (code: string) => ({ kind: 'unavailable' as const, code });
/** A GitHub issue's title and body (the Builder reads the issue itself; the Reviewers get these), or a Card's whole text. */
export type TicketTextRead = { kind: 'issue'; issue: TicketIssueText } | { kind: 'card'; content: TicketContent };

/** What a Work recorded at admission that its tracker's authorization rule reads, and the configuration in force. */
export type AdmittedWork = Pick<WorkRecord, 'repository' | 'authorization'>;
export type AuthorizationConfiguration = Pick<AccessDependencies, 'repositories' | 'sources'>;
/**
 * Whether the Ticket is still Ready for agent, under its tracker's rule: `withdrawn` only from a complete read, `unknown` concludes nothing.
 * `reasons`: every code the read produced (what the dispatch records), of which `codes`/`code` are what withdraws or holds the conclusion.
 * `presentation`: the Ticket as its tracker names it now (a Card's key and URL), when the read names it.
 */
export type AuthorizationConfirmation = (
  { kind: 'authorized'; observedAt: string } | (({ kind: 'withdrawn'; codes: string[] } | { kind: 'unknown'; code: string }) & { reasons: string[] })
) & { presentation?: JiraTicketRef };

/** The reads of one admitted Ticket. A read that is not complete is `unavailable` (an incomplete Dependency observation), never empty. */
export type TicketAccess = {
  readText(): Promise<{ kind: 'observed'; text: TicketTextRead } | TicketUnavailable>;
  /** The comments the Builder receives, selected under the tracker's rule (the bound is the Control's). */
  readComments(): Promise<{ kind: 'observed'; observedAt: string; selected: SelectedComment[] } | TicketUnavailable>;
  readDependencies(): Promise<DependencyObservation>;
  confirmAuthorization(work: AdmittedWork, configuration: AuthorizationConfiguration): Promise<AuthorizationConfirmation>;
  /** Whether a complete read of this very Ticket shows the admission label, under the tracker's comparison of label names. */
  readAdmissionLabel(label: string): Promise<{ kind: 'observed'; present: boolean } | TicketUnavailable>;
  /** The admission label taken off at the end of the cycle of Work `workId`: what the tracker answered, or `unavailable` when nothing was sent. */
  removeAdmissionLabel(label: string, workId: string): Promise<TriageWriteResult | TicketUnavailable>;
};
/** The access to a Ticket, resolved by its persisted tracker. */
export type TicketAccessOf = (ticket: TicketRef) => TicketAccess;

export function resolveTicketAccess(implementations: {
  github: (ticket: GitHubTicketRef) => TicketAccess;
  jira: (ticket: JiraTicketRef) => TicketAccess;
}): TicketAccessOf {
  return ticket => (ticket.tracker === 'jira' ? implementations.jira(ticket) : implementations.github(ticket));
}

/** An observation that read nothing: never a release. */
const unreadObservation = (source: DependencyObservation['source'], ticket: TicketRef, observedCode: string, nextStep: string): DependencyObservation => ({
  source,
  observedAt: new Date().toISOString(),
  completeness: 'incomplete',
  dependencies: [],
  access: [],
  limitations: [],
  problems: [{ code: 'DEPENDENCY_READ_UNAVAILABLE', cause: 'read', url: ticket.url, observedCode, nextStep }],
});

/** The Dependencies the tracker's read observed; an unexpected failure of the read is an observation that read nothing. */
export async function observedDependencies(source: DependencyObservation['source'], ticket: TicketRef, read: () => Promise<DependencyObservation>) {
  try {
    return await read();
  } catch {
    return unreadObservation(
      source,
      ticket,
      'POLLING_QUERY_FAILED',
      'Unexpected failure while reading the Dependencies; nothing is concluded. Inspect controller logs; polling retries with backoff.',
    );
  }
}

/** A Card of an installation without the Jira client: nothing is read from it, and every read says so. */
export function unavailableTicketAccess(ticket: JiraTicketRef): TicketAccess {
  const unavailable = ticketUnavailable('JIRA_TRACKER_NOT_COMPOSED');
  return {
    readText: async () => unavailable,
    readComments: async () => unavailable,
    readDependencies: async () =>
      unreadObservation('jira-rest', ticket, 'JIRA_TRACKER_NOT_COMPOSED', 'This installation has no Jira adapter composed; nothing is read from the Card.'),
    confirmAuthorization: async () => ({ kind: 'unknown', code: unavailable.code, reasons: [unavailable.code] }),
    readAdmissionLabel: async () => unavailable,
    removeAdmissionLabel: async () => unavailable,
  };
}
