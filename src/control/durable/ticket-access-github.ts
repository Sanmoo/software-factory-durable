import { createHash } from 'node:crypto';
import type { GitHubTicketRef } from '../../issue-tracker/index.js';
import type { AccessDependencies } from '../types.js';
import { evaluateEntry } from '../rules/admission.js';
import { admissionLabel, authorizationFacts } from '../rules/cycles.js';
import { boundTicketBody, githubTicketComments } from '../rules/ticket-comments.js';
import { observedDependencies, ticketUnavailable as failed, type TicketAccess } from './ticket-access.js';

// What GitHub gives the Control on an admitted issue. The text and comment reads are optional ports of the tracker: without one, the read
// says it is not composed. An unexpected failure of a read is unavailable, never an empty read.

type GitHubTracker = Pick<AccessDependencies['tracker'], 'readTicket' | 'readTicketText' | 'readTicketComments' | 'readDependencies' | 'removeAdmissionLabel'>;

export const githubTicketAccess =
  (tracker: GitHubTracker) =>
  (ticket: GitHubTicketRef): TicketAccess => ({
    async readText() {
      if (!tracker.readTicketText) return failed('TICKET_TEXT_NOT_COMPOSED');
      const read = await tracker.readTicketText(ticket).catch(() => failed('GITHUB_READ_FAILED'));
      if (read.kind !== 'observed') return failed(read.code);
      const bounded = boundTicketBody(read.body);
      const sha256 = createHash('sha256')
        .update(JSON.stringify([read.title, bounded.body]))
        .digest('hex');
      return {
        kind: 'observed',
        text: { kind: 'issue', issue: { observedAt: read.observedAt, title: read.title, body: bounded.body, truncated: bounded.truncated, sha256 } },
      };
    },
    async readComments() {
      if (!tracker.readTicketComments) return failed('TICKET_COMMENTS_NOT_COMPOSED');
      const read = await tracker.readTicketComments(ticket).catch(() => failed('GITHUB_READ_FAILED'));
      if (read.kind !== 'observed') return failed(read.code);
      return { kind: 'observed', observedAt: read.observedAt, selected: githubTicketComments(read.comments) };
    },
    readDependencies: () => observedDependencies('github-rest', ticket, () => tracker.readDependencies(ticket)),
    /** The entry rule over a fresh read of the issue, against the label its Work follows. */
    async confirmAuthorization(work, configuration) {
      const repository = work.repository.repository.toLowerCase();
      const configured = configuration.repositories.find(scope => scope.repository.toLowerCase() === repository);
      const facts = await tracker.readTicket(ticket).catch(() => null);
      if (!facts) return { kind: 'unknown', code: 'TICKET_READ_UNAVAILABLE', reasons: ['TICKET_READ_UNAVAILABLE'] };
      // A repository the definition no longer has concludes nothing, as before: the label alone never decides there.
      const label = configured ? admissionLabel(work, configured.label) : undefined;
      const conclusion = authorizationFacts({ label, ticket, facts });
      if (conclusion.kind === 'authorized') return { kind: 'authorized', observedAt: facts.kind === 'observed' ? facts.observedAt : new Date().toISOString() };
      // The dispatch records every hold of the entry rule; the conclusion keeps what withdraws or holds it.
      const entry = evaluateEntry({ configuredLabel: label, listed: ticket, facts });
      return { ...conclusion, reasons: entry.authorized ? [] : entry.holds.map(hold => hold.code) };
    },
    /** Label names compare case-insensitively on GitHub. */
    async readAdmissionLabel(label) {
      const issue = await tracker.readTicket(ticket).catch(() => failed('TICKET_READ_UNAVAILABLE'));
      if (issue.kind !== 'observed' || issue.ticket.issueId !== ticket.issueId || issue.ticket.repositoryId !== ticket.repositoryId)
        return failed(issue.kind === 'observed' ? 'TICKET_IDENTITY_MISMATCH' : issue.code);
      return { kind: 'observed', present: issue.labels.some(item => item.name.toLowerCase() === label.toLowerCase()) };
    },
    async removeAdmissionLabel(label, workId) {
      if (!tracker.removeAdmissionLabel) return failed('LABEL_EXIT_NOT_SENT');
      return tracker.removeAdmissionLabel(ticket, label, workId).catch(() => failed('LABEL_EXIT_NOT_SENT'));
    },
  });
