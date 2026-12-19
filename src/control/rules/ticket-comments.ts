import { claimMarkerPrefix, ticketCaptureMaxBytes } from '../../contracts/index.js';
import { isClaimComment } from './jira-notices.js';

// The comments of a Ticket as the Builder receives them. Pure selection, bound and presentation; the Control
// reads the facts through the tracker adapters and persists the result with the Work's first Execution (version v1 of the Ticket).

/** One comment selected for the Builder. `association`: `FACTORY`, a GitHub `author_association`, or `JIRA`. */
export type SelectedComment = {
  id: string;
  author: string;
  association: string;
  createdAt: string;
  body: string;
  /** The text is not delivered: a Jira visibility restriction applies, or the body is not readable as text. Never a silent omission. */
  withheld?: 'restricted' | 'unreadable';
  /** Only the beginning of the text is kept (the comment alone exceeds the bound). */
  cut?: true;
};
/** The selected comments after the bound, oldest first: `omitted` of the `selected` ones (always the oldest) are not in `comments`. */
export type BoundedComments = { comments: SelectedComment[]; selected: number; omitted: number };

/**
 * A developer on GitHub: an author whose `author_association` with the repository is OWNER, MEMBER or COLLABORATOR. The one rule for the
 * comments delivered to the Builder and for who answers Questions and requests Repairs.
 */
export const isDeveloperAssociation = (association: string) => ['OWNER', 'MEMBER', 'COLLABORATOR'].includes(association);

type GitHubCommentFact = { commentId: number; author: { login: string }; authorAssociation: string; ownApp: boolean; body: string; createdAt: string };
/** The Factory's own Claim: published for people and other agents, never read back. */
const ownClaim = (comment: GitHubCommentFact) => comment.ownApp && comment.body.startsWith(`<!-- ${claimMarkerPrefix}`);
/**
 * GitHub: the Factory's own comments (but its Claim) and those of authors with write access; every other author is left out (ascending
 * comment id).
 */
export function githubTicketComments(comments: readonly GitHubCommentFact[]): SelectedComment[] {
  return [...comments]
    .sort((a, b) => a.commentId - b.commentId)
    .filter(comment => (comment.ownApp || isDeveloperAssociation(comment.authorAssociation)) && !ownClaim(comment))
    .map(comment => ({
      id: String(comment.commentId),
      author: comment.author.login,
      association: comment.ownApp ? 'FACTORY' : comment.authorAssociation,
      createdAt: comment.createdAt,
      body: comment.body,
    }));
}

type JiraCommentFact = { commentId: string; authorAccountId: string | null; text: string | null; createdAt: string; restricted: boolean };
const jiraWithheld = (comment: JiraCommentFact): SelectedComment['withheld'] | undefined => {
  if (comment.restricted) return 'restricted';
  return comment.text === null ? 'unreadable' : undefined;
};
/**
 * Jira: every comment of the Card but the Factory's Claim, in the order of the listing (the adapter asks Jira for ascending creation). A
 * visibility-restricted text is never projected: the comment is delivered without it.
 */
export function jiraTicketComments(comments: readonly JiraCommentFact[]): SelectedComment[] {
  return comments
    .filter(comment => !isClaimComment(comment.text ?? ''))
    .map(comment => {
      const withheld = jiraWithheld(comment);
      return {
        id: comment.commentId,
        author: comment.authorAccountId ? `account ${comment.authorAccountId}` : 'unknown account',
        association: 'JIRA',
        createdAt: comment.createdAt,
        body: withheld ? '' : (comment.text ?? ''),
        ...(withheld ? { withheld } : {}),
      };
    });
}

const bytes = (text: string) => new TextEncoder().encode(text).length;
/** Bound of the body of a GitHub issue, in characters: the same as the description of a Jira Card (`maxDescriptionChars` of the Jira adapter). */
export const ticketBodyBound = 64000;
/** The body at its bound in bytes, in the worst case: the bound counts UTF-16 units, and one unit encodes to at most three UTF-8 bytes. */
export const ticketBodyMaxBytes = ticketBodyBound * 3;
/**
 * What the document of a Ticket holds besides its body and its comments, in UTF-8 bytes: the link and the hashes, the title or the summary,
 * the introduction of the comments and the statement of a cut, each with its fence.
 */
