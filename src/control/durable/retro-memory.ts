// The memory of the earlier Retros of one repository, as one attempt of a Retro reads it: the Retro issues or Cards its Ticket source
// carries (the most recent ones, each with the Verdict text the Factory still keeps), the last Retro report of the repository and the
// leftovers of that report. The tracker read is the Factory's read-only one; the Retrospector never reaches the tracker.

import type { RetroIssueMemoryFact, RetroIssueMemoryListing, TicketRef } from '../../issue-tracker/index.js';
import type { RetroMemoryFacts, RetroMemoryIssue, RetroMemoryLeftover } from '../rules/retro-memory.js';
import { recentRetroIssues, retroMemoryUnavailable } from '../rules/retro-memory.js';
import { retroHasReport } from '../rules/retro-report.js';
import type { AccessDependencies, ConfiguredRepository, RetroIssueSource, RetroOptions } from '../types.js';
import { readRetros } from './retro.js';
import type { RetroReports } from './retro-report.js';
import type { Session } from './store.js';
import { readTriageVerdictText, ticketTriageRequests } from './triage-requests.js';

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** The Verdict text the Factory still keeps for one issue: the latest Triage request of it whose text was not removed. */
async function verdictOf(session: Session, ticket: TicketRef): Promise<string | null> {
  for (const request of [...(await ticketTriageRequests(session, ticket))].reverse()) {
    if (!request.verdict) continue;
    const text = await readTriageVerdictText(session, request.triage_request_id);
    if (text !== undefined) return text;
  }
  return null;
}

type Source = RetroIssueSource;

/** One Retro issue as its origin lists it, before the memory's own reading: its identity, name, recency and closing facts. */
type LocatedIssue = {
  ticket: TicketRef;
  /** How the origin names it: `#12` on GitHub, the Card key (`PAG-42`) on Jira. */
  reference: string;
  order: number;
  title: string | null;
  state: 'open' | 'closed';
  stateReason: string | null;
};

/** The Retro issues of a GitHub source: one bounded page of the tracker, newest first. */
async function githubIssues(input: { access?: AccessDependencies | undefined; source: Extract<Source, { tracker: 'github' }> }): Promise<LocatedIssue[]> {
  const scope: ConfiguredRepository | undefined = input.access?.repositories.find(item => same(item.repository, input.source.repository));
  const tracker = input.access?.tracker;
  const list = tracker?.listRetroIssues;
  if (!scope || !tracker || !list) throw new Error(retroMemoryUnavailable);
  const listed: RetroIssueMemoryListing = await list.call(tracker, scope, input.source.retroLabel);
  if (listed.kind !== 'observed') throw new Error(retroMemoryUnavailable);
  return listed.issues.map((fact: RetroIssueMemoryFact) => ({
    ticket: fact.ticket,
    reference: `#${fact.ticket.number}`,
    order: fact.order,
    title: fact.title,
    state: fact.state,
    stateReason: fact.stateReason,
  }));
}

/** The Retro Cards of a Jira source: one bounded listing of the project, newest first, with state and resolution. */
async function jiraIssues(input: { access: AccessDependencies | undefined; source: Extract<Source, { tracker: 'jira' }> }): Promise<LocatedIssue[]> {
  const tracker = input.access?.trackers?.jira;
  const list = tracker?.listRetroCards;
  if (!tracker || !list) throw new Error(retroMemoryUnavailable);
  const scope = {
    tracker: 'jira' as const,
    siteId: input.source.siteId,
    url: input.source.url,
    projectId: input.source.projectId,
    label: input.source.retroLabel,
  };
  const listed = await list.call(tracker, scope);
  if (listed.kind !== 'observed') throw new Error(retroMemoryUnavailable);
  return listed.cards.map(fact => ({
    ticket: fact.ticket,
    reference: fact.ticket.key,
    order: fact.order,
    title: fact.title,
    state: fact.state,
    stateReason: fact.stateReason,
  }));
}

/** The Retro issues of the repository as its Ticket source lists them; empty when no source serves the repository. */
async function locatedIssues(input: {
  options: RetroOptions | undefined;
  access?: AccessDependencies | undefined;
  repository: string;
}): Promise<LocatedIssue[]> {
  const source = input.options?.issueSources?.find(item => same(item.repository, input.repository));
  if (!source) return [];
  return source.tracker === 'github' ? githubIssues({ access: input.access, source }) : jiraIssues({ access: input.access, source });
}

/** One issue of the memory: its identity, title, state, close reason and the Verdict text when the Factory still keeps it. */
async function memoryIssueOf(session: Session, issue: LocatedIssue): Promise<RetroMemoryIssue> {
  return {
    reference: issue.reference,
    url: issue.ticket.url,
    title: issue.title ?? '',
    state: issue.state,
    stateReason: issue.stateReason,
    verdict: await verdictOf(session, issue.ticket),
  };
}

/** The Retro issues of the repository as the memory carries them: the most recent ones, at most the ceiling. */
async function retroIssuesOf(input: {
  session: Session;
  repository: string;
  options: RetroOptions | undefined;
  access?: AccessDependencies | undefined;
}): Promise<RetroMemoryIssue[]> {
  const located = await locatedIssues(input);
  const issues: RetroMemoryIssue[] = [];
  for (const item of recentRetroIssues(located, issue => issue.order)) issues.push(await memoryIssueOf(input.session, item));
  return issues;
}

/** The leftovers of the last report: its Candidates left with a `not-published` state, with the code and reason the report gives. */
const leftoversOf = (last: Awaited<ReturnType<typeof readRetros>>[number] | undefined): RetroMemoryLeftover[] =>
  (last?.candidates ?? []).flatMap(candidate =>
    candidate.publication?.state === 'not-published'
      ? [
          {
            destination: candidate.destination,
            audience: candidate.audience,
            category: candidate.category,
            title: candidate.title,
            text: candidate.text,
            works: candidate.works.map(work => ({ work_id: work.work_id, ticket: work.ticket, moment: work.moment })),
            code: candidate.publication.code,
            reason: candidate.publication.reason,
          },
        ]
      : [],
  );

/**
 * The memory of the earlier Retros of one repository: the Retro issues or Cards of its Ticket source (the most recent ones, with title,
 * state, close reason and the Verdict text when the Factory still keeps it), the last Retro report of the repository and its leftovers.
 * Without an earlier Retro the memory is empty. A tracker that cannot list the issues throws `RETRO_MEMORY_UNAVAILABLE`: the attempt
 * fails and the Works stay eligible for the next Retro.
 */
export async function readRetroMemory(input: {
  session: Session;
  repository: string;
  options: RetroOptions | undefined;
  access?: AccessDependencies | undefined;
  reports?: RetroReports | undefined;
}): Promise<RetroMemoryFacts> {
  const { session, repository } = input;
  const last = (await readRetros(session)).filter(retro => same(retro.repository, repository) && retroHasReport(retro)).at(-1);
  const text = last && input.reports ? await input.reports.read(last.retro_id) : null;
  return {
    repository,
    issues: await retroIssuesOf({ session, repository, options: input.options, access: input.access }),
    report: last && text !== null ? { retro_id: last.retro_id, text } : null,
    leftovers: leftoversOf(last),
  };
}
