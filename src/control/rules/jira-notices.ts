// Jira ticket 05 (spec §3 step 4, §4 last paragraph): pure rules of the impediment notice told on a refused Card and of the reconciliation
// of any automatic Jira comment whose POST outcome is uncertain. No I/O, clock, storage or Jira types.
import type { JiraEvaluation, JiraReason, JiraReasonCode } from './jira-admission.js';
import { newCycleRefusalCodes } from './new-cycle.js';

/** Reasons a Card may be told about: known impediments to its admission. A Dependency is never one (the Panel and the CLI show it). */
const communicable: ReadonlySet<JiraReasonCode> = new Set(['JIRA_ROUTE_NONE', 'JIRA_ROUTE_DIVERGENT', ...newCycleRefusalCodes]);
export type NoticeLocalCode = 'JIRA_NOTICE_NOT_CANDIDATE' | 'JIRA_NOTICE_ELIGIBLE' | 'JIRA_NOTICE_UNVERIFIABLE' | 'JIRA_NOTICE_AUDIENCE_UNCERTAIN';
export type NoticeDecision =
  | { kind: 'notify'; reasonKey: string; steps: string[] }
  | { kind: 'already-notified'; reasonKey: string }
  | { kind: 'local'; code: NoticeLocalCode; reasonKey: string | null };

/**
 * Identity of the impediment as the Card would read it: the communicable codes and the configuration data they carry (divergent
 * repositories).
 */
function reasonKey(reasons: readonly JiraReason[]): string {
  return [
    ...new Set(
      reasons.map(reason => (reason.code === 'JIRA_ROUTE_DIVERGENT' ? `${reason.code}(${[...(reason.repositories ?? [])].sort().join(',')})` : reason.code)),
    ),
  ]
    .sort()
    .join('+');
}

/**
 * Whether a freshly evaluated Card is told why its Work did not start (spec §3 step 4). Only a `blocked` Card whose label was just re-read
 * (intent confirmed) is told: the comment is posted without a visibility restriction, so it reaches whoever can see the Card, which the
 * configured account just re-read by ID (who can see the Card is not provable by one account: `doctor` keeps `commentAudience`
 * unverified). The same impediment is never told twice in a row, a different one is. Label gone, eligible, unverifiable or a Card not
 * re-read: local only.
 */
export function impedimentNotice(input: { evaluation: JiraEvaluation; cardReread: boolean; notified: string | null }): NoticeDecision {
  const { evaluation } = input;
  if (evaluation.decision === 'not-candidate') return { kind: 'local', code: 'JIRA_NOTICE_NOT_CANDIDATE', reasonKey: null };
  if (evaluation.decision === 'eligible') return { kind: 'local', code: 'JIRA_NOTICE_ELIGIBLE', reasonKey: null };
  const told = evaluation.reasons.filter(reason => communicable.has(reason.code));
  if (evaluation.decision === 'unverifiable' || !told.length) return { kind: 'local', code: 'JIRA_NOTICE_UNVERIFIABLE', reasonKey: null };
  const key = reasonKey(told);
  const steps = [...new Set(told.map(reason => reason.nextStep))];
  if (!input.cardReread) return { kind: 'local', code: 'JIRA_NOTICE_AUDIENCE_UNCERTAIN', reasonKey: key };
  if (input.notified === key) return { kind: 'already-notified', reasonKey: key };
  return { kind: 'notify', reasonKey: key, steps };
}

/** Text of an automatic comment: the reserved header first (spec §4: it marks text that is never an instruction), then plain lines. */
export type FactoryCommentContent = { header: string; lines: string[] };
/** Reserved header `[Software Factory · <Kind> <ref>]` (spec §4 table). */
export const reservedHeader = (kind: string, ref: string) => `[Software Factory · ${kind} ${ref}]`;
export function impedimentComment(input: { ref: string; steps: readonly string[] }): FactoryCommentContent {
  const header = reservedHeader('Impedimento', input.ref);
  return {
    header,
    lines: [
      header,
      'The Software Factory did not start a Work for this Card:',
      ...input.steps.map(step => `- ${step}`),
      'This notice is not repeated while the same impediment persists; the next poll reads the Card again.',
    ],
  };
}

/** The Notice of an admitted Work that waits for a native act or for the operator: the reserved header, then the Notice's text. */
export function workNoticeComment(input: { ref: string; body: string }): FactoryCommentContent {
  const header = reservedHeader('Aviso', input.ref);
  return { header, lines: [header, ...input.body.split('\n')] };
}

/** The Incorporation report of a Work without an own pull request, on its Card: the reserved header, then the report's text. */
export function incorporationReportComment(input: { ref: string; body: string }): FactoryCommentContent {
  const header = reservedHeader('Relato de incorporação', input.ref);
  return { header, lines: [header, ...input.body.split('\n')] };
}

