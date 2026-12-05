import { environmentDeclarationPath } from '../../contracts/index.js';
import type { Impediment, ImpedimentOwner, WorkView } from '../types.js';
import { fenced } from './continuation.js';
import { newCycleRefusalSteps, type NewCycleRefusalCode } from './new-cycle.js';

// Pure rules of the Notice on a GitHub Ticket: which Impediments of a Work wait for a native act of the developer or for the operator, the
// identity that keeps one Notice per Impediment, and its text. No I/O, clock or storage.

export type NoticeFacts = Pick<WorkView, 'result' | 'repository' | 'impediments' | 'environment' | 'authorization' | 'newCycleRefusal'> & {
  publication?: { baseChange?: { from: string; to: string; pullRequest: number } | null | undefined } | null | undefined;
  /** Where the failure behind a blocked recovery is: a refused start, the blocking failure returned, or the failure that held the Execution. */
  execution: {
    blockedStart?: { code: string } | undefined;
    blockedRequest?: { code: string } | undefined;
    held?: { code: string } | null | undefined;
  } | null;
  /** The sandbox capabilities the Work's pinned declaration requires and the installation lacks (derived at each read, never stored). */
  missingCapabilities: readonly string[];
  /** Identities of the Notices already recorded for the Work. */
  told: readonly string[];
};
export type DueNotice = { key: string; code: string; owner: Exclude<ImpedimentOwner, 'none'>; body: string };

/** What a Notice says: what happened, who resolves it and the act; its reasons make its identity. */
type Told = { reasons: readonly string[]; happened: string[]; act: string };

const quoted = (text: string) => `\`${text.replaceAll('`', "'")}\``;
const reread = 'The Software Factory reads it again on each pass';

function undeclared(work: NoticeFacts): Told | null {
  const { base, repository } = work.repository;
  if (work.environment?.state !== 'not-declared') return null;
  return {
    reasons: [],
    happened: [`This Work cannot start: ${quoted(repository)} has no ${quoted(environmentDeclarationPath)} on ${quoted(base)}.`],
    act: `Commit ${quoted(environmentDeclarationPath)}, declaring the environment the Work runs in, to ${quoted(base)}. ${reread} and starts the Work.`,
  };
}

function invalidDeclaration(work: NoticeFacts): Told | null {
  const { base } = work.repository;
  const environment = work.environment;
  if (environment?.state !== 'invalid') return null;
  return {
    reasons: [environment.sha256 ?? environment.commit],
    happened: [
      `This Work cannot start: ${quoted(environmentDeclarationPath)} on ${quoted(base)} is invalid:`,
      '',
      fenced(
        environment.errors
          .slice(0, 8)
          .map(item => `${item.path}: ${item.message}`)
          .join('\n'),
      ),
    ],
    act: `Commit a fix of ${quoted(environmentDeclarationPath)} to ${quoted(base)}. ${reread} and starts the Work.`,
  };
}

function baseChanged(work: NoticeFacts): Told | null {
  const change = work.publication?.baseChange;
  if (!change) return null;
  return {
    reasons: [change.to],
    happened: [
      `The base of pull request #${change.pullRequest} was changed from ${quoted(change.from)} to ${quoted(change.to)} outside the Software Factory; this Work does not continue on another base.`,
    ],
    act: `Change the base of pull request #${change.pullRequest} back to ${quoted(change.from)}. ${reread} and resumes the Work.`,
  };
}

/** The failure behind a blocked recovery: a refused start first, then the blocking failure returned, then the one that held the Execution. */
function blockingFailure(execution: NoticeFacts['execution']): { start: boolean; code: string | undefined } {
  const start = execution?.blockedStart?.code;
  return { start: start !== undefined, code: start ?? execution?.blockedRequest?.code ?? execution?.held?.code };
}

function recoveryBlocked(work: NoticeFacts): Told {
  const { start, code: failure } = blockingFailure(work.execution);
  return {
    reasons: failure ? [failure] : [],
    happened: [
      `This Work stopped: ${start ? 'its start was refused' : 'its Execution ended'}${failure ? ` with ${quoted(failure)}` : ''}, a failure of the ` +
        'Software Factory installation (its configuration, credentials or login) that trying again cannot fix.',
    ],
    act: 'The operator fixes the installation; there is nothing to do on this Ticket.',
  };
}

