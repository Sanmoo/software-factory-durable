// The Retro report as the Operator reads it: one Markdown document per Retro that launched the Retrospector and completed, with the
// header, the state of each handed Work, the published and unpublished Candidates, the rejected ones and the Factory Candidates grouped
// by audience. Pure: the caller passes the facts, the release and the retention clock, and nothing here reads the storage or the time.

import { oneLine, withoutHostPaths } from './retro-index.js';
import {
  retroAudiences,
  type RetroAudience,
  type RetroCandidateRejection,
  type RetroCategory,
  type RetroDestination,
  type RetroWorkState,
} from './retro-result.js';

/** Where the publication of a Candidate stands, as the report reads it. */
export type RetroReportPublication =
  { state: 'pending' } | { state: 'published'; issue: { url: string } } | { state: 'not-published'; code: string; reason: string } | null;

/** One handed Work as the report lists it: its state, the reference of an addressed one and the dates of the Work. */
export type RetroReportWork = {
  work_id: string;
  ticket: string;
  state: RetroWorkState | null;
  reference: string | null;
  admittedAt?: string | null;
  endedAt?: string | null;
};

/** One Candidate as the report lists it. */
export type RetroReportCandidate = {
  destination: RetroDestination;
  audience: RetroAudience | null;
  category: RetroCategory;
  title: string;
  text: string;
  works: readonly { work_id: string; ticket: string; moment: string }[];
  publication: RetroReportPublication;
};

/** What one Retro report says: the identity, the repository, the date and release of the Retro, its Works and its Candidates. */
export type RetroReportFacts = {
  retro_id: string;
  repository: string;
  /** The date of the Retro (its start, when it ran). */
  date: string;
  /** When the Retro concluded, when it differs from the date: the report names both. */
  completedAt?: string | null;
  /** The identity of the running release, or null when an older record did not keep it. */
  release: string | null;
  works: readonly RetroReportWork[];
  candidates: readonly RetroReportCandidate[];
  rejected: readonly RetroCandidateRejection[];
};

/** A Retro leaves a report when it handed Works to its Retrospector and completed: no report is made without an investigation. */
export function retroHasReport(retro: { state: string; works: readonly unknown[] }): boolean {
  return retro.state === 'completed' && retro.works.length > 0;
}

const listed = (lines: readonly string[]) => (lines.length ? lines : ['- nenhum']);

function workLine(work: RetroReportWork): string {
  const state = work.state === null ? 'sem estado' : `\`${work.state}\``;
  const reference = work.reference ? ` — \`${oneLine(work.reference)}\`` : '';
  return `- ${oneLine(work.ticket)} — ${state}${reference}`;
}

function datesOf(work: RetroReportWork | undefined): string {
  const parts = [work?.admittedAt ? `admitido em ${oneLine(work.admittedAt)}` : null, work?.endedAt ? `encerrado em ${oneLine(work.endedAt)}` : null].filter(
    (item): item is string => item !== null,
  );
  return parts.length ? ` (${parts.join('; ')})` : '';
}

function citedLine(cited: { work_id: string; ticket: string; moment: string }, works: ReadonlyMap<string, RetroReportWork>): string {
  return `${oneLine(cited.ticket)}${datesOf(works.get(cited.work_id))} — ${oneLine(cited.moment)}`;
}

function publishedLine(candidate: RetroReportCandidate): string {
  const title = oneLine(candidate.title);
  const url = candidate.publication?.state === 'published' ? candidate.publication.issue.url : null;
  const link = url ? `[${title}](${withoutHostPaths(url)})` : title;
  const text = candidate.text ? ` — ${oneLine(candidate.text)}` : '';
  return `- ${link} — \`${candidate.category}\`${text}`;
}

function unpublishedCode(publication: RetroReportPublication): string {
  if (publication?.state === 'not-published') return publication.code;
  return publication?.state === 'pending' ? 'RETRO_PUBLICATION_PENDING' : 'RETRO_NOT_PUBLISHED';
}

function unpublishedReason(publication: RetroReportPublication): string {
  if (publication?.state === 'not-published') return publication.reason;
  return publication?.state === 'pending' ? 'A publicação ainda não terminou.' : 'O Candidato não foi publicado.';
}

/** Whether the report lists the Candidate as published: a repository Candidate whose issue was published. */
const reportPublished = (candidate: Pick<RetroReportCandidate, 'destination' | 'publication'>) =>
  candidate.destination === 'repository' && candidate.publication?.state === 'published';

/** Whether the report lists the Candidate as not published: a repository Candidate without a published issue. */
const reportUnpublished = (candidate: Pick<RetroReportCandidate, 'destination' | 'publication'>) =>
  candidate.destination === 'repository' && candidate.publication?.state !== 'published';

/**
 * How many Candidates the report lists as published and as not published: the repository Candidates whose issue was published, and the
 * repository Candidates without one plus the rejected ones; a Candidate of the Factory is neither.
 */
export function retroReportCandidateCounts(facts: {
  candidates: readonly Pick<RetroReportCandidate, 'destination' | 'publication'>[];
  rejected: readonly unknown[];
}): { published: number; unpublished: number } {
  return {
    published: facts.candidates.filter(reportPublished).length,
    unpublished: facts.candidates.filter(reportUnpublished).length + facts.rejected.length,
  };
}

function notPublishedLine(candidate: RetroReportCandidate): string | null {
  if (!reportUnpublished(candidate)) return null;
  const code = unpublishedCode(candidate.publication);
  const reason = unpublishedReason(candidate.publication);
  const text = candidate.text ? ` — ${oneLine(candidate.text)}` : '';
  return `- ${oneLine(candidate.title)} — \`${code}\` — ${oneLine(reason)}${text}`;
}

