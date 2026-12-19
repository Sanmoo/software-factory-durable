// The Factory definition: its one validator, and the one a repository gives, read at the tip of its branch and kept as the applied copy.
import { lstat, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { FactoryDefinitionInForce, FactoryDefinitionPort } from '../control/index.js';
import { configurationDocument, parseFactoryDefinition, type FactoryDefinition, type InstallationConfiguration } from './configuration-schema.js';

/** The credential files a Factory definition cites, each by the dotted path that cites it. */
const citedCredentialFiles = (definition: FactoryDefinition): [path: string, file: string][] => [
  // A Profile is cited once, at its own field, however many roles run it; one no role runs cites nothing that matters.
  ...new Map(
    Object.values(definition.models).flatMap((model): [string, string][] =>
      model.credentialFile ? [[`modelProfiles.${model.modelProfile}.credentialFile`, model.credentialFile]] : [],
    ),
  ),
  ...definition.ticketSources.flatMap((source, index): [string, string][] =>
    source.tracker === 'jira' ? [[`ticketSources.${index}.tokenFile`, source.tokenFile]] : [],
  ),
  ...definition.mcpServers.flatMap((server, index): [string, string][] => (server.tokenFile ? [[`mcpServers.${index}.tokenFile`, server.tokenFile]] : [])),
];

/**
 * The one validator of a Factory definition: its schema, then its references to the installation under `root` (every credential file
 * it cites exists there; each MCP Profile names a registered server, which the schema decides). Reads nothing but the cited paths' presence.
 */
export async function validateFactoryDefinition(root: string, input: unknown) {
  const parsed = parseFactoryDefinition(input);
  if (!parsed.valid) return parsed;
  const missing = await Promise.all(
    citedCredentialFiles(parsed.effective).map(async ([path, file]) =>
      lstat(join(root, file)).then(
        () => [],
        () => [{ code: 'CREDENTIAL_FILE_MISSING', path }],
      ),
    ),
  );
  return missing.flat().length ? { valid: false as const, errors: missing.flat() } : parsed;
}

type ConfigurationError = { code: string; path: string; file?: string; message?: string; commit?: string };
/**
 * What composing a validated Factory definition gives: what Control uses of it, or the refusal (a code and a reason per error) that makes
 * the definition invalid. A tip the composition refuses is refused as a tip the schema refuses; a copy it refuses is an invalid copy.
 */
export type FactoryDefinitionComposition<Composed> = { status: 'composed'; composed: Composed } | { status: 'refused'; errors: ConfigurationError[] };
/**
 * How a validated Factory definition, over the installation configuration it runs on, is composed: `composeFactoryDefinition` in production.
 * Absent, the definition is validated alone — its schema and the credential files it cites — as `definition validate` and `upgrade` read it.
 */
export type FactoryDefinitionComposer<Composed> = (definition: FactoryDefinition) => Promise<FactoryDefinitionComposition<Composed>>;
/** The repository, branch and App installation of the Factory definition, from config.yaml's `definition` block. */
export type FactoryDefinitionSource = NonNullable<InstallationConfiguration['definition']>;
/** The tip of the definition branch: the commit and its factory.yaml (null when the commit has none), or why it was not read. */
export type FactoryDefinitionTip = { kind: 'read'; commit: string; text: string | null } | { kind: 'unread'; code: string };
export type FactoryDefinitionTipReader = (githubApp: InstallationConfiguration['githubApp'], source: FactoryDefinitionSource) => Promise<FactoryDefinitionTip>;
/**
 * The Factory definition a repository gives: the source, the commit of the definition in force (the applied copy's, null without one) and,
 * when the tip was refused or not read, the refused tip with its errors or the code of the failed read.
 */
export type FactoryDefinitionReport = FactoryDefinitionSource & {
  commit: string | null;
  tip?: { commit: string; errors: ConfigurationError[] } | { unread: string };
};

/** The last valid Factory definition of the repository and its commit, in the installation root, private like config.yaml. */
export const appliedCopyFile = 'factory.applied.json';
/** What the copy keeps of its source: a copy of another repository or branch is not the installation's. */
type CopiedSource = Pick<FactoryDefinitionSource, 'repository' | 'branch'>;
type AppliedCopy = CopiedSource & { commit: string; text: string; tip?: { commit: string; errors: ConfigurationError[] } };
/** The copy of the valid factory.yaml `text` of `source` at `commit`. */
const appliedCopy = ({ repository, branch }: CopiedSource, commit: string, text: string): AppliedCopy => ({ repository, branch, commit, text });
/** The repository and branch the label of a Factory definition's source names, as the Operator reads it. */
export const factoryDefinitionBranch = (source: CopiedSource) => `${source.repository}@${source.branch}`;

/** The applied copy of `source`; undefined when absent, unreadable or copied from another repository or branch. */
async function readAppliedCopy(root: string, source: FactoryDefinitionSource): Promise<AppliedCopy | undefined> {
  try {
    const path = join(root, appliedCopyFile);
    if (!(await lstat(path)).isFile()) return undefined;
    const copy = JSON.parse(await readFile(path, 'utf8')) as AppliedCopy;
    // GitHub repository names are case-insensitive; branch names are not.
    const ours = copy.repository.toLowerCase() === source.repository.toLowerCase() && copy.branch === source.branch;
    return ours && typeof copy.commit === 'string' && typeof copy.text === 'string' ? copy : undefined;
  } catch {
    return undefined;
  }
}
/** Replaces the applied copy at once: a crash leaves the previous copy or the new one, never a part of it. */
async function writeAppliedCopy(root: string, copy: AppliedCopy) {
  const path = join(root, appliedCopyFile);
  const temporary = `${path}.${process.pid}.tmp`;
  await rm(temporary, { force: true });
  await writeFile(temporary, JSON.stringify(copy), { mode: 0o600, flag: 'wx' });
  await rename(temporary, path);
}
/** A factory.yaml text as a document; undefined when absent or not plain YAML. */
function factoryDefinitionDocument(text: string | null): { document: unknown } | undefined {
  try {
    return text === null ? undefined : { document: configurationDocument(text) };
  } catch {
    return undefined;
  }
}
/** A factory.yaml document through the one validator; an absent one is unreadable. */
const validateFactoryDefinitionDocument = (root: string, read: { document: unknown } | undefined) =>
  read
    ? validateFactoryDefinition(root, read.document)
    : { valid: false as const, errors: [{ code: 'FACTORY_DEFINITION_UNREADABLE', path: 'factory.yaml' }] as ConfigurationError[] };
/** A factory.yaml text through the one validator; absent or not plain YAML is unreadable. */
const validateFactoryDefinitionText = (root: string, text: string | null) => validateFactoryDefinitionDocument(root, factoryDefinitionDocument(text));
/** A factory.yaml through the schema, the credentials it cites and the composition: the validated definition and what Control uses of it, or its errors. */
type ComposedDefinition<Composed> =
  { valid: false; errors: ConfigurationError[] } | { valid: true; effective: FactoryDefinition; composed: Composed | undefined };
/**
 * A factory.yaml text through the one validator and then the composition this Controller has: a definition whose schema and citations
 * pass and whose composition refuses is not valid, and the refusal's errors are the errors of the definition.
 */
async function validateComposedDefinition<Composed>(
  root: string,
  text: string | null,
  compose?: FactoryDefinitionComposer<Composed>,
): Promise<ComposedDefinition<Composed>> {
  const validated = await validateFactoryDefinitionText(root, text);
  if (!validated.valid) return { valid: false as const, errors: validated.errors };
  if (!compose) return { valid: true as const, effective: validated.effective, composed: undefined };
  const composition = await compose(validated.effective);
  if (composition.status === 'refused') return { valid: false as const, errors: composition.errors };
  return { valid: true as const, effective: validated.effective, composed: composition.composed };
}

/**
 * The applied copy of `source` as this release reads it, with its commit, its schema version (null when unreadable) and its errors (none:
 * valid); undefined without a copy. Writes nothing: `upgrade` checks the copy against the release it runs.
 */
export async function readAppliedFactoryDefinition(root: string, source: FactoryDefinitionSource) {
  const copy = await readAppliedCopy(root, source);
  if (!copy) return undefined;
  const read = factoryDefinitionDocument(copy.text);
  const validated = await validateFactoryDefinitionDocument(root, read);
  // Unreadable: no schema version; its errors say why.
  const version = (read?.document as Record<string, unknown> | null | undefined)?.['schemaVersion'];
  return { commit: copy.commit, schemaVersion: Number.isSafeInteger(version) ? (version as number) : null, errors: validated.valid ? [] : validated.errors };
}

/** Why a repository gives no Factory definition when the installation holds no applied copy. */
function withoutCopy(source: FactoryDefinitionSource, tip: FactoryDefinitionTip | undefined, refused: AppliedCopy['tip']): ConfigurationError[] {
  if (refused) return refused.errors.map(error => ({ ...error, commit: refused.commit }));
  const branch = factoryDefinitionBranch(source);
  if (tip?.kind === 'unread')
    return [{ code: 'FACTORY_DEFINITION_BRANCH_UNREAD', path: 'definition', message: `${branch} was not read (${tip.code}) and there is no applied copy.` }];
  return [{ code: 'FACTORY_DEFINITION_NOT_APPLIED', path: 'definition', message: `No copy of ${branch} is applied yet; factory run reads the branch.` }];
}

/** The same definition report or applied copy without the tip it recorded. */
function withoutTip<T extends { tip?: unknown }>(value: T): Omit<T, 'tip'> {
  const { tip: _refused, ...kept } = value;
  return kept;
}

/**
 * The start with a tip whose factory.yaml text is the applied copy's: not a new definition. The definition in force is composed as at
 * any start, the report and the copy keep the copy's commit, and the copy is only rewritten to drop a refused tip it recorded.
 */
async function applyCopyText<Composed>(
  root: string,
  source: FactoryDefinitionSource,
  tip: Extract<FactoryDefinitionTip, { kind: 'read' }>,
  copy: AppliedCopy,
  compose?: FactoryDefinitionComposer<Composed>,
) {
  const validated = await validateComposedDefinition(root, tip.text, compose);
  if (copy.tip) await writeAppliedCopy(root, withoutTip(copy));
  return validated.valid
    ? {
        applied: { definition: validated, report: { ...source, commit: copy.commit }, composed: validated.composed },
        refused: undefined,
        notApplied: undefined,
        copyRefused: undefined,
      }
    : { applied: undefined, refused: undefined, notApplied: undefined, copyRefused: validated };
}

/**
 * The tip at the start: applied and copied with its commit when valid and its factory.yaml text is new; a tip with the applied copy's
 * text keeps the copy's commit and composes the definition in force; otherwise an invalid tip is refused and recorded beside the copy,
 * which is kept. `notApplied`: what the report says of a tip that was not applied (without a read, the tip the copy recorded).
 * `readOnly`: the reading of the upgrade, which leaves the copy as it is.
 */
async function applyTip<Composed>(
  root: string,
  source: FactoryDefinitionSource,
  tip: FactoryDefinitionTip | undefined,
  copy: AppliedCopy | undefined,
  readOnly: boolean,
  compose?: FactoryDefinitionComposer<Composed>,
) {
  if (tip?.kind !== 'read') return { applied: undefined, refused: undefined, notApplied: tip ? { unread: tip.code } : copy?.tip, copyRefused: undefined };
  if (!readOnly && copy && tip.text === copy.text) return applyCopyText(root, source, tip, copy, compose);
  const validated = await validateComposedDefinition(root, tip.text, compose);
  if (validated.valid) {
    if (!readOnly) await writeAppliedCopy(root, appliedCopy(source, tip.commit, tip.text!));
    return {
      applied: { definition: validated, report: { ...source, commit: tip.commit }, composed: validated.composed },
      refused: undefined,
      notApplied: undefined,
      copyRefused: undefined,
    };
  }
  const refused = await refuseTip(root, copy, tip.commit, validated.errors, readOnly);
  return { applied: undefined, refused, notApplied: refused, copyRefused: undefined };
}
/** A tip that is not valid: its errors name the branch's factory.yaml, and it is recorded beside the copy, which is kept. */
async function refuseTip(root: string, copy: AppliedCopy | undefined, commit: string, errors: ConfigurationError[], readOnly: boolean) {
  const refused = { commit, errors: errors.map(error => ({ file: 'factory.yaml', ...error })) };
  if (copy && !readOnly) await writeAppliedCopy(root, { ...copy, tip: refused });
  return refused;
}
/**
 * The Factory definition of a repository: at the start (`readTip`), a valid tip whose factory.yaml text is new is applied and copied with
 * its commit; a tip with the copy's text keeps the copy's commit; an invalid tip is recorded beside the copy, which is kept. The copy is
 * what runs when the tip is invalid or unread, and all that is read without `readTip`.
 */
export async function repositoryFactoryDefinition<Composed = undefined>(
  root: string,
  source: FactoryDefinitionSource,
  readTip?: () => Promise<FactoryDefinitionTip>,
  readOnly = false,
  compose?: FactoryDefinitionComposer<Composed>,
): Promise<{ definition: ComposedDefinition<Composed>; report: FactoryDefinitionReport }> {
  const copy = await readAppliedCopy(root, source);
  const tip = readTip ? await readTip() : undefined;
  const { applied: tipApplied, refused, notApplied, copyRefused } = await applyTip(root, source, tip, copy, readOnly, compose);
  if (tipApplied) return tipApplied;
  const reported = notApplied ? { tip: notApplied } : {};
  if (!copy) return { definition: { valid: false as const, errors: withoutCopy(source, tip, refused) }, report: { ...source, commit: null, ...reported } };
  // The copy the start runs goes through the same validation and the same composition: a copy the composition refuses is an invalid copy.
  const applied = copyRefused ?? (await validateComposedDefinition(root, copy.text, compose));
  return {
    definition: applied.valid ? applied : { valid: false as const, errors: applied.errors.map(error => ({ file: appliedCopyFile, ...error })) },
    report: { ...source, commit: copy.commit, ...reported },
  };
}

/**
 * The Factory definition of a repository while the controller runs from `started`, the report of its start. The factory.yaml text, byte a
 * byte, identifies the definition: each polling cycle, `apply` reads the tip, and a valid tip whose text differs from the one in force
 * becomes the definition in force and is written AT ONCE as the applied copy, so the run goes on with it — no pause, no wait for Slots, no
 * restart, and no Execution in progress touched. A tip whose commit differs and whose text equals the one in force is not a new definition: it
 * is not validated nor composed, nothing becomes applied, and a refused tip the report carries is cleared, with the copy's. A tip the schema,
 * the credentials or the composition refuse is refused as at the start, and the definition in force continues; an unread tip changes
 * nothing. The compositions of the definitions Executions fixed are kept in memory only, until the last of those Executions ends: nothing of
 * an old definition reaches the storage, and a restart during an Execution follows the rule of the day (it is interrupted, and its recovery
 * runs the definition in force).
 */
export function liveFactoryDefinition<Composed>(
  root: string,
  started: { report: FactoryDefinitionReport & { commit: string }; composed: Composed },
  readTip: () => Promise<FactoryDefinitionTip>,
  compose?: FactoryDefinitionComposer<Composed>,
): FactoryDefinitionPort & { report(): FactoryDefinitionReport } {
  let report: FactoryDefinitionReport = started.report;
  let inForce: { commit: string; composed: Composed } = { commit: started.report.commit, composed: started.composed };
  // The definitions Executions fixed, with how many of them still run: memory only, dropped with the last one.
  const held = new Map<string, { composed: Composed; executions: number }>();
  /** A tip with the factory.yaml text in force is not a new definition: a refused tip the report carries is cleared, with the copy's. */
  const keepTextInForce = async (copy: AppliedCopy) => {
    if (report.tip) report = withoutTip(report);
    if (copy.tip) await writeAppliedCopy(root, withoutTip(copy));
    return null;
  };
  return {
    report: () => report,
    commit: () => inForce.commit,
    async apply() {
      const tip = await readTip();
      if (tip.kind !== 'read' || tip.commit === inForce.commit) return null;
      // The factory.yaml text, byte a byte, identifies the definition; the copy holds the commit and the text in force.
      const copy = await readAppliedCopy(root, report);
      if (copy && copy.text === tip.text) return keepTextInForce(copy);
      // A tip already refused is not composed again at every cycle.
      if (report.tip && 'commit' in report.tip && report.tip.commit === tip.commit) return null;
      const validated = await validateComposedDefinition(root, tip.text, compose);
      if (!validated.valid) {
        report = { ...report, tip: await refuseTip(root, await readAppliedCopy(root, report), tip.commit, validated.errors, false) };
        return null;
      }
      await writeAppliedCopy(root, appliedCopy(report, tip.commit, tip.text!));
      inForce = { commit: tip.commit, composed: validated.composed as Composed };
      // The tip is applied: the report of the definition names the copy it now runs, with no refused tip beside it.
      report = { ...withoutTip(report), commit: tip.commit };
      return { commit: inForce.commit, composed: inForce.composed as FactoryDefinitionInForce };
    },
    hold(commit: string) {
      const fixedDefinition = held.get(commit);
      if (fixedDefinition) fixedDefinition.executions += 1;
      else if (commit === inForce.commit) held.set(commit, { composed: inForce.composed, executions: 1 });
    },
    release(commit: string) {
      const fixedDefinition = held.get(commit);
      if (!fixedDefinition) return;
      fixedDefinition.executions -= 1;
      if (fixedDefinition.executions <= 0) held.delete(commit);
    },
    fixed(commit: string) {
      const composed = commit === inForce.commit ? inForce.composed : held.get(commit)?.composed;
      return composed as FactoryDefinitionInForce | undefined;
    },
  };
}
