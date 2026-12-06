import { impediment } from './impediment-owner.js';
import {
  environmentDeclarationPath,
  factoryDirectoryLimits,
  factoryDirectoryPath,
  factoryDirectoryReservedName,
  factoryDockerfilePath,
  isFactoryDirectoryDeclaration,
  type EnvironmentDeclaration,
  type EnvironmentDeclarationError,
  type EnvironmentDeclarationObservation,
  type FactoryDirectoryListing,
} from '../../contracts/index.js';
import type { Impediment, OriginDivergenceView, WorkEnvironment } from '../types.js';

/** Ticket 44: the Work-scoped impediments of the environment declaration (any of them keeps the Work from starting). */
export const environmentImpedimentCodes = ['ENVIRONMENT_NOT_EVALUATED', 'ENVIRONMENT_NOT_DECLARED', 'ENVIRONMENT_DECLARATION_INVALID'] as const;

export const environmentExample =
  'schemaVersion: 1 / apk: [{ name: <alpine package>, version: <exact version with -rN> }] / ' +
  'images (optional): [{ reference: <registry>/<path>@sha256:<digest> }]';

const directoryExample = 'a Dockerfile of the development environment the Work runs in; the files it COPYs go in .factory/ too';

/** What the texts of a read name (the declaration, the file to create when it is absent, an example) and the layout its state keeps. */
const declarationTexts = (observation: EnvironmentDeclarationObservation) =>
  'layout' in observation && observation.layout === 'directory'
    ? { declaration: `${factoryDirectoryPath}/`, create: factoryDockerfilePath, example: directoryExample, marked: { layout: observation.layout } }
    : { declaration: environmentDeclarationPath, create: environmentDeclarationPath, example: environmentExample, marked: {} };

function entryError(entry: FactoryDirectoryListing['entries'][number]): string | null {
  if (entry.type === 'symlink') return 'a symlink; only regular files are allowed';
  if (entry.type === 'other') return 'not a regular file (a submodule or another kind of entry); only regular files are allowed';
  return entry.path.split('/')[0] === factoryDirectoryReservedName ? `${factoryDirectoryReservedName} is reserved for the Factory` : null;
}

function factoryDirectoryErrors(entries: FactoryDirectoryListing['entries']): EnvironmentDeclarationError[] {
  const errors: EnvironmentDeclarationError[] = [];
  const where = (path: string) => `${factoryDirectoryPath}/${path}`;
  if (entries.length > factoryDirectoryLimits.files) errors.push({ path: factoryDirectoryPath, message: `at most ${factoryDirectoryLimits.files} files` });
  if (entries.reduce((total, entry) => total + entry.size, 0) > factoryDirectoryLimits.bytes)
    errors.push({ path: factoryDirectoryPath, message: `at most ${factoryDirectoryLimits.bytes} bytes in total` });
  for (const entry of entries) {
    const message = entryError(entry);
    if (message) errors.push({ path: where(entry.path), message });
  }
  if (!entries.some(entry => entry.path === 'Dockerfile' && entry.type === 'file'))
    errors.push({ path: factoryDockerfilePath, message: 'required: a regular file describing the development environment the Work runs in' });
  // A file is listed without its content only beyond the bounds; reported on its own when nothing else explains it.
  if (!errors.length)
    for (const entry of entries) if (entry.content === undefined) errors.push({ path: where(entry.path), message: 'its content was not read' });
  return errors.slice(0, 32);
}

/**
 * (pure) The `.factory/` directory listed at the base commit, as a declaration: valid when it holds a regular `Dockerfile`, only regular
 * files, none under the name reserved for the Factory, within the bounds. The Dockerfile itself is not interpreted. The hash (`sha256`,
 * injected) is that of its canonical manifest, one `<sha256>  <path>` line per file sorted by path, so a change to any file changes it;
 * it is null when some file has no content to hash.
 */