/** The Claim of an admitted Work on its Card: the reserved header, then the Claim's text. */
export function claimComment(input: { ref: string; body: string }): FactoryCommentContent {
  const header = reservedHeader(claimKind, input.ref);
  return { header, lines: [header, input.body] };
}
const claimKind = 'Reivindicação';
/** Whether a Card comment is a Claim of the Factory: led by the Claim's reserved header, which only the Factory writes. */
export const isClaimComment = (text: string) => text.startsWith(`[Software Factory · ${claimKind} `);

/**
 * Jira ticket 09 (spec §5): the delivery notice, one line led by the reserved header, e.g.
 * `[Software Factory · Entrega T-17] O PR foi integrado a main: <URL>`. Its header names the Work, so it is told once per Work.
 */
export function deliveryComment(input: { workRef: string; base: string; url: string }): FactoryCommentContent {
  return deliveryReportComment({ ref: input.workRef, body: deliveryReportBody(input) });
}
/** The text of the Delivery report after its header: where the own pull request was integrated. */
export const deliveryReportBody = (input: { base: string; url: string }) => `O PR foi integrado a ${input.base}: ${input.url}`;
/** The Delivery report on the Card: one line, its text after the reserved header that names the Work (`T-17`). */
export function deliveryReportComment(input: { ref: string; body: string }): FactoryCommentContent {
  const header = reservedHeader('Entrega', input.ref);
  return { header, lines: [`${header} ${input.body}`] };
}

/** A comment led by the reserved header of `kind` on a line of its own, then the lines of its text (the rest of a Notice, a reply). */
export function headedComment(kind: string, input: { ref: string; body: string }): FactoryCommentContent {
  const header = reservedHeader(kind, input.ref);
  return { header, lines: [header, ...input.body.split('\n')] };
}
/** The text of a headed comment after its header line: what its artifact records, the adapter heading it again. */
export const headedBody = (content: FactoryCommentContent) => content.lines.slice(1).join('\n');

/** Whether a comment's first line is led by `header` (alone, or followed by a space and the rest of that line). */
export const ledBy = (text: string, header: string) => {
  const first = text.split('\n')[0]?.trim() ?? '';
  return first === header || first.startsWith(`${header} `);
};

/**
 * A visible comment as reconciliation compares it: author account, plain text projected from its ADF, and whether it carries a visibility
 * restriction. `null` = not observed (no author, or a body that is not ADF): such a comment is never one of the Factory's copies.
 */
export type ObservedComment = { commentId: string; accountId: string | null; text: string | null; restricted: boolean };
export type CommentReconciliation =
  | { kind: 'confirmed'; commentId: string }
  | { kind: 'absent' }
  | { kind: 'pending'; code: 'JIRA_COMMENT_MULTIPLE' | 'JIRA_COMMENT_SIMILAR' | 'JIRA_ACCOUNT_UNKNOWN' | string; candidates?: string[] };

/**
 * After an uncertain POST (spec §4): compare the Factory account, the reserved header (logical reference) and the content of every visible
 * comment. One exact own copy confirms; none in a COMPLETE read is absent (the same reference may be sent again); several, an own copy with
 * the same header but other content or a restriction, an incomplete read or an unknown account stay pending. Another account's copy of the
 * header proves nothing (it is ignored). This bounds the logical effect; it never guarantees a single visual copy.
 */
export function commentReconciliation(input: {
  listing: { kind: 'complete'; comments: readonly ObservedComment[] } | { kind: 'incomplete'; code: string };
  account: string | null;
  expected: FactoryCommentContent;
}): CommentReconciliation {
  if (input.listing.kind === 'incomplete') return { kind: 'pending', code: input.listing.code };
  if (input.account === null) return { kind: 'pending', code: 'JIRA_ACCOUNT_UNKNOWN' };
  const text = input.expected.lines.join('\n');
  const own = input.listing.comments.filter(
    comment => comment.accountId === input.account && comment.text !== null && ledBy(comment.text, input.expected.header),
  );
  const exact = own.filter(comment => comment.text === text && !comment.restricted);
  if (own.length > exact.length) return { kind: 'pending', code: 'JIRA_COMMENT_SIMILAR', candidates: own.map(comment => comment.commentId) };
  if (exact.length > 1) return { kind: 'pending', code: 'JIRA_COMMENT_MULTIPLE', candidates: exact.map(comment => comment.commentId) };
  return exact.length === 1 ? { kind: 'confirmed', commentId: exact[0]!.commentId } : { kind: 'absent' };
}
