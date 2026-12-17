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
  type LizardServiceFactory,
  type SandboxAdapter,
} from '../sandbox/index.js';
import type { Diagnostic } from '../contracts/index.js';
import type { RetroIssueSource, RetroRepositoryOutput } from '../control/index.js';
import { parseInstallationConfiguration, retroRetentionErrors, type FactoryDefinition, type TicketSourceConfiguration } from './configuration-schema.js';
import { tolerantDocument } from './configuration-document.js';
import {
  repositoryFactoryDefinition,
  validateFactoryDefinition,
  type FactoryDefinitionComposer,
  type FactoryDefinitionComposition,
  type FactoryDefinitionReport,
  type FactoryDefinitionSource,
  type FactoryDefinitionTipReader,
} from './factory-definition.js';

export {
  configurationSchemaVersion,
  factoryDefinitionSchemaVersion,
  type FactoryDefinition,
  type InstallationConfiguration,
  type McpProfileConfiguration,
  type McpServerConfiguration,
  type RetroConfiguration,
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
 * The available repository outputs of the Retro, per repository, in `ticketSources` order: the first Ticket source with Triage on that
 * serves it wins. A GitHub source serves its repository with its `retro.label` (default `factory:retro`) and Triage request label
 * (`triage.needsTriage`); a Jira source serves each repository of its routes, and only with `retro.issueTypeId`, with the component of the
 * route and its `retro.label`. A repository with no such source has no repository output and behaves as if `retro.repository` were off.
 */
export function retroRepositoryOutputs(effective: {
  triage: TriageAvailability;
  ticketSources: readonly TicketSourceConfiguration[];
}): RetroRepositoryOutput[] {
  const on = new Set<unknown>(triageSources(effective));
  const outputs = new Map<string, RetroRepositoryOutput>();
  const add = (output: RetroRepositoryOutput) => {
    const key = output.repository.toLowerCase();
    if (!outputs.has(key)) outputs.set(key, output);
  };
  for (const source of effective.ticketSources) {
    if (!source.triage || !on.has(source)) continue;
    if (source.tracker === 'github') {
      add({
        tracker: 'github',
        repository: source.repository,
        retroLabel: source.retro?.label ?? 'factory:retro',
        triageRequestLabel: source.triage.needsTriage,
      });
      continue;
    }
    if (!source.retro?.issueTypeId) continue;
    for (const route of source.routes)
      add({
        tracker: 'jira',
        repository: route.repository,
        siteId: source.siteId,
        url: source.url,
        projectId: source.projectId,
        retroLabel: source.retro.label,
        triageRequestLabel: source.triage.needsTriage,
        issueTypeId: source.retro.issueTypeId,
        componentId: route.componentId,
      });
  }
  return [...outputs.values()];
}

/**
 * The Ticket source of each repository, in `ticketSources` order, with the label of its Retro issues: the memory of earlier Retros the
 * Retrospector reads, whatever the repository output is on or off. A GitHub source names its repository; a Jira source each repository of
 * its routes. A repository with no source has no Retro issue in its memory.
 */
export function retroIssueSources(effective: { ticketSources: readonly TicketSourceConfiguration[] }): RetroIssueSource[] {
  const sources = new Map<string, RetroIssueSource>();
  const add = (source: RetroIssueSource) => {
    const key = source.repository.toLowerCase();
    if (!sources.has(key)) sources.set(key, source);
  };
  for (const source of effective.ticketSources) {
    if (source.tracker === 'github') {
      add({ tracker: 'github', repository: source.repository, retroLabel: source.retro?.label ?? 'factory:retro' });
      continue;
    }
    for (const route of source.routes)
      add({
        tracker: 'jira',
        repository: route.repository,
        siteId: source.siteId,
        url: source.url,
        projectId: source.projectId,
        retroLabel: source.retro?.label ?? 'factory:retro',
      });
  }
  return [...sources.values()];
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

/**
 * A factory.yaml validated against the installation under `root`: the Factory definition, or its errors, each naming `file`. By default the
 * installation's own; `factory definition validate` passes another file, as the Operator named it.
 */
export async function readFactoryDefinition(root: string, file = 'factory.yaml') {
  const read = await tolerantDocument(resolve(root, file));
  if (!read) return { valid: false as const, errors: [{ code: 'FACTORY_DEFINITION_UNREADABLE', path: file }] };
  const definition = await validateFactoryDefinition(root, read.document);
  return definition.valid ? definition : { valid: false as const, errors: definition.errors.map(error => ({ file, ...error })) };
}

/** One configured Sandbox adapter of the installation: its Slots and its effective profile, interpreted by the Sandbox only. */
export type ConfiguredSandboxEntry = { adapter: SandboxAdapter; concurrency: number; configuration: unknown };
/** The installation configuration of a `config.yaml` as the Controller reads it: the schema's, with the adapters the Sandbox selected. */
export type InstallationEffective = Extract<Awaited<ReturnType<typeof parseInstallationConfiguration>>, { valid: true }>['effective'] & {
  sandboxes: readonly ConfiguredSandboxEntry[];
};
/** A validated Factory definition as the Controller composes it: the installation's configuration under the definition's blocks, which share no key with it. */
export type FactoryDefinitionEffective = InstallationEffective & FactoryDefinition;
/** The installation's selected Sandbox adapters, in the Operator's order: each with its Slots and its effective profile. */
const selectedSandboxes = (selection: ReturnType<typeof selectSandboxAdapters>): ConfiguredSandboxEntry[] =>
  selection.status === 'selected' ? selection.adapters.map(({ adapter, concurrency, configuration }) => ({ adapter, concurrency, configuration })) : [];
/** The errors of a reading that is not valid: the installation configuration's, the Factory definition's and the Sandbox adapters'. */
const readingErrors = (
  parsed: ReturnType<typeof parseInstallationConfiguration>,
  definition: { valid: true } | { valid: false; errors: readonly { code: string; path: string; message?: string }[] },
  adapters: readonly { code: string; path: string; message?: string }[],
) => [...(parsed.valid ? [] : parsed.errors), ...(definition.valid ? [] : definition.errors), ...adapters];
/** The Retro period against the retention of the Work details: a refused file has its own errors already, so only a valid pair is decided. */
const retentionErrors = (
  parsed: ReturnType<typeof parseInstallationConfiguration>,
  definition: { valid: true; effective: FactoryDefinition } | { valid: false; errors: readonly { code: string; path: string; message?: string }[] },
) => (parsed.valid && definition.valid ? retroRetentionErrors(definition.effective.retro, parsed.effective.retentionDays) : []);
/** The installation's configuration as the Controller reads it: the schema's, with the adapters the Sandbox selected; undefined when the schema refuses it. */
const installationConfiguration = (
  parsed: ReturnType<typeof parseInstallationConfiguration>,
  selection: ReturnType<typeof selectSandboxAdapters>,
): InstallationEffective | undefined => (parsed.valid ? { ...parsed.effective, sandboxes: selectedSandboxes(selection) } : undefined);
/** The definition the composition reads: the definition's blocks over the installation's configuration. */
const definitionOver = (installation: InstallationEffective, definition: FactoryDefinition): FactoryDefinitionEffective => ({
  ...installation,
  ...definition,
});
/** Whether Triage is on for a definition: one of its Ticket sources carries a `triage` block and this Host serves the Investigation Environment. */
const triageOfDefinition = (definition: { ticketSources: readonly { triage?: unknown }[] }, probe: InvestigationHostProbe): Promise<TriageAvailability> =>
  triageAvailability(definition.ticketSources.filter(source => source.triage).length, probe);
/** How this Controller composes a definition over the installation's configuration, with the Triage it asks for: `composeFactoryDefinition` of
 * the release it runs; absent (a development checkout, `doctor`, `upgrade`), the definition is validated alone. */
export type ComposeEffectiveDefinition<Composed> = (
  effective: FactoryDefinitionEffective,
  triage: TriageAvailability,
) => Promise<FactoryDefinitionComposition<Composed>>;
/**
 * What one reading of the Factory definition is given: how it reads the tip (without it, the applied copy alone), whether the copy is left as
 * it is (`upgrade` never writes the definition), the composition this Controller has (absent, the definition is validated alone) and the Host
 * probe the Triage of each definition asks.
 */
type DefinitionReading<Composed> = {
  readTip: FactoryDefinitionTipReader | undefined;
  readOnly: boolean | undefined;
  compose: ComposeEffectiveDefinition<Composed> | undefined;
  probe: InvestigationHostProbe;
};
/** The composer of the definitions read over `installation`: each one's blocks over it, with the Triage its Ticket sources ask of this Host,
 * and refused where its Retro period reaches the retention of the Work details, the rule only a reading of both files decides. */
export const definitionComposer =
  <Composed>(
    installation: InstallationEffective,
    probe: InvestigationHostProbe,
    compose: ComposeEffectiveDefinition<Composed>,
  ): FactoryDefinitionComposer<Composed> =>
  async definition => {
    // The Retro period is decided by both files, so a definition a repository gives is refused here, where it meets the installation, and a
    // tip that reaches the retention is never applied.
    const retention = retroRetentionErrors(definition.retro, installation.retentionDays);
    if (retention.length > 0) return { status: 'refused', errors: retention };
    const effective = definitionOver(installation, definition);
    return compose(effective, await triageOfDefinition(effective, probe));
  };

/**
 * The definition a repository gives, with what Control uses of it: the tip at the start, otherwise the applied copy, over the installation's
 * configuration — and the composition this Controller has, which a definition it refuses is invalid by.
 */
async function repositoryDefinitionOf<Composed>(
  root: string,
  source: FactoryDefinitionSource,
  installation: InstallationEffective,
  tip: DefinitionReading<Composed>,
) {
  const app = installation.githubApp;
  const { readTip, readOnly, compose, probe } = tip;
  // The Triage the definition in force decided: the composition of each definition read here decides it once, and this reading reuses it.
  let triage: TriageAvailability | undefined;
  const composed =
    compose &&
    definitionComposer(installation, probe, async (effective, decided) => {
      triage = decided;
      return compose(effective, decided);
    });
  const { definition, report } = await repositoryFactoryDefinition(root, source, readTip && (() => readTip(app, source)), readOnly, composed);
  return { definition, report, triage, composition: definition.valid ? definition.composed : undefined };
}
/** The Factory definition the installation runs: its repository's when config.yaml names one, otherwise its own factory.yaml. */
async function factoryDefinitionOf<Composed>(
  root: string,
  input: unknown,
  installation: ReturnType<typeof parseInstallationConfiguration>,
  effective: InstallationEffective | undefined,
  tip: DefinitionReading<Composed>,
): Promise<{
  definition: Awaited<ReturnType<typeof readFactoryDefinition>>;
  report?: FactoryDefinitionReport;
  composition?: Composed | undefined;
  triage?: TriageAvailability | undefined;
}> {
  const source = effective?.definition;
  if (effective && source) return repositoryDefinitionOf(root, source, effective, tip);
  // An invalid config.yaml naming a repository: which definition it means is unknown, and its own errors say why.
  if (!installation.valid && isRecord(input) && input['definition'] !== undefined) return { definition: { valid: false, errors: [] } };
  return { definition: await readFactoryDefinition(root) };
}

/** `triageHost`: what the Host lacks to triage; the real PATH and user systemd by default, a double in tests. */
/** `lambdaService`: how a Lambda installation's AWS account is reached; the `aws` CLI by default, a double in tests.
 * `hostTool`: whether a host tool of the SSH channel can be run; the real PATH by default, a double in tests.
 * `daytonaService`: how a Daytona entry's organization is reached; the Daytona SDK by default, a double in tests.
 * `lizardService`: how a Lizard entry's account is reached; the Lizard SDK by default, a double in tests.
 * `factoryDefinitionTip`: how the controller reads the tip of the definition branch at the start; without it, the applied copy alone.
 * `readOnly`: the tip is decided on as at the start and the applied copy is left as it is (`upgrade` never writes the Factory definition).
 * `composeFactoryDefinition`: how the Controller composes the definition it validates (`composeFactoryDefinition` of the release it runs);
 * without it, the definition is validated alone, and `composition` is absent. */
export async function readConfiguration<Composed = undefined>(
  root: string,
  {
    lambdaService,
    hostTool,
    daytonaService,
    lizardService,
    triageHost,
    factoryDefinitionTip,
    readOnly,
    composeFactoryDefinition,
  }: {
    lambdaService?: LambdaServiceFactory;
    hostTool?: HostToolProbe;
    daytonaService?: DaytonaServiceFactory;
    lizardService?: LizardServiceFactory;
    triageHost?: InvestigationHostProbe;
    factoryDefinitionTip?: FactoryDefinitionTipReader | undefined;
    readOnly?: boolean;
    composeFactoryDefinition?: ComposeEffectiveDefinition<Composed> | undefined;
  } = {},
) {
  const composeSandbox = (adapter: SandboxAdapter) =>
    createSandbox({
      root,
      adapter,
      ...(lambdaService ? { lambdaService } : {}),
      ...(hostTool ? { hostTool } : {}),
      ...(daytonaService ? { daytonaService } : {}),
      ...(lizardService ? { lizardService } : {}),
    });
  const read = await tolerantDocument(join(root, 'config.yaml'));
  if (!read) {
    // No adapter is named, so no adapter's checks run.
    return {
      configuration: { valid: false as const, errors: [{ code: 'CONFIGURATION_UNREADABLE', path: 'config.yaml' }] },
      checks: [] as Diagnostic[],
      versions: {} as Record<string, string | null>,
      composition: undefined as Composed | undefined,
      installation: undefined as InstallationEffective | undefined,
    };
  }
  const input = read.document;
  const parsed = parseInstallationConfiguration(input);
  // The adapters the Sandbox selects, read before the definition: the composition of a definition runs over them.
  const selection = selectSandboxAdapters(input);
  const installation = installationConfiguration(parsed, selection);
  // The Host's Triage prerequisites, probed once and asked for each definition read here.
  const probe = triageHost ?? createInvestigationHostProbe();
  const {
    definition,
    report,
    composition,
    triage: decided,
  } = await factoryDefinitionOf(root, input, parsed, installation, {
    readTip: factoryDefinitionTip,
    readOnly,
    compose: composeFactoryDefinition,
    probe,
  });
  const { checks, versions, errors } = await validateSandboxes(input, selection, composeSandbox);
  // The adapters the list names and the Sandbox's profile of each: a list it refuses refuses the reading.
  const adaptersRefused = selection.status !== 'selected' || errors.length > 0;
  // A Retro whose period reaches the retention of the Work details would hand over Works the retention already erased: it is refused.
  const retention = retentionErrors(parsed, definition);
  if (!installation || !definition.valid || adaptersRefused || retention.length > 0) {
    return {
      checks,
      versions,
      definition: report,
      composition,
      installation,
      configuration: { valid: false as const, errors: [...readingErrors(parsed, definition, errors), ...retention] },
    };
  }
  const effective = definitionOver(installation, definition.effective);
  // A `triage` block only turns on where the Host can run the Investigation Environment; the diagnostic says what is missing. The
  // composition of the definition in force already decided it when this Controller composes one.
  const triage = decided ?? (await triageOfDefinition(effective, probe));
  return {
    checks: [...checks, ...triageDiagnostics(triage)],
    versions,
    definition: report,
    composition,
    installation,
    configuration: {
      valid: true as const,
      effective: {
        ...effective,
        recoveryBackoffSeconds: [5, 15, 45],
        triage,
      },
    },
  };
}
