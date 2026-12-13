// Pure admission rules over observed facts. No I/O, clock, storage or GitHub types: callers pass data and time.
import type { JiraReasonCode } from './jira-admission.js';

export type HoldCode =
  | 'REPOSITORY_NOT_CONFIGURED'
  | 'TICKET_READ_UNAVAILABLE'
  | 'TICKET_IDENTITY_MISMATCH'
  | 'TICKET_IS_PULL_REQUEST'
  | 'TICKET_NOT_OPEN'
  | 'LABEL_NOT_PRESENT'
  /** The Ticket has sub-issues, open or closed: the Factory works on them, never on it. */
  | 'TICKET_HAS_SUB_ISSUES'
  /** The sub-issues of the Ticket could not be read: nothing is concluded. */
  | 'SUB_ISSUES_UNKNOWN'
  | 'PUBLICATION_UNKNOWN'
  | 'FOREIGN_PULL_REQUEST'
  | 'GLOBAL_PAUSE'
  /** The repository is not a GitHub Ticket source with discovery on (`ticketSources`); existing Works are unaffected. */
  | 'SOURCE_DISCOVERY_DISABLED'
  /** `needs-triage` present in a source with a `triage` block suspends admission by the admission label. */
  | 'ADMISSION_SUSPENDED_BY_TRIAGE'
  /** Jira ticket 04: why a Jira candidate was not admitted (rules/jira-admission), and a destination whose GitHub identity is not observed yet. */
  | JiraReasonCode
  | 'DESTINATION_NOT_OBSERVED';
export type Hold = {
  code: HoldCode;
  nextStep: string;
  observedCode?: string;
  waitSeconds?: number;
  /** Jira ticket 04 (local diagnosis only): divergent destinations, a blocker neighbour, a link needing the operator. */
  repositories?: string[];
  blocker?: { issueId: string; key: string };
  linkId?: string;
  pullRequests?: { pullRequestId: number; number: number; url: string; state: 'open' | 'closed'; merged: boolean; association: string[] }[];
};

type Ref = { repository: string; repositoryId: number; issueId: number; nodeId: string; number: number };
type Unavailable = { kind: 'unavailable'; code: string; waitSeconds?: number; nextStep: string };
export type TicketFacts =
  /** `subIssues`: how many sub-issues GitHub counts on the Ticket, open or closed; null when the count could not be read. */
  | { kind: 'observed'; ticket: Ref; state: 'open' | 'closed'; labels: { id: number; name: string }[]; pullRequest: boolean; subIssues: number | null }
  | Unavailable;
export type PublicationFacts =
  | {
      kind: 'observed';
      repositoryId: number;
      candidates: {
        pullRequestId: number;
        number: number;
        url: string;
        state: 'open' | 'closed';
        merged: boolean;
        headRef: string;
        headRepositoryId: number | null;
        association: string[];
      }[];
    }
  | Unavailable;

export { ticketKey } from '../../contracts/index.js';

/** Narrows a Ticket reference to GitHub on a path that only GitHub origins reach (Jira Works are refused before it); throws otherwise. */
export function githubOnly<T extends { tracker: string }>(ref: T): Extract<T, { tracker: 'github' }> {
  if (ref.tracker !== 'github') throw new Error('TICKET_ORIGIN_NOT_GITHUB');
  return ref as Extract<T, { tracker: 'github' }>;
}

/**
 * Jira ticket 04: the Work's own branch. GitHub keeps `factory/<number>-<work8>`; Jira uses the immutable issue ID, never the visible key
 * (a key change never renames the branch): `factory/jira-<issueId>-<work8>`.
 */
export function workBranchName(ticket: { tracker: 'github'; number: number } | { tracker: 'jira'; issueId: string }, workId: string): string {
  const suffix = workId.slice(0, 8);
  if (ticket.tracker === 'jira') {
    if (!/^[1-9][0-9]{0,17}$/.test(ticket.issueId)) throw new Error('TICKET_ID_INVALID');
    return `factory/jira-${ticket.issueId}-${suffix}`;
  }
  return `factory/${ticket.number}-${suffix}`;
}

/** Presentation of a Ticket for views, CLI, history and prompts: `owner/repo#n` (GitHub) or the Jira key (`PAG-42`). Never an identity. */
export function ticketLabel(ref: { tracker: 'github'; repository: string; number: number } | { tracker: 'jira'; key: string }): string {
  return ref.tracker === 'jira' ? ref.key : `${ref.repository}#${ref.number}`;
}

const unavailable = (code: 'TICKET_READ_UNAVAILABLE' | 'PUBLICATION_UNKNOWN', facts: Unavailable, what: string): Hold => ({
  code,
  observedCode: facts.code,
  ...(facts.waitSeconds !== undefined ? { waitSeconds: facts.waitSeconds } : {}),
  nextStep: `${what} could not be observed (${facts.code}); this does not prove absence. ${facts.nextStep}`,
});

