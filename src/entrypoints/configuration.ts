import { lstat, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import {
  createInvestigationHostProbe,
  createSandbox,
  sandboxAdapters,
  selectSandboxAdapters,
  type DaytonaServiceFactory,
  type HostToolProbe,
  type InvestigationHostProbe,
  type InvestigationPrerequisite,
  type LambdaServiceFactory,
  type SandboxAdapter,
} from '../sandbox/index.js';
import type { Diagnostic } from '../contracts/index.js';
import {
  configurationDocument,
  parseFactoryDefinition,
  parseInstallationConfiguration,
  type FactoryDefinition,
  type InstallationConfiguration,
} from './configuration-schema.js';

export {
  configurationSchemaVersion,
  factoryDefinitionSchemaVersion,
  type FactoryDefinition,
  type InstallationConfiguration,
  type McpProfileConfiguration,
  type McpServerConfiguration,
  type TicketSourceConfiguration,
  type TriagerConfiguration,
} from './configuration-schema.js';

/**
 * Whether Triage is on in this installation: `off` when no Ticket source carries a `triage` block, `unavailable` when a source asks
 * for it and the Host lacks a prerequisite of the Investigation Environment (the Sandbox module probes the Host), `on` otherwise.
 */
export type TriageAvailability = { status: 'off' } | { status: 'on' } | { status: 'unavailable'; missing: InvestigationPrerequisite[] };
/** `sources`: how many Ticket sources carry a `triage` block. The Host is probed only when one does. */
async function triageAvailability(sources: number, probe: InvestigationHostProbe): Promise<TriageAvailability> {
  if (sources === 0) return { status: 'off' };
  const missing = await probe();
  return missing.length === 0 ? { status: 'on' } : { status: 'unavailable', missing };
}
/** The installation diagnostic of a configured Triage (none while it is off: nothing was asked of the Host). */
function triageDiagnostics(availability: TriageAvailability): Diagnostic[] {
  if (availability.status === 'off') return [];
  const on = availability.status === 'on';
  return [
    {
      id: 'triage:prerequisites',
      status: on ? 'ok' : 'blocked',
      message: on
        ? 'The Host has what the Investigation Environment needs (Linux, bwrap, unprivileged namespaces, user systemd, git, rg).'
        : `Triage is off in every Ticket source: the Host lacks ${availability.missing.join(', ')}. Works are admitted as without the triage block.`,
      nextStep: 'Administrator provides the named Host prerequisite, or the operator removes the `triage` block; nothing is installed or repaired.',
    },
  ];
}
/**
 * The Ticket sources where Triage is on: the ones carrying a `triage` block, and none while the Host lacks a prerequisite. The only
 * reading of "is Triage on for this source" (the configured block alone never starts a Triage).
 */
export function triageSources<Source extends { triage?: unknown }>(effective: {
  triage: TriageAvailability;
  ticketSources: readonly Source[];
}): (Source & { triage: NonNullable<Source['triage']> })[] {
  if (effective.triage.status !== 'on') return [];
  return effective.ticketSources.filter((source): source is Source & { triage: NonNullable<Source['triage']> } => source.triage !== undefined);
}

/**
 * Each adapter of the list validated by the Sandbox with its own Slots (the Lambda adapter compares them with its account quota). A refused
 * list is still diagnosed by the adapters it names, each once, and never by the host checks of an adapter it does not name.
 */
async function validateSandboxes(
  input: unknown,
  selection: ReturnType<typeof selectSandboxAdapters>,
  sandbox: (adapter: SandboxAdapter) => ReturnType<typeof createSandbox>,
) {
  const validated = await Promise.all(
    (selection.status === 'selected' ? selection.adapters : listedAdapters(input)).map(entry => sandbox(entry.adapter).validate(entry.configuration, entry)),
  );
  const errors: { code: string; path: string; message?: string }[] =
    selection.status === 'selected' ? validated.flatMap(item => (item.configuration.valid ? [] : [...item.configuration.errors])) : selection.errors;
  return {
    // The checks every adapter shares (the host tools of the channel) are shown once.
    checks: [...new Map(validated.flatMap(item => item.checks).map(check => [check.id, check])).values()],
    versions: Object.assign({}, ...validated.map(item => item.versions)) as Record<string, string | null>,
    errors,
  };
}
/** The entries of a refused list that name a Sandbox adapter, the first of each type: its profile and its Slots when they are a number. */
function listedAdapters(input: unknown): { adapter: SandboxAdapter; configuration: unknown; concurrency?: number }[] {
  const list = isRecord(input) && Array.isArray(input['sandboxes']) ? input['sandboxes'] : [];
  const named = new Set<unknown>();
  return list.flatMap(entry => {
    const adapter = isRecord(entry) ? sandboxAdapters.find(item => item === entry['adapter']) : undefined;
    if (!isRecord(entry) || !adapter || named.has(adapter)) return [];
    named.add(adapter);
    const { concurrency, ...configuration } = entry;
    return [{ adapter, configuration, ...(typeof concurrency === 'number' ? { concurrency } : {}) }];
  });
}
const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);

