import { createHash } from 'node:crypto';
import type { JiraTicketRef } from '../../issue-tracker/index.js';
import { jiraTicketComments } from '../rules/ticket-comments.js';
import type { JiraOriginTracker } from '../types.js';
import type { TicketAccess } from './ticket-access.js';

// What Jira gives the Control on an admitted Card. The Card's text names the Card as Jira does now (its key and URL may have changed since
// admission). An unexpected failure of a read is unavailable, never an empty read.

type JiraTracker = Pick<JiraOriginTracker, 'readTicketContent' | 'listComments' | 'readDependencies'>;
const failed = (code: string) => ({ kind: 'unavailable' as const, code });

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
    readDependencies: async () => tracker.readDependencies(ticket),
  });