/** What lifts a refusal for sub-issues, told on the Ticket and by `status`. */
const subIssuesStep =
  'The Software Factory works on the sub-issues of an issue, never on the issue itself: put the admission label on the sub-issues to be worked on ' +
  'and take it off this issue. While a sub-issue stays linked, open or closed, the issue is not admitted; with every one unlinked, it is admitted again.';
/** A Ticket with sub-issues, open or closed, is never admitted; a count that could not be read concludes nothing. */
function subIssuesHolds(count: number | null): Hold[] {
  if (count === null)
    return [
      { code: 'SUB_ISSUES_UNKNOWN', nextStep: 'The sub-issues of the Ticket could not be read; this does not prove there are none. Polling reads them again.' },
    ];
  return count > 0 ? [{ code: 'TICKET_HAS_SUB_ISSUES', nextStep: subIssuesStep }] : [];
}
/** Entry authorization: configured repository + open issue (not a pull request) + effective configured label, same qualified identity. */
export function evaluateEntry(input: {
  configuredLabel: string | undefined;
  listed: Ref;
  facts: TicketFacts;
}): { authorized: true; label: { id: number; name: string } } | { authorized: false; holds: Hold[] } {
  if (input.configuredLabel === undefined)
    return {
      authorized: false,
      holds: [
        {
          code: 'REPOSITORY_NOT_CONFIGURED',
          nextStep: 'Only explicitly configured repositories authorize entry; add the repository to the configuration and restart if intended.',
        },
      ],
    };
  const facts = input.facts;
  if (facts.kind === 'unavailable') return { authorized: false, holds: [unavailable('TICKET_READ_UNAVAILABLE', facts, 'The current Ticket state')] };
  const holds: Hold[] = [];
  const { ticket } = facts;
  if (
    ticket.repositoryId !== input.listed.repositoryId ||
    ticket.issueId !== input.listed.issueId ||
    ticket.nodeId !== input.listed.nodeId ||
    ticket.number !== input.listed.number ||
    ticket.repository.toLowerCase() !== input.listed.repository.toLowerCase()
  )
    holds.push({
      code: 'TICKET_IDENTITY_MISMATCH',
      nextStep:
        'The re-read issue does not carry the listed qualified identity (transfer/renumbering?); operator must inspect it on GitHub. Nothing was admitted.',
    });
  if (facts.pullRequest) holds.push({ code: 'TICKET_IS_PULL_REQUEST', nextStep: 'Pull requests are never Tickets; remove the label from the pull request.' });
  holds.push(...subIssuesHolds(facts.subIssues));
  if (facts.state !== 'open') holds.push({ code: 'TICKET_NOT_OPEN', nextStep: 'Only open issues authorize entry; reopen the issue if work is intended.' });
  const label = facts.labels.find(candidate => candidate.name.toLowerCase() === input.configuredLabel!.toLowerCase());
  if (!label) holds.push({ code: 'LABEL_NOT_PRESENT', nextStep: `Apply the configured label "${input.configuredLabel}" to authorize entry.` });
  return holds.length || !label ? { authorized: false, holds } : { authorized: true, label: { id: label.id, name: label.name } };
}

/** Whether GitHub reads a pull request as closing the Ticket (a closing keyword) or as developing it (a Development link); a mention is neither. */
export const closesOrLinks = (association: readonly string[]) => association.includes('closing-reference') || association.includes('development-link');
/** Closed without merge: given up on. It never leaves the Ticket's timeline, and a reopened one counts again. */
const abandoned = (candidate: { state: 'open' | 'closed'; merged: boolean }) => candidate.state === 'closed' && !candidate.merged;

/**
 * A pull request that is not the Factory's own (a known own branch of the same repository) holds admission when it closes or links the
 * Ticket and is not abandoned. One that only mentions the Ticket never holds it, in any state: a mention stays on the timeline for good. A
 * merged one that closes or links it holds: the Ticket should have closed with it, and what that means is a person's decision.
 */
export function evaluatePublication(input: { facts: PublicationFacts; ownBranches: string[] }): { clear: true } | { clear: false; holds: Hold[] } {
  const facts = input.facts;
  if (facts.kind === 'unavailable') return { clear: false, holds: [unavailable('PUBLICATION_UNKNOWN', facts, 'Associated pull requests')] };
  const foreign = facts.candidates.filter(
    candidate =>
      !(input.ownBranches.includes(candidate.headRef) && candidate.headRepositoryId === facts.repositoryId) &&
      closesOrLinks(candidate.association) &&
      !abandoned(candidate),
  );
  if (!foreign.length) return { clear: true };
  return {
    clear: false,
    holds: [
      {
        code: 'FOREIGN_PULL_REQUEST',
        pullRequests: foreign.map(({ pullRequestId, number, url, state, merged, association }) => ({ pullRequestId, number, url, state, merged, association })),
        nextStep:
          "A pull request that is not the Factory's own claims this Ticket (a closing keyword in its title or body, or a link in Development), so the Ticket is not admitted. " +
          'Close each claiming pull request without merging it, or take its claim away on GitHub: edit the closing keyword out of its title or body, or unlink it from Development. ' +
          "A merged one is a person's decision: close the Ticket if it resolved it, or take the claim away. " +
          'Polling then admits the Ticket.',
      },
    ],
  };
}