function capabilityMissing(work: NoticeFacts): Told {
  const missing = [...work.missingCapabilities].sort();
  return {
    reasons: missing,
    happened: [
      `This Work cannot start: ${quoted(environmentDeclarationPath)} of ${quoted(work.repository.repository)} requires a sandbox capability this installation does not provide (${missing.join(', ')}).`,
    ],
    act:
      "The operator changes the installation's sandbox. Or you cancel the Work by removing the admission label, change the declaration and " +
      'put the label back: a new cycle starts with the declaration as it is then.',
  };
}

/**
 * The Impediments told by a Notice, with who resolves them and what it says (null while the facts behind it are missing); any other one is
 * told by a Question, passes by itself or is the operator's alone.
 */
const noticed: Readonly<Record<string, { owner: DueNotice['owner']; told(work: NoticeFacts): Told | null }>> = {
  ENVIRONMENT_NOT_DECLARED: { owner: 'developer', told: undeclared },
  ENVIRONMENT_DECLARATION_INVALID: { owner: 'developer', told: invalidDeclaration },
  BASE_TARGET_CHANGED: { owner: 'developer', told: baseChanged },
  RECOVERY_BLOCKED: { owner: 'operator', told: recoveryBlocked },
  SANDBOX_CAPABILITY_MISSING: { owner: 'operator', told: capabilityMissing },
};

/** The label whose removal cancels the Work, as its admission read it. */
const labelOf = (work: NoticeFacts) => ('basis' in work.authorization && 'label' in work.authorization.basis ? work.authorization.basis.label.name : null);

function body(work: NoticeFacts, owner: DueNotice['owner'], told: Told) {
  const label = labelOf(work);
  return [
    '**Software Factory notice**',
    '',
    ...told.happened,
    '',
    `Who resolves it: ${owner === 'developer' ? 'you, on GitHub' : 'the operator of the Software Factory installation'}.`,
    '',
    told.act,
    ...(owner === 'operator'
      ? ['', `There is nothing to answer here. Removing the ${label ? `label ${quoted(label)}` : 'admission label'} from this issue cancels the Work.`]
      : []),
  ].join('\n');
}

/**
 * The Notices an open Work owes: one per Impediment that waits for a native act of the developer or for the operator, unless a Question
 * already tells it. Its identity is the code and its reasons: the same Impediment, while it persists or comes back with the same reasons, is
 * never told again; other reasons are another Notice. Waits without an owner, the installation's pause and the stops the Factory recovers
 * from by itself are never noticed.
 */
export function noticesDue(work: NoticeFacts): DueNotice[] {
  if (work.result === 'delivered' || work.result === 'cancelled') return refusalNotice(work);
  if (work.result !== 'open') return [];
  const capability: Impediment[] = work.missingCapabilities.length
    ? [{ code: 'SANDBOX_CAPABILITY_MISSING', scope: 'work', owner: 'operator', nextStep: '' }]
    : [];
  const due: DueNotice[] = [];
  for (const impediment of [...work.impediments, ...capability]) {
    const notice = noticeOf(impediment, work);
    if (notice && !work.told.includes(notice.key) && !due.some(item => item.key === notice.key)) due.push(notice);
  }
  return due;
}

/** The Notice an Impediment makes, when a Notice tells it and its facts are known. */
function noticeOf(impediment: Impediment, work: NoticeFacts): DueNotice | null {
  const kind = noticed[impediment.code];
  if (!kind || impediment.owner !== kind.owner || impediment.questionId !== undefined) return null;
  const told = kind.told(work);
  if (!told) return null;
  return { key: [impediment.code, ...told.reasons].join(':'), code: impediment.code, owner: kind.owner, body: body(work, kind.owner, told) };
}

/**
 * The Notice of an ended cycle whose label, put back on the Ticket, did not start the next one: one per set of reasons. The label stays; the
 * cycle starts by itself once the reasons are gone.
 */
function refusalNotice(work: NoticeFacts): DueNotice[] {
  const codes = (work.newCycleRefusal?.codes ?? []) as NewCycleRefusalCode[];
  const key = ['NEW_CYCLE_REFUSED', ...[...codes].sort()].join(':');
  if (!codes.length || work.told.includes(key)) return [];
  const label = labelOf(work);
  const body = [
    '**Software Factory notice**',
    '',
    `The ${label ? `label ${quoted(label)}` : 'admission label'} is back on this issue, but a new cycle cannot start yet:`,
    '',
    ...codes.map(code => `- ${newCycleRefusalSteps[code] ?? code}`),
    '',
    `Keep the label on the issue. ${reread} and starts the new cycle once nothing of the previous one is left.`,
  ].join('\n');
  return [{ key, code: 'NEW_CYCLE_REFUSED', owner: 'developer', body }];
}
