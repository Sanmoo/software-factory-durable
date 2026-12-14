// The index the Factory writes for each Work it hands to the Retrospector: the timeline, the signals, the reasons of the Corrections, the
// human repair requests, the human commits it incorporated, the Opinions, the Findings, the Treatments, the Validations and the cost. Pure:
// the caller passes the facts it took from the Work's record, and nothing of the Host reaches the text.

/** One instant of the Work, as the index lists it. */
export type RetroIndexMoment = { at: string; what: string };
/** The reason of a Correction or of a human repair request: its code and what it names (a check, a workflow, a comment). */
export type RetroIndexReason = { at: string; code: string; subject: string | null };

/**
 * What the index of one handed Work says. Every item is text the Operator could read in `factory show`: no path of the Host, no session and
 * no tracker text, which arrive by their own means.
 */
export type RetroWorkIndex = {
  ticket: string;
  repository: string;
  result: string;
  /** The SDK's estimate of what the Work spent; null when it was not measured. */
  costUsd: number | null;
  signals: readonly string[];
  timeline: readonly RetroIndexMoment[];
  corrections: readonly RetroIndexReason[];
  humanRepairs: readonly RetroIndexMoment[];
  humanCommits: readonly { at: string; commit: string; summary: string }[];
  opinions: readonly { round: number; role: string; conclusion: string; code: string | null }[];
  findings: readonly { round: number; role: string; summary: string }[];
  treatments: readonly { round: number; role: string; finding: string; outcome: string; justification: string | null }[];
  /** What its Builder declared of each gate of the repository on delivery, and the reason it gave for a failure or a gate not run. */
  validations: readonly { at: string; gate: string; outcome: string; reason: string | null }[];
};

/** An absolute path of the Host, in a text a person wrote (a Reviewer's finding, a Correction's subject): never in the index. */
const hostPath = /(?<![:\w/])\/(?:[\w.-]+\/?)+/g;

/** The text without the absolute paths it may carry, so the index never names one: a URL and a relative path are kept as they are. */
export const withoutHostPaths = (text: string) => text.replace(hostPath, '<path>');
/** Whether a text names no absolute path of the Host. */
export const hostPathFree = (text: string) => withoutHostPaths(text) === text;

const line = (text: string) =>
  withoutHostPaths(text)
    .replace(/[\r\n]+/g, ' ')
    .trim();
const optional = (value: string | null | undefined) => (value === null || value === undefined || value === '' ? '' : ` · ${line(value)}`);
const section = (title: string, items: readonly string[]) => [`## ${title}`, '', ...(items.length ? items.map(item => `- ${item}`) : ['- none']), ''];

/**
 * The Markdown index of one handed Work: one section per kind of item the Retrospector decides on, every list in the order the Factory
 * recorded it, and the cost as the SDK estimates it. It carries the ticket reference, never a path of the Host.
 */
export function retroWorkIndexText(facts: RetroWorkIndex): string {
  const cost = facts.costUsd === null ? 'not measured' : `${facts.costUsd.toFixed(2)} USD (SDK estimate)`;
  return [
    `# Work ${facts.ticket}`,
    '',
    `- Repository: ${facts.repository}`,
    `- Result: ${facts.result}`,
    `- Cost: ${cost}`,
    `- Signals: ${facts.signals.length ? facts.signals.join(', ') : 'none'}`,
    '',
    ...section(
      'Timeline',
      facts.timeline.map(moment => `${moment.at} ${line(moment.what)}`),
    ),
    ...section(
      'Corrections',
      facts.corrections.map(reason => `${reason.at} ${reason.code}${optional(reason.subject)}`),
    ),
    ...section(
      'Human repair requests',
      facts.humanRepairs.map(moment => `${moment.at} ${line(moment.what)}`),
    ),
    ...section(
      'Human commits incorporated',
      facts.humanCommits.map(commit => `${commit.at} ${commit.commit} ${line(commit.summary)}`),
    ),
    ...section(
      'Opinions',
      facts.opinions.map(opinion => `round ${opinion.round} · ${opinion.role} · ${opinion.conclusion}${optional(opinion.code)}`),
    ),
    ...section(
      'Findings',
      facts.findings.map(finding => `round ${finding.round} · ${finding.role} · ${line(finding.summary)}`),
    ),
    ...section(
      'Treatments',
      facts.treatments.map(
        treatment => `round ${treatment.round} · ${treatment.role} · ${treatment.outcome} · ${line(treatment.finding)}${optional(treatment.justification)}`,
      ),
    ),
    ...section(
      'Validations',
      facts.validations.map(check => `${check.at} ${check.gate} · ${check.outcome}${optional(check.reason)}`),
    ),
  ].join('\n');
}

/** The activation's list of the Works and where their index is, as the Retrospector reads it. */
export function retroIndexListing(facts: readonly { ticket: string; file: string; signals: readonly string[] }[], directory: string): string {
  if (!facts.length) return `No Work was handed to this Retro.\n`;
  return [
    `The index of each handed Work is one file under ${directory}:`,
    '',
    ...facts.map(work => `- ${work.ticket}: ${directory}/${work.file} (signals: ${work.signals.join(', ') || 'none'})`),
    '',
  ].join('\n');
}
