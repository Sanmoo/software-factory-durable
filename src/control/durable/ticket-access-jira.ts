import { createHash } from 'node:crypto';
import type { JiraTicketRef } from '../../issue-tracker/index.js';
import { admissionLabel, jiraAuthorizationFacts } from '../rules/cycles.js';
import { jiraTicketComments } from '../rules/ticket-comments.js';
import type { JiraOriginTracker } from '../types.js';
import { jiraSourceOf } from './jira-evaluation.js';
import { observedDependencies, ticketUnavailable as failed, type TicketAccess } from './ticket-access.js';

// What Jira gives the Control on an admitted Card. The Card's text names the Card as Jira does now (its key and URL may have changed since
// admission). An unexpected failure of a read is unavailable, never an empty read.

type JiraTracker = Pick<JiraOriginTracker, 'readTicket' | 'readTicketContent' | 'listComments' | 'readDependencies' | 'removeAdmissionLabel'>;

export const jiraTicketAccess =
  (tracker: JiraTracker) =>
  (ticket: JiraTicketRef): TicketAccess => ({
    async readText() {
      const read = await tracker.readTicketContent(ticket).catch(() => failed('POLLING_QUERY_FAILED'));
      if (read.kind !== 'observed') return failed(read.code);
      const sha256 = createHash('sha256')
        .update(JSON.stringify([read.summary, read.description]))
        .digest('hex');
      const { key, url } = read.ticket;
      const { observedAt, summary, description, truncated } = read;
      return { kind: 'observed', text: { kind: 'card', content: { source: 'jira-rest', key, url, observedAt, summary, description, truncated, sha256 } } };
    },
    async readComments() {
      const listing = await tracker.listComments(ticket).catch(() => failed('JIRA_READ_FAILED'));
      if (listing.kind !== 'observed') return failed(listing.code);
      return { kind: 'observed', observedAt: listing.observedAt, selected: jiraTicketComments(listing.comments) };
    },
    readDependencies: () => observedDependencies('jira-rest', ticket, () => tracker.readDependencies(ticket)),
    /** The Card's rule over a fresh read by ID, against the label its Work follows and its origin source (site + project recorded at admission). */
    async confirmAuthorization(work, configuration) {
      const observation = await tracker.readTicket(ticket).catch(() => failed('POLLING_QUERY_FAILED'));
      if (observation.kind !== 'observed') return { kind: 'unknown', code: observation.code, reasons: [observation.code] };
      const source = jiraSourceOf(configuration, { ticket, authorization: work.authorization });
      const facts = jiraAuthorizationFacts({ source, label: admissionLabel(work, source?.label), observation });
      const presentation = observation.ticket;
      if (facts.kind === 'authorized') return { ...facts, observedAt: observation.observedAt, presentation };
      return { ...facts, reasons: facts.kind === 'withdrawn' ? facts.codes : [facts.code], presentation };
    },
    async readAdmissionLabel(label) {
      const card = await tracker.readTicket(ticket).catch(() => failed('POLLING_QUERY_FAILED'));
      if (card.kind !== 'observed' || card.ticket.issueId !== ticket.issueId) return failed(card.kind === 'observed' ? 'TICKET_IDENTITY_MISMATCH' : card.code);
      return { kind: 'observed', present: card.labels.includes(label) };
    },
    async removeAdmissionLabel(label, workId) {
      if (!tracker.removeAdmissionLabel) return failed('LABEL_EXIT_NOT_SENT');
      return tracker.removeAdmissionLabel(ticket, label, workId).catch(() => failed('LABEL_EXIT_NOT_SENT'));
    },
  });
