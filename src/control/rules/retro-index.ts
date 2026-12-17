// The index the Factory writes for each Work it hands to the Retrospector: the timeline, the signals, the reasons of the Corrections, the
// human repair requests, the human commits it incorporated, the Opinions, the Findings, the Treatments, the declared gates, the cost and the
// sessions of every Execution it hands over. Pure: the caller passes the facts it took from the Work's record, and nothing of the Host
// reaches the text.

import { sessionFormats, type RetroSessionCopy, type RetroSessionExecution, type RetroSessionsRequest, type SessionFormat } from '../../contracts/index.js';
import type { ExecutionView } from '../types.js';
import { executionsOf } from './executions.js';

/** One session the attempt receives, as the index points to it: role, Execution, format and, when it was handed over, the path the
 * commands see; otherwise the code that kept it out. `format` is null when neither the record nor the file named it (an unavailable copy
 * the record does not name). */
export type RetroIndexSession = {
  role: 'builder' | 'reviewer';
  executionId: string;
  format: SessionFormat | null;
  path: string | null;
  code: string | null;
};

/** One preserved session copy as the Work's retention records it. */
type PreservedSession = {
  id: string;
  role: 'builder' | 'reviewer';
  executionId: string;
  sha256: string;
  state: 'preserved' | 'lost' | 'failed';
  code: string | null;
  usage?: { sha256: string; bytes: number };
  /** The invocation of a Builder session the Execution recorded beside its working one; absent on the working and the Reviewers' copies. */
  invocationId?: string;
};
/** What the sessions of one Work are read from: its id, its Executions and the preserved copies its retention records. */
export type RetroSessionWork = {
  work_id: string;
  previousExecutions: readonly ExecutionView[];
  execution: ExecutionView | null;
  retention?: { sessions: readonly PreservedSession[] } | null;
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
  /** The sessions of its Executions the attempt receives, or the code of the one it could not hand over; absent: none to list. */
  sessions?: readonly RetroIndexSession[];
};

/** The format the Harness recorded a Builder session in; a record that names none is the Pi's (it predates the Harness). */
export const knownFormat = (format: unknown): SessionFormat =>
  typeof format === 'string' && (Object.values(sessionFormats) as string[]).includes(format) ? (format as SessionFormat) : sessionFormats.pi;

/** The Builder session the Execution returned, with the ref, hash and format its record names. */
const builderOf = (execution: ExecutionView): RetroSessionExecution['builder'] => {
  const session = execution.end?.session;
  return session ? { ref: session.ref, sha256: session.sha256, format: knownFormat(session.format) } : null;
};

/**
 * The copies of one Execution, in the order the Work's retention recorded them: its working Builder session and the Reviewers'. Another
 * Builder session the Execution recorded (a publication of the boot, a fresh gate correction, named by its invocation) is no session the Retro reads.
 */
const copiesOf = (executionId: string, sessions: readonly PreservedSession[]): RetroSessionCopy[] =>
  sessions
    .filter(session => session.executionId === executionId && !session.invocationId)
    .map(session => ({
      name: session.id.startsWith('session:') ? session.id.slice('session:'.length) : session.id,
      role: session.role,
      sha256: session.sha256,
      state: session.state,
      code: session.code,
      usage: Boolean(session.usage),
    }));

/**
 * What the Retro hands to the session reader for one handed Work: its Executions oldest first, each with its boot, its recorded Builder
 * session and its preserved copies; copies of an Execution the record no longer lists come after, grouped by Execution. Pure: the reader
 * resolves the format a copy does not name and applies the confined read.
 */
export function retroSessionRequest(work: RetroSessionWork): RetroSessionsRequest {
  const executions = executionsOf(work);
  const known = new Set(executions.map(execution => execution.executionId));
  const sessions = work.retention?.sessions ?? [];
  const orphans = [...new Set(sessions.map(session => session.executionId).filter(executionId => !known.has(executionId)))];
  return {
    workId: work.work_id,
    executions: [
      ...executions.map(execution => ({
        executionId: execution.executionId,
        invocationId: execution.invocationId ?? null,
        boot: execution.dispatch?.boot ?? null,
        builder: builderOf(execution),
        copies: copiesOf(execution.executionId, sessions),
      })),
      ...orphans.map(executionId => ({ executionId, invocationId: null, boot: null, builder: null, copies: copiesOf(executionId, sessions) })),
    ],
  };
}

/** An absolute path of the Host, in a text a person wrote (a Reviewer's finding, a Correction's subject): never in the index. */
const hostPath = /(?<![:\w/])\/(?:[\w.-]+\/?)+/g;

/** The text without the absolute paths it may carry, so the index never names one: a URL and a relative path are kept as they are. */
export const withoutHostPaths = (text: string) => text.replace(hostPath, '<path>');
/** Whether a text names no absolute path of the Host. */
export const hostPathFree = (text: string) => withoutHostPaths(text) === text;

/** One line of text without a path of the Host or a line break: the shared reading of every Retro text the Operator reads. */
export const oneLine = (text: string) =>
  withoutHostPaths(text)
    .replace(/[\r\n]+/g, ' ')
    .trim();
const optional = (value: string | null | undefined) => (value === null || value === undefined || value === '' ? '' : ` · ${oneLine(value)}`);
const section = (title: string, items: readonly string[]) => [`## ${title}`, '', ...(items.length ? items.map(item => `- ${item}`) : ['- none']), ''];
/** One session of the index: the path came from the environment's mount (never a text a person wrote) and is listed as the commands see it. */
const sessionLine = (session: RetroIndexSession) =>
  `${oneLine(session.role)} · Execution ${oneLine(session.executionId)} · ${oneLine(session.format ?? 'unknown')} · ${
    session.path ?? `unavailable: ${oneLine(session.code ?? 'SESSION_UNAVAILABLE')}`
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
      facts.timeline.map(moment => `${moment.at} ${oneLine(moment.what)}`),
    ),
    ...section(
      'Corrections',
      facts.corrections.map(reason => `${reason.at} ${reason.code}${optional(reason.subject)}`),
    ),
    ...section(
      'Human repair requests',
      facts.humanRepairs.map(moment => `${moment.at} ${oneLine(moment.what)}`),
    ),
    ...section(
      'Human commits incorporated',
      facts.humanCommits.map(commit => `${commit.at} ${commit.commit} ${oneLine(commit.summary)}`),
    ),
    ...section(
      'Opinions',
      facts.opinions.map(opinion => `round ${opinion.round} · ${opinion.role} · ${opinion.conclusion}${optional(opinion.code)}`),
    ),
    ...section(
      'Findings',
      facts.findings.map(finding => `round ${finding.round} · ${finding.role} · ${oneLine(finding.summary)}`),
    ),
    ...section(
      'Treatments',
      facts.treatments.map(
        treatment => `round ${treatment.round} · ${treatment.role} · ${treatment.outcome} · ${oneLine(treatment.finding)}${optional(treatment.justification)}`,
      ),
    ),
    ...section(
      'Declared gates',
      facts.gates.map(check => `${check.at} ${check.gate} · ${check.outcome}${optional(check.reason)}`),
    ),
    ...section('Sessions', (facts.sessions ?? []).map(sessionLine)),
  ].join('\n');
}