export function evaluateFactoryDirectory(
  listing: FactoryDirectoryListing,
  sha256: (text: string) => string,
): Extract<EnvironmentDeclarationObservation, { kind: 'declared' | 'invalid' }> {
  const { observedAt, commit } = listing;
  const entries = [...listing.entries].sort((left, right) => (left.path < right.path ? -1 : 1));
  const files = entries.flatMap(({ path, type, sha256, content }) => (type === 'file' && sha256 && content !== undefined ? [{ path, sha256, content }] : []));
  const hash = files.length === entries.length ? sha256(files.map(file => `${file.sha256}  ${file.path}\n`).join('')) : null;
  const errors = factoryDirectoryErrors(entries);
  if (errors.length || hash === null) return { kind: 'invalid', observedAt, commit, layout: 'directory', sha256: hash, errors };
  return { kind: 'declared', observedAt, commit, sha256: hash, declaration: { files } };
}

/** A declared read on a Work: the first pin, the same pin (null: nothing to record), the base moved under the same declaration, or a change. */
function pinnedOutcome(current: WorkEnvironment, observation: Extract<EnvironmentDeclarationObservation, { kind: 'declared' }>, at: string) {
  const before = current.state === 'pinned' ? current.pin : null;
  if (before?.commit === observation.commit && before.sha256 === observation.sha256) return null;
  const same = before?.sha256 === observation.sha256;
  const { commit, sha256, declaration } = observation;
  return {
    environment: {
      state: 'pinned' as const,
      pinnedAt: current.state === 'pinned' && same ? current.pinnedAt : at,
      observedAt: observation.observedAt,
      pin: { path: pinPath(declaration), commit, sha256, declaration },
    },
    impediment: null,
    event: !before ? `environment-pinned:${commit}:${sha256}` : same ? null : `environment-changed:${before.commit}:${before.sha256}->${commit}:${sha256}`,
  };
}

/** An Execution as far as the base of its checkout goes: the commit it was built on (null: none was) and whether it restarted from the base. */
type StartedExecution = {
  executionId: string;
  request: { baseCommit: string | null };
  bootNotice?: { origin?: 'rewritten' | 'restarted' | undefined } | undefined;
};

/** (pure) The base commit the Work's checkout was first built on since its last restart from the base (Executions oldest first), or null. */
export function startedBase(executions: readonly StartedExecution[]): string | null {
  const restart = executions.findLastIndex(item => item.bootNotice?.origin === 'restarted');
  return (
    executions
      .slice(Math.max(0, restart))
      .map(item => item.request.baseCommit)
      .find((commit): commit is string => typeof commit === 'string') ?? null
  );
}

/** A restart from the base that the Work branch's absence asked about and that no Execution started yet. */
function restartPending(executions: readonly StartedExecution[], divergence: OriginDivergenceView | undefined): boolean {
  if (divergence?.kind !== 'branch-absent' || !(divergence.state === 'awaiting-answer' || divergence.state === 'restart-authorized')) return false;
  const asked = executions.findIndex(item => item.executionId === divergence.executionId);
  return !executions.slice(asked + 1).some(item => item.bootNotice?.origin === 'restarted');
}

/**
 * (pure) The commit whose declaration the next Execution of the Work prepares its guest from: the base its checkout is built on. Null is
 * the tip of the base, read with the declaration (a first Execution, or a restart from the base); otherwise the base the Work started
 * from, which a Recovery or a resumption continues. A declaration changed on the Work branch never defines the guest.
 */
export function environmentCommit(work: {
  previousExecutions?: readonly StartedExecution[] | undefined;
  execution?: StartedExecution | null | undefined;
  originDivergence?: OriginDivergenceView | undefined;
}): string | null {
  const executions = [...(work.previousExecutions ?? []), ...(work.execution ? [work.execution] : [])];
  return restartPending(executions, work.originDivergence) ? null : startedBase(executions);
}

const pinPath = (declaration: EnvironmentDeclaration) => (isFactoryDirectoryDeclaration(declaration) ? factoryDirectoryPath : environmentDeclarationPath);