function rejectedLine(rejection: RetroCandidateRejection): string {
  const title = rejection.title === null ? `Candidato ${rejection.position}` : oneLine(rejection.title);
  return `- ${title} — \`${rejection.reason}\` — ${oneLine(rejection.message)}`;
}

function factoryCandidateLines(candidate: RetroReportCandidate, works: ReadonlyMap<string, RetroReportWork>): string[] {
  const head = `- **${oneLine(candidate.title)}** — \`${candidate.category}\` — ${oneLine(candidate.text)}`;
  return [head, ...candidate.works.map(cited => `  - ${citedLine(cited, works)}`)];
}

function headerLines(facts: RetroReportFacts): string[] {
  const completed = facts.completedAt && facts.completedAt !== facts.date ? [`- Concluída em: ${oneLine(facts.completedAt)}`] : [];
  return [
    '# Relatório da Retro',
    '',
    `- Retro: \`${oneLine(facts.retro_id)}\``,
    `- Repositório: \`${oneLine(facts.repository)}\``,
    `- Data: ${oneLine(facts.date)}`,
    ...completed,
    `- Release: ${facts.release === null ? 'não registrada' : oneLine(facts.release)}`,
    '',
  ];
}

function factorySections(facts: RetroReportFacts, works: ReadonlyMap<string, RetroReportWork>): string[] {
  const factory = facts.candidates.filter(candidate => candidate.destination === 'factory');
  return retroAudiences.flatMap(audience => [
    `### ${audience}`,
    '',
    ...listed(factory.filter(candidate => candidate.audience === audience).flatMap(candidate => factoryCandidateLines(candidate, works))),
    '',
  ]);
}

/**
 * The Markdown of one Retro report: the header with the Retro, repository, date and release; the state of each handed Work and the
 * reference of an addressed one; the published Candidates with their links; the unpublished and rejected ones with their reason; and
 * the Factory Candidates grouped by audience, each citing its Works with their dates. No path of the Host reaches the text.
 */
export function retroReportText(facts: RetroReportFacts): string {
  const works = new Map(facts.works.map(work => [work.work_id, work]));
  const published = facts.candidates.filter(reportPublished);
  const unpublished = facts.candidates.flatMap(candidate => {
    const line = notPublishedLine(candidate);
    return line === null ? [] : [line];
  });
  const lines = [
    ...headerLines(facts),
    '## Works da Retro',
    '',
    ...listed(facts.works.map(workLine)),
    '',
    '## Candidatos publicados',
    '',
    ...listed(published.map(publishedLine)),
    '',
    '## Candidatos não publicados',
    '',
    ...listed([...unpublished, ...facts.rejected.map(rejectedLine)]),
    '',
    '## Candidatos da fábrica',
    '',
    ...factorySections(facts, works),
  ];
  return `${withoutHostPaths(lines.join('\n')).trimEnd()}\n`;
}

/** One existing report as the retention sees it: its Retro, repository, arrival order and the instant the report counts from. */
export type RetroReportRetention = { retro_id: string; repository: string; sequence: number; atMs: number };

/**
 * The reports the retention removes: those past `days` of the Work details retention, except the last report of each repository, which
 * stays as its memory. A report without a readable instant is kept, never removed by a guess.
 */
export function retroReportsToRemove(records: readonly RetroReportRetention[], input: { days: number; nowMs: number }): string[] {
  const latest = new Map<string, number>();
  for (const record of records) {
    const key = record.repository.toLowerCase();
    latest.set(key, Math.max(latest.get(key) ?? record.sequence, record.sequence));
  }
  const limitMs = Math.max(0, input.days) * 86_400_000;
  return records
    .filter(record => {
      if (record.sequence === latest.get(record.repository.toLowerCase())) return false;
      return Number.isFinite(record.atMs) && input.nowMs >= record.atMs + limitMs;
    })
    .map(record => record.retro_id);
}

/** One page of a stored report: its text, where it starts, the size of the whole report and where the next page starts (null: the end). */
export type RetroReportSlice = { text: string; offset: number; length: number; nextOffset: number | null };

/**
 * The page of a report that starts at `offset` (in characters) and whose JSON encoding fits `budgetBytes`: it ends after the last whole
 * line that fits, or at the budget when not even one line fits, and never splits a character. An offset past the end gives an empty page.
 */
export function retroReportSlice(report: string, offset: number, budgetBytes: number): RetroReportSlice {
  const start = Math.min(Math.max(0, Math.floor(offset)), report.length);
  const encoded = (end: number) => Buffer.byteLength(JSON.stringify(report.slice(start, end)));
  // Every character takes at least one byte of the encoding: the page never reaches past `start + budgetBytes`.
  const furthest = Math.min(report.length, start + Math.max(0, budgetBytes));
  let fits = start;
  let over = furthest + 1;
  if (encoded(furthest) <= budgetBytes) fits = furthest;
  else
    while (over - fits > 1) {
      const middle = Math.floor((fits + over) / 2);
      if (encoded(middle) <= budgetBytes) fits = middle;
      else over = middle;
    }
  let end = fits;
  if (end < report.length) {
    const line = report.lastIndexOf('\n', end - 1);
    if (line >= start) end = line + 1;
    else if (end > start && /[\uD800-\uDBFF]/.test(report[end - 1]!)) end -= 1;
  }
  return { text: report.slice(start, end), offset: start, length: report.length, nextOffset: end < report.length ? end : null };
}