const documentMarginBytes = 16384;
/** Bytes a comment costs besides its text (header line, fences and line breaks); the fence of a text that quotes backticks is counted apart. */
const commentOverheadBytes = 200;
/** Bytes of the two fences around `text`, as the document writes them: longer than the longest run of backticks inside it. */
function fenceBytes(text: string): number {
  const longest = Math.max(0, ...[...text.matchAll(/`+/g)].map(run => run[0].length));
  return 2 * Math.max(3, longest + 1);
}
const commentCost = (text: string) => bytes(text) + fenceBytes(text) + commentOverheadBytes;
/**
 * Bound of the comments of one Ticket, in UTF-8 bytes, in both origins: what the capture of the Ticket holds
 * (`ticketCaptureMaxBytes`) once the body at its worst case and the margin of the document are taken out, so that the document the
 * Control records never passes the capture. A Ticket whose comments fit it reaches the Builder and the Reviewers whole through
 * `read_ticket`, by pages, never in a prompt, so its size never blocks an activation; above it the most recent comments are kept and the
 * cut is declared.
 */
export const ticketCommentsBound = ticketCaptureMaxBytes - ticketBodyMaxBytes - documentMarginBytes;
/** The longest beginning of `text` within `maxBytes`, cut between characters. */
function beginning(text: string, maxBytes: number): string {
  let kept = '';
  let used = 0;
  for (const character of text) {
    used += bytes(character);
    if (used > maxBytes) break;
    kept += character;
  }
  return kept;
}
/**
 * The longest beginning of `text` whose cost as a comment stays within `maxBytes`. The fence lengthens with a run of backticks, so a
 * beginning that overflows is searched by halves: the cost never decreases with a longer beginning.
 */
function beginningWithin(text: string, maxBytes: number): string {
  const kept = beginning(text, Math.max(0, maxBytes - commentOverheadBytes - fenceBytes('')));
  if (commentCost(kept) <= maxBytes) return kept;
  let [low, high] = [0, bytes(kept)];
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (commentCost(beginning(kept, middle)) <= maxBytes) low = middle;
    else high = middle - 1;
  }
  return beginning(kept, low);
}
/**
 * Keeps the most recent comments that fit `maxBytes`; the oldest are omitted and counted. The most recent comment is always delivered:
 * alone above the bound, it keeps its beginning and is marked `cut`.
 */
export function boundTicketComments(selected: readonly SelectedComment[], maxBytes: number): BoundedComments {
  const kept: SelectedComment[] = [];
  let used = 0;
  for (const comment of [...selected].reverse()) {
    const cost = commentCost(comment.body);
    if (used + cost > maxBytes) {
      if (!kept.length) kept.unshift({ ...comment, body: beginningWithin(comment.body, maxBytes), cut: true });
      break;
    }
    kept.unshift(comment);
    used += cost;
  }
  return { comments: kept, selected: selected.length, omitted: selected.length - kept.length };
}

const withheldNote = {
  restricted: 'visibility-restricted comment',
  unreadable: 'its body is not readable as text',
};
function commentLines(comment: SelectedComment, position: number, total: number, fenced: (text: string) => string): string[] {
  const head = `Comment ${position} of ${total}, by ${comment.author} (${comment.association}) at ${comment.createdAt}`;
  if (comment.withheld)
    return [
      `${head} (text withheld by the Factory controller: ${withheldNote[comment.withheld]}; if it is required, treat it as an inaccessible required source).`,
    ];
  return [`${head}${comment.cut ? ' (cut: only its beginning is kept)' : ''}:`, fenced(comment.body)];
}
/** The comments as prompt lines, each fenced as data; a cut is stated before them, never silent. */
export function ticketCommentsLines(bounded: BoundedComments, fenced: (text: string) => string): string[] {
  const cut = bounded.omitted > 0 || bounded.comments.some(comment => comment.cut);
  const first = bounded.selected - bounded.comments.length + 1;
  return [
    ...(cut
      ? [
          `Comments were cut at the controller's bound: the ${bounded.omitted} oldest of ${bounded.selected} are omitted and the most recent are kept. ` +
            'If a cut part is required, treat it as an inaccessible required source (blocker); never fetch it yourself.',
        ]
      : []),
    ...bounded.comments.flatMap((comment, index) => commentLines(comment, first + index, bounded.selected, fenced)),
  ];
}

/** The body within the bound; `truncated` says the end was cut. */
export function boundTicketBody(body: string | null): { body: string | null; truncated: boolean } {
  if (body === null || body.length <= ticketBodyBound) return { body, truncated: false };
  return { body: body.slice(0, ticketBodyBound), truncated: true };
}
