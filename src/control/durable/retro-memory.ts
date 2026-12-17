// The memory of the earlier Retros of one repository, as one attempt of a Retro reads it: the Retro issues its GitHub Ticket source
// carries (the most recent ones, each with the Verdict text the Factory still keeps), the last Retro report of the repository and the
// leftovers of that report. The tracker read is the Factory's read-only one (`tracker-read`); the Retrospector never reaches the tracker.

import type { GitHubTicketRef, RetroIssueMemoryFact, RetroIssueMemoryListing } from '../../issue-tracker/index.js';
import type { RetroMemoryFacts, RetroMemoryIssue, RetroMemoryLeftover } from '../rules/retro-memory.js';
import { recentRetroIssues } from '../rules/retro-memory.js';
import { retroHasReport } from '../rules/retro-report.js';
import type { AccessDependencies, RetroOptions } from '../types.js';
import { readRetros } from './retro.js';
import type { RetroReports } from './retro-report.js';
import type { Session } from './store.js';
import { readTriageVerdictText, ticketTriageRequests } from './triage-requests.js';

/** Why a Retro fails before its Retrospector starts: the tracker could not list the Retro issues of its memory. */
export const retroMemoryUnavailable = 'RETRO_MEMORY_UNAVAILABLE';

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** The Verdict text the Factory still keeps for one issue: the latest Triage request of it whose text was not removed. */
async function verdictOf(session: Session, ticket: GitHubTicketRef): Promise<string | null> {
  for (const request of [...(await ticketTriageRequests(session, ticket))].reverse()) {
    if (!request.verdict) continue;
    const text = await readTriageVerdictText(session, request.triage_request_id);
    if (text !== undefined) return text;
  }
  return null;
}

/** Where the memory of one repository lists its Retro issues, or null when no GitHub source serves it. */
function retroIssueLister(options: RetroOptions | undefined, access: AccessDependencies | undefined, repository: string) {
  const source = options?.issueSources?.find(item => same(item.repository, repository));
  if (!source) return null;
  const scope = access?.repositories.find(item => same(item.repository, repository));
  const tracker = access?.tracker;
  const list = tracker?.listRetroIssues;
  if (!scope || !tracker || !list) throw new Error(retroMemoryUnavailable);
  return { scope, list: list.bind(tracker), retroLabel: source.retroLabel };
}

/** One issue of the memory: its identity, title, state, close reason and the Verdict text when the Factory still keeps it. */
async function memoryIssueOf(session: Session, fact: RetroIssueMemoryFact): Promise<RetroMemoryIssue> {
  return {
    number: fact.ticket.number,
    url: fact.ticket.url,
    title: fact.title ?? '',
    state: fact.state,
    stateReason: fact.stateReason,
    verdict: await verdictOf(session, fact.ticket),
  };
}

/** The Retro issues of the repository as the memory carries them: one bounded page of the tracker, the most recent ones. */
async function retroIssuesOf(input: {
  session: Session;
  repository: string;
  options: RetroOptions | undefined;
  access?: AccessDependencies | undefined;
}): Promise<RetroMemoryIssue[]> {
  const lister = retroIssueLister(input.options, input.access, input.repository);
  if (!lister) return [];
  const listed: RetroIssueMemoryListing = await lister.list(lister.scope, lister.retroLabel);
  if (listed.kind !== 'observed') throw new Error(retroMemoryUnavailable);
  const issues: RetroMemoryIssue[] = [];
  for (const fact of recentRetroIssues(listed.issues, item => item.ticket.number)) issues.push(await memoryIssueOf(input.session, fact));
  return issues;
}

/** The leftovers of the last report: its Candidates that the ceiling left unpublished or the tracker refused. */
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
 * The memory of the earlier Retros of one repository: the Retro issues of its GitHub Ticket source (the most recent ones, with title,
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
