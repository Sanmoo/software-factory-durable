// The publication of the repository Candidates of a Retro: the plan over the ordered Candidates and the ceiling of Tickets, and the GitHub
// issue one Candidate becomes — its marker, the Factory's fixed header with the Retro, the Candidate text and the evidence as links. Pure:
// the caller passes the Candidates and the facts of the Works they cite.

import { retroCandidateMarker } from '../../contracts/index.js';
import { withoutHostPaths } from './retro-index.js';
import type { RetroDestination } from './retro-result.js';

/** The fixed header of every issue the Factory creates from a Candidate of a Retro. */
export const retroCandidateHeader = 'Candidato de Retro, gerado por IA';

export type RetroPublicationPlan<T extends { destination: RetroDestination }> = {
  /** The repository Candidates to publish, in the result order: at most `tickets`. */
  publish: T[];
  /** The repository Candidates beyond `tickets`, in the result order: recorded as not published by the ceiling. */
  overCeiling: T[];
};

/** The ceiling of publication attempts of one Retro: once spent, its still pending Candidates stay not published and the Retro concludes. */
export const retroPublicationAttemptLimit = 5;

/** The wait (ms) before the next publication attempt: the base doubled for each attempt already made, up to sixteen times. */
export function retroPublicationBackoffMs(attempts: number, baseMs: number): number {
  return baseMs * 2 ** Math.min(Math.max(attempts - 1, 0), 4);
}

/** The title of the issue one repository Candidate becomes, without absolute paths of the Host. */
export const retroCandidateTitle = (title: string) => withoutHostPaths(title).trim();

/** The publication plan of a Retro result: repository Candidates in the result order, up to the ceiling; the rest is left over. */
export function retroPublicationPlan<T extends { destination: RetroDestination }>(candidates: readonly T[], tickets: number): RetroPublicationPlan<T> {
  const repository = candidates.filter(candidate => candidate.destination === 'repository');
  const limit = Number.isSafeInteger(tickets) && tickets > 0 ? tickets : 0;
  return { publish: repository.slice(0, limit), overCeiling: repository.slice(limit) };
}

/** One citation of a Candidate, as the issue lists it: the Ticket and, when the Work has one, its pull request, both by link. */
export type RetroIssueEvidence = {
  ticket: string;
  ticketUrl: string | null;
  pullRequest: { number: number; url: string } | null;
  moment: string;
};

export type RetroIssueBody = {
  candidate_id: string;
  retro: { retro_id: string; repository: string; registeredAt: string };
  text: string;
  evidence: readonly RetroIssueEvidence[];
};

const oneLine = (text: string) =>
  withoutHostPaths(text)
    .replace(/[\r\n]+/g, ' ')
    .trim();
const link = (label: string, url: string | null) => (url ? `[${label}](${url})` : label);
/** One citation: the Ticket link, the pull request link when the Work has one, and the moment that sustains the Candidate. */
function evidenceLine(item: RetroIssueEvidence): string {
  const parts = [link(item.ticket, item.ticketUrl), ...(item.pullRequest ? [link(`PR #${item.pullRequest.number}`, item.pullRequest.url)] : [])];
  return `- ${parts.join(' · ')} — ${oneLine(item.moment)}`;
}

/** The body of the issue one repository Candidate becomes: marker, fixed header with the Retro, Candidate text and evidence links. */
export function retroCandidateIssueBody(input: RetroIssueBody): string {
  const { retro, candidate_id } = input;
  return [
    retroCandidateMarker(candidate_id),
    '',
    `**${retroCandidateHeader}**`,
    '',
    `Retro \`${retro.retro_id}\` do repositório \`${retro.repository}\`, registrada em \`${retro.registeredAt}\`.`,
    '',
    withoutHostPaths(input.text).trim(),
    '',
    '**Evidência**',
    '',
    ...input.evidence.map(evidenceLine),
    '',
  ].join('\n');
}