/** The state of a Work created by this release before its first read (admission or `factory new`). */
export function environmentNotEvaluated(since: string): { environment: WorkEnvironment; impediment: Impediment } {
  return {
    environment: { state: 'not-evaluated', since, code: null },
    impediment: impediment({
      code: 'ENVIRONMENT_NOT_EVALUATED',
      scope: 'work',
      since,
      nextStep: `The environment declaration (${environmentDeclarationPath} at the base commit) has not been read yet; polling reads it before any start.`,
    }),
  };
}

/**
 * (pure) What one read of the declaration does to a Work (a legacy Work without `environment` never changes: it keeps its prepared
 * generic environment). `declared` pins it (by commit + sha256) and lifts the environment impediments; a pinned Work follows the
 * declaration read again, and a change of it is a history entry naming both. `missing`/`invalid` keep the Work from starting with an
 * impediment that says what to create or which paths are wrong, also when another declaration was pinned before: never a return to it.
 * `unavailable` keeps a Work not evaluated and concludes nothing about a pinned one. Never a fallback to the generic guest.
 */
export function environmentOutcome(
  current: WorkEnvironment | undefined,
  observation: EnvironmentDeclarationObservation,
  context: { workId: string; repository: string; base: string; at: string },
): { environment: WorkEnvironment; impediment: Impediment | null; event: string | null } | null {
  if (!current) return null;
  const where = `${context.repository} (${context.base}`;
  if (observation.kind === 'declared') return pinnedOutcome(current, observation, context.at);
  const texts = declarationTexts(observation);
  if (observation.kind === 'missing') {
    return {
      environment: { state: 'not-declared', commit: observation.commit, observedAt: observation.observedAt, ...texts.marked },
      event: current.state === 'not-declared' ? null : `environment-not-declared:${observation.commit}`,
      impediment: impediment({
        code: 'ENVIRONMENT_NOT_DECLARED',
        scope: 'work',
        since: context.at,
        nextStep:
          `${where} at ${observation.commit.slice(0, 12)}) has no ${texts.create}; every repository declares the environment its Work runs in. ` +
          `Merge that file into ${context.base} (${texts.example}); polling re-reads it and this Work starts with the declared environment. ` +
          'There is no fallback to the generic guest.',
      }),
    };
  }
  if (observation.kind === 'invalid') {
    const errors = observation.errors
      .slice(0, 8)
      .map(item => `${item.path}: ${item.message}`)
      .join('; ');
    return {
      environment: {
        state: 'invalid',
        commit: observation.commit,
        sha256: observation.sha256,
        errors: observation.errors.slice(0, 32),
        observedAt: observation.observedAt,
        ...texts.marked,
      },
      event:
        current.state === 'invalid' && current.sha256 === observation.sha256
          ? null
          : `environment-invalid:${observation.commit}:${observation.sha256 ?? 'none'}`,
      impediment: impediment({
        code: 'ENVIRONMENT_DECLARATION_INVALID',
        scope: 'work',
        since: context.at,
        nextStep:
          `${texts.declaration} of ${where} at ${observation.commit.slice(0, 12)}) is invalid: ${errors}${observation.errors.length > 8 ? '; …' : ''}. ` +
          `Fix it on ${context.base} (${texts.example}); polling re-reads it. There is no fallback to the generic guest.`,
      }),
    };
  }
  return unreadOutcome(current, observation, context.at, where);
}

/** An unread declaration: a Work not pinned yet stays not evaluated (it never starts on a guess); a pinned one is left as it is. */
function unreadOutcome(
  current: WorkEnvironment,
  observation: Extract<EnvironmentDeclarationObservation, { kind: 'unavailable' }>,
  at: string,
  where: string,
): { environment: WorkEnvironment; impediment: Impediment; event: null } | null {
  if (current.state === 'pinned') return null;
  return {
    environment: { state: 'not-evaluated', since: current.state === 'not-evaluated' ? current.since : at, code: observation.code },
    event: null,
    impediment: impediment({
      code: 'ENVIRONMENT_NOT_EVALUATED',
      scope: 'work',
      since: at,
      nextStep:
        `The environment declaration of ${where}) could not be read (${observation.code}); nothing is concluded and the Work does not start until it is read. ${observation.nextStep}`.slice(
          0,
          1024,
        ),
    }),
  };
}
