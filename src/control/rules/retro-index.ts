// The index the Factory writes for each Work it hands to the Retrospector: the timeline, the signals, the reasons of the Corrections, the
// human repair requests, the human commits it incorporated, the Opinions, the Findings, the Treatments, the declared gates, the cost and the
// sessions of every Execution it hands over. Pure: the caller passes the facts it took from the Work's record, and nothing of the Host
// reaches the text.

import { sessionFormats, type SessionFormat } from '../../contracts/index.js';

/** One session the attempt receives, as the index points to it: role, Execution, format and, when it was handed over, the path the
 * commands see; otherwise the code that kept it out. */
export type RetroIndexSession = {
  role: 'builder' | 'reviewer';
  executionId: string;
  format: SessionFormat;
  path: string | null;
  code: string | null;
};

/** The part of one Execution the sessions of a Work are read from: its identity and the Builder session's recorded format. */
export type RetroSessionExecution = { executionId: string; end: { session?: { format?: SessionFormat | undefined } | null } | null };
/** One preserved session copy as the Work's retention records it. */
type PreservedSession = {
  id: string;
  role: 'builder' | 'reviewer';
  executionId: string;
  sha256: string;
  state: 'preserved' | 'lost' | 'failed';
  code: string | null;
  usage?: { sha256: string; bytes: number };
};
/** What the sessions of one Work are read from: its Executions and the preserved copies its retention records. */
export type RetroSessionWork = {
  previousExecutions: readonly RetroSessionExecution[];
  execution: RetroSessionExecution | null;
  retention?: { sessions: readonly PreservedSession[] } | null;
};
/** Where the copy of one preserved session is named: its role, Execution, format and copy name, with what its record says of it. */
export type RetroSessionRecord = {
  role: 'builder' | 'reviewer';
  executionId: string;
  format: SessionFormat;
  /** The name of its preserved copy under the Work's Records `sessions/` directory, without `.jsonl`. */
  name: string;
  sha256: string;
  state: 'preserved' | 'lost' | 'failed';
  code: string | null;
};

/** One instant of the Work, as the index lists it. */
export type RetroIndexMoment = { at: string; what: string };
/** The reason of a Correction or of a human repair request: its code and what it names (a check, a workflow, a comment). */
export type RetroIndexReason = { at: string; code: string; subject: string | null };

/**
 * What the index of one handed Work says. Every item is text the Operator could read in `factory show`: no path of the Host and no tracker
 * text. The sessions arrive by their own means: the index names each one with the path the commands of the attempt see.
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
  gates: readonly { at: string; gate: string; outcome: string; reason: string | null }[];
  /** The sessions of its Executions the attempt receives, or the code of the one it could not hand over. */
  sessions: readonly RetroIndexSession[];
};

const knownFormat = (format: unknown): SessionFormat =>
  typeof format === 'string' && (Object.values(sessionFormats) as string[]).includes(format) ? (format as SessionFormat) : sessionFormats.pi;

/** The format the Harness recorded a session in: the usage record only a Claude Code worker keeps signs one, the Builder's own session
 * carries its format, and the rest are the Pi's. */
function sessionFormatOf(session: PreservedSession, execution: RetroSessionExecution | undefined): SessionFormat {
  if (session.usage) return sessionFormats['claude-code'];
  return session.role === 'builder' && execution?.end?.session ? knownFormat(execution.end.session.format) : sessionFormats.pi;
}

/** The Work's Executions, oldest first. */
const sessionsExecutions = (work: RetroSessionWork) => [
  ...work.previousExecutions,
  ...(work.execution && !work.previousExecutions.some(item => item.executionId === work.execution!.executionId) ? [work.execution] : []),
];

/**
 * The sessions of every Execution of the Work as its record knows them, oldest Execution first and each Execution's in the order it
 * preserved them: the Builder and the Reviewers, in the format its Harness recorded. A session whose copy was not preserved keeps the
 * state and the code its record gave it.
 */
export function retroSessionRecords(work: RetroSessionWork): RetroSessionRecord[] {
  const executions = sessionsExecutions(work);
  const position = new Map(executions.map((execution, index) => [execution.executionId, index]));
  const order = (session: PreservedSession) => position.get(session.executionId) ?? executions.length;
  return [...(work.retention?.sessions ?? [])]
    .sort((left, right) => order(left) - order(right))
    .map(session => ({
      role: session.role,
      executionId: session.executionId,
      format: sessionFormatOf(session, executions[position.get(session.executionId) ?? -1]),
      name: session.id.startsWith('session:') ? session.id.slice('session:'.length) : session.id,
      sha256: session.sha256,
      state: session.state,
      code: session.code,
    }));
}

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
/** One session of the index: the path came from the environment's mount (never a text a person wrote) and is listed as the commands see it. */
const sessionLine = (session: RetroIndexSession) =>
  `${line(session.role)} · Execution ${line(session.executionId)} · ${line(session.format)} · ${
    session.path ?? `unavailable: ${line(session.code ?? 'SESSION_UNAVAILABLE')}`
  }`;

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
      'Declared gates',
      facts.gates.map(check => `${check.at} ${check.gate} · ${check.outcome}${optional(check.reason)}`),
    ),
    ...section('Sessions', facts.sessions.map(sessionLine)),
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
