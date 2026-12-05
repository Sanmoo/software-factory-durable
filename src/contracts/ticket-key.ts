/**
 * Durable index key: tracker + immutable ids, never number/key/title/url. GitHub keeps exactly `github:repository:<id>:issue:<id>`; Jira is
 * `jira:site:<siteId>:issue:<issueId>` with each part percent-encoded (`:` included), so no two tuples share a key and no Jira key matches
 * the GitHub form. One source for the Control's index and the trackers' observed Dependencies, which must name the same Ticket alike.
 * Untagged = GitHub: persisted format-2 shapes carry no other tracker.
 */
export function ticketKey(ref: { tracker?: 'github'; repositoryId: number; issueId: number } | { tracker: 'jira'; siteId: string; issueId: string }): string {
  if (ref.tracker === 'jira') return `jira:site:${encodeURIComponent(ref.siteId)}:issue:${encodeURIComponent(ref.issueId)}`;
  return `github:repository:${ref.repositoryId}:issue:${ref.issueId}`;
}