/** A YAML file of the installation root as a document, or undefined when it is missing, not a regular file or not plain YAML. */
async function readDocument(path: string): Promise<{ document: unknown } | undefined> {
  try {
    const info = await lstat(path);
    if (!info.isFile() || info.isSymbolicLink()) return undefined;
    return { document: configurationDocument(await readFile(path, 'utf8')) };
  } catch {
    // Parser diagnostics can contain the offending scalar (including a secret).
    return undefined;
  }
}

/** The credential files a Factory definition cites, each by the dotted path that cites it. */
const citedCredentialFiles = (definition: FactoryDefinition): [path: string, file: string][] => [
  ...Object.entries(definition.models).flatMap(([role, model]): [string, string][] =>
    model.credentialFile ? [[`models.${role}.credentialFile`, model.credentialFile]] : [],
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

/**
 * A factory.yaml validated against the installation under `root`: the Factory definition, or its errors, each naming `file`. By default the
 * installation's own; `factory definition validate` passes another file, as the Operator named it.
 */
export async function readFactoryDefinition(root: string, file = 'factory.yaml') {
  const read = await readDocument(resolve(root, file));
  if (!read) return { valid: false as const, errors: [{ code: 'FACTORY_DEFINITION_UNREADABLE', path: file }] };
  const definition = await validateFactoryDefinition(root, read.document);
  return definition.valid ? definition : { valid: false as const, errors: definition.errors.map(error => ({ file, ...error })) };
}

type ConfigurationError = { code: string; path: string; file?: string; message?: string; commit?: string };
/** The repository, branch and App installation of the Factory definition, from config.yaml's `definition` block. */
export type FactoryDefinitionSource = NonNullable<InstallationConfiguration['definition']>;
/** The tip of the definition branch: the commit and its factory.yaml (null when the commit has none), or why it was not read. */
export type FactoryDefinitionTip = { kind: 'read'; commit: string; text: string | null } | { kind: 'unread'; code: string };
export type FactoryDefinitionTipReader = (githubApp: InstallationConfiguration['githubApp'], source: FactoryDefinitionSource) => Promise<FactoryDefinitionTip>;
/**
 * The Factory definition a repository gives: the source, the commit of the applied copy (null without one) and, when the tip was not applied,
 * the refused tip with its errors or the code of the failed read.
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
  const version = read && isRecord(read.document) ? read.document['schemaVersion'] : undefined;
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

/**
 * The tip at the start: applied and copied with its commit when valid; otherwise refused, and recorded beside the copy, which is kept.
 * `notApplied`: what the report says of a tip that was not applied (without a read, the tip the copy recorded). `readOnly`: the same
 * decision, and the copy is left as it is.
 */
async function applyTip(
  root: string,
  source: FactoryDefinitionSource,
  tip: FactoryDefinitionTip | undefined,
  copy: AppliedCopy | undefined,
  readOnly: boolean,
) {
  if (tip?.kind !== 'read') return { applied: undefined, refused: undefined, notApplied: tip ? { unread: tip.code } : copy?.tip };
  const validated = await validateFactoryDefinitionText(root, tip.text);
  if (validated.valid) {
    if (!readOnly) await writeAppliedCopy(root, appliedCopy(source, tip.commit, tip.text!));
    return { applied: { definition: validated, report: { ...source, commit: tip.commit } }, refused: undefined, notApplied: undefined };
  }
  const refused = await refuseTip(root, copy, tip.commit, validated.errors, readOnly);
  return { applied: undefined, refused, notApplied: refused };
}
/** A tip that is not valid: its errors name the branch's factory.yaml, and it is recorded beside the copy, which is kept. */
async function refuseTip(root: string, copy: AppliedCopy | undefined, commit: string, errors: ConfigurationError[], readOnly: boolean) {
  const refused = { commit, errors: errors.map(error => ({ file: 'factory.yaml', ...error })) };
  if (copy && !readOnly) await writeAppliedCopy(root, { ...copy, tip: refused });
  return refused;
}
/**
 * The Factory definition of a repository: at the start (`readTip`), a valid tip is applied and copied with its commit; an invalid tip is
 * recorded beside the copy, which is kept. The copy is what runs when the tip is invalid or unread, and all that is read without `readTip`.
 */
export async function repositoryFactoryDefinition(
  root: string,
  source: FactoryDefinitionSource,
  readTip?: () => Promise<FactoryDefinitionTip>,
  readOnly = false,
) {
  const copy = await readAppliedCopy(root, source);
  const tip = readTip ? await readTip() : undefined;
  const { applied: tipApplied, refused, notApplied } = await applyTip(root, source, tip, copy, readOnly);
  if (tipApplied) return tipApplied;
  const reported = notApplied ? { tip: notApplied } : {};
  if (!copy) return { definition: { valid: false as const, errors: withoutCopy(source, tip, refused) }, report: { ...source, commit: null, ...reported } };
  const applied = await validateFactoryDefinitionText(root, copy.text);
  return {
    definition: applied.valid ? applied : { valid: false as const, errors: applied.errors.map(error => ({ file: appliedCopyFile, ...error })) },
    report: { ...source, commit: copy.commit, ...reported },
  };
}

/**
 * The Factory definition of a repository while the controller runs from `started`, the report of its start. Each polling cycle, `pending`
 * reads the tip: the commit of a valid tip the controller does not run yet, which it applies by restarting; an invalid one is refused as
 * at the start, and `report` names it. An unread tip changes nothing. `stopped`: the run stopped cleanly to apply `commit`, which becomes
 * the applied copy, so a start that reads a newer invalid tip, or none, still runs it.
 */
export function watchFactoryDefinition(root: string, started: FactoryDefinitionReport, readTip: () => Promise<FactoryDefinitionTip>) {
  let report = started;
  let valid: { commit: string; text: string } | undefined;
  return {
    report: () => report,
    async pending(): Promise<string | null> {
      const tip = await readTip();
      if (tip.kind !== 'read' || tip.commit === report.commit) return null;
      if (report.tip && 'commit' in report.tip && report.tip.commit === tip.commit) return null;
      const validated = await validateFactoryDefinitionText(root, tip.text);
      if (validated.valid) {
        valid = { commit: tip.commit, text: tip.text! };
        return tip.commit;
      }
      report = { ...report, tip: await refuseTip(root, await readAppliedCopy(root, report), tip.commit, validated.errors, false) };
      return null;
    },
    async stopped(commit: string) {
      if (valid?.commit === commit) await writeAppliedCopy(root, appliedCopy(report, valid.commit, valid.text));
    },
  };
}

/** The Factory definition the installation runs: its repository's when config.yaml names one, otherwise its own factory.yaml. */
async function factoryDefinitionOf(
  root: string,
  input: unknown,
  installation: ReturnType<typeof parseInstallationConfiguration>,
  tip: { readTip: FactoryDefinitionTipReader | undefined; readOnly: boolean },
): Promise<{ definition: Awaited<ReturnType<typeof readFactoryDefinition>>; report?: FactoryDefinitionReport }> {
  const source = installation.valid ? installation.effective.definition : undefined;
  if (installation.valid && source) {
    const app = installation.effective.githubApp;
    const { readTip, readOnly } = tip;
    return repositoryFactoryDefinition(root, source, readTip && (() => readTip(app, source)), readOnly);
  }
  // An invalid config.yaml naming a repository: which definition it means is unknown, and its own errors say why.
  if (!installation.valid && isRecord(input) && input['definition'] !== undefined) return { definition: { valid: false, errors: [] } };
  return { definition: await readFactoryDefinition(root) };
}

/** `triageHost`: what the Host lacks to triage; the real PATH and user systemd by default, a double in tests. */
/** `lambdaService` (v2 ticket 02): how a Lambda installation's AWS account is reached; the `aws` CLI by default, a double in tests.
 * `hostTool`: whether a host tool of the SSH channel can be run; the real PATH by default, a double in tests.
 * `daytonaService`: how a Daytona entry's organization is reached; the Daytona SDK by default, a double in tests.
 * `factoryDefinitionTip`: how the controller reads the tip of the definition branch at the start; without it, the applied copy alone.
 * `readOnly`: the tip is decided on as at the start and the applied copy is left as it is (`upgrade` never writes the Factory definition). */
export async function readConfiguration(
  root: string,
  {
    lambdaService,
    hostTool,
    daytonaService,
    triageHost,
    factoryDefinitionTip,
    readOnly = false,
  }: {
    lambdaService?: LambdaServiceFactory;
    hostTool?: HostToolProbe;
    daytonaService?: DaytonaServiceFactory;
    triageHost?: InvestigationHostProbe;
    factoryDefinitionTip?: FactoryDefinitionTipReader | undefined;
    readOnly?: boolean;
  } = {},
) {
  const composeSandbox = (adapter: SandboxAdapter) =>
    createSandbox({
      root,
      adapter,
      ...(lambdaService ? { lambdaService } : {}),
      ...(hostTool ? { hostTool } : {}),
      ...(daytonaService ? { daytonaService } : {}),
    });
  const read = await readDocument(join(root, 'config.yaml'));
  if (!read) {
    // No adapter is named, so no adapter's checks run.
    return {
      configuration: { valid: false as const, errors: [{ code: 'CONFIGURATION_UNREADABLE', path: 'config.yaml' }] },
      checks: [] as Diagnostic[],
      versions: {} as Record<string, string | null>,
    };
  }
  const input = read.document;
  const parsed = parseInstallationConfiguration(input);
  const { definition, report } = await factoryDefinitionOf(root, input, parsed, { readTip: factoryDefinitionTip, readOnly });
  const selection = selectSandboxAdapters(input);
  const { checks, versions, errors } = await validateSandboxes(input, selection, composeSandbox);
  if (!parsed.valid || !definition.valid || selection.status !== 'selected' || errors.length > 0) {
    const definitionErrors = definition.valid ? [] : definition.errors;
    return {
      checks,
      versions,
      definition: report,
      configuration: { valid: false as const, errors: [...(parsed.valid ? [] : parsed.errors), ...definitionErrors, ...errors] },
    };
  }
  const effective = { ...parsed.effective, ...definition.effective };
  // A `triage` block only turns on where the Host can run the Investigation Environment; the diagnostic says what is missing.
  const triage = await triageAvailability(effective.ticketSources.filter(source => source.triage).length, triageHost ?? createInvestigationHostProbe());
  return {
    checks: [...checks, ...triageDiagnostics(triage)],
    versions,
    definition: report,
    configuration: {
      valid: true as const,
      effective: {
        ...effective,
        // The installation's adapters in the Operator's order: each with its Slots and its effective profile.
        sandboxes: selection.adapters.map(({ adapter, concurrency, configuration }) => ({ adapter, concurrency, configuration })),
        recoveryBackoffSeconds: [5, 15, 45],
        triage,
      },
    },
  };
}