const pullState = (pull: { state: 'open' | 'closed'; merged: boolean }) => (pull.merged ? 'merged' : pull.state);
/** The refusal a person lifts on GitHub, which is the one a Notice tells. */
const toldHold = (holds: readonly Hold[]) =>
  holds.find(item => (item.code === 'FOREIGN_PULL_REQUEST' && item.pullRequests?.length) || item.code === 'TICKET_HAS_SUB_ISSUES');

/**
 * What a refused admission owes the Ticket it refuses, as a Notice: why, each claiming pull request with its link and the act that lifts the
 * refusal. Only a refusal a person lifts on GitHub is told: an association that could not be read proves nothing, and the pause, the Triage and
 * the configuration belong to the installation. The key is the Notice's identity: the same pull requests hold the Ticket for one reason,
 * however they are read.
 */
export function refusalNotice(input: { holds: readonly Hold[]; label: string }): { key: string; body: string } | null {
  const hold = toldHold(input.holds);
  const lead = `The label \`${input.label.replaceAll('`', "'")}\` is on this issue, but the Software Factory did not admit it`;
  if (hold?.code === 'TICKET_HAS_SUB_ISSUES')
    return {
      key: hold.code,
      body: ['**Software Factory notice**', '', `${lead}: the issue has sub-issues.`, '', 'Who resolves it: you, on GitHub.', '', hold.nextStep].join('\n'),
    };
  if (!hold?.pullRequests) return null;
  const pulls = [...hold.pullRequests].sort((a, b) => a.number - b.number);
  return {
    key: `FOREIGN_PULL_REQUEST:${pulls.map(pull => pull.number).join(',')}`,
    body: [
      '**Software Factory notice**',
      '',
      `${lead}:`,
      '',
      ...pulls.map(pull => `- pull request #${pull.number} (${pullState(pull)}): ${pull.url}`),
      '',
      'Who resolves it: you, on GitHub.',
      '',
      hold.nextStep,
      '',
      'Keep the label on the issue. The Software Factory reads it again on each pass and admits the issue once no pull request claims it.',
    ].join('\n'),
  };
}

/** The holds of a round that did not read what holds the Ticket: they say nothing of the refusal it was held by before. */
const unread: readonly HoldCode[] = [
  'GLOBAL_PAUSE',
  'SOURCE_DISCOVERY_DISABLED',
  'ADMISSION_SUSPENDED_BY_TRIAGE',
  'TICKET_READ_UNAVAILABLE',
  'PUBLICATION_UNKNOWN',
  'DESTINATION_NOT_OBSERVED',
  'SUB_ISSUES_UNKNOWN',
];
export type RefusalVerdict = { kind: 'refused'; hold: Hold; notice: { key: string; body: string } } | { kind: 'gone' } | { kind: 'undecided' };

/**
 * What a round that listed a repository says of the admission refusal of one of its Tickets: it stands (the Ticket is held for a reason a
 * Notice tells), it is gone (the round admitted the Ticket, or read it and found no such reason) or the round did not decide it (it did not
 * evaluate the Ticket, or could not read what holds it).
 */
export function refusalVerdict(
  view: { outcome: 'admitted' | 'existing' } | { outcome: 'held'; holds: readonly Hold[] } | { outcome: 'not-evaluated' },
  label: string,
): RefusalVerdict {
  if (view.outcome === 'not-evaluated') return { kind: 'undecided' };
  if (view.outcome !== 'held') return { kind: 'gone' };
  const hold = toldHold(view.holds);
  const notice = refusalNotice({ holds: view.holds, label });
  if (hold && notice) return { kind: 'refused', hold, notice };
  return view.holds.some(item => unread.includes(item.code)) ? { kind: 'undecided' } : { kind: 'gone' };
}

/** Next poll delay for one repository: interval on success; service-indicated wait prevails; bounded exponential backoff on failures. */
export function pollDelaySeconds(input: {
  intervalSeconds: number;
  outcome: 'observed' | 'unavailable';
  waitSeconds?: number;
  consecutiveFailures: number;
}): number {
  const interval = Math.max(1, input.intervalSeconds);
  if (input.outcome === 'observed') return Math.max(interval, input.waitSeconds ?? 0);
  const backoff = Math.min(interval * 2 ** Math.min(Math.max(input.consecutiveFailures - 1, 0), 16), Math.max(interval, 900));
  return Math.max(backoff, input.waitSeconds ?? 0, interval);
}

/** Admission, dispatch and new Triage investigations hold under either pause: the Operator's or the application's. */
/**
 * The installation is paused only by the Operator (spec #967): an application of a Factory definition never pauses it, and a pause a former
 * release recorded for an application is discarded at the start (`recordRunStart`), never read as one.
 */
export const installationPaused = (installation: { paused: boolean }) => installation.paused;
