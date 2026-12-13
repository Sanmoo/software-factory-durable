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
import { parseInstallationConfiguration, type FactoryDefinition } from './configuration-schema.js';
import { tolerantDocument } from './configuration-document.js';
import {
  repositoryFactoryDefinition,
  validateFactoryDefinition,
  type FactoryDefinitionComposer,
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
  type TicketSourceConfiguration,
  type TriagerConfiguration,
} from './configuration-schema.js';

/**
 * Whether Triage is on in this installation: `off` when no Ticket source carries a `triage` block, `unavailable` when a source asks
 * for it and the Host lacks a prerequisite of the Investigation Environment (the Sandbox module probes the Host), `on` otherwise.
 */
export type TriageAvailability = { status: 'off' } | { status: 'on' } | { status: 'unavailable'; missing: InvestigationPrerequisite[] };
/** `sources`: how many Ticket sources carry a `triage` block. The Host is probed only when one does. */
export async function triageAvailability(sources: number, probe: InvestigationHostProbe): Promise<TriageAvailability> {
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

/** The installation configuration of a `config.yaml`, as the schema validates it (its Sandbox adapters still unread by the Sandbox). */
export type InstallationEffective = Extract<Awaited<ReturnType<typeof parseInstallationConfiguration>>, { valid: true }>['effective'];
/** One configured Sandbox adapter of the installation: its Slots and its effective profile, interpreted by the Sandbox only. */
export type ConfiguredSandboxEntry = { adapter: SandboxAdapter; concurrency: number; configuration: unknown };
/**
 * A validated Factory definition as the Controller composes it: the installation's own configuration under the definition's blocks (the two
 * key sets never overlap), with the installation's selected Sandbox adapters.
 */
export type FactoryDefinitionEffective = Omit<InstallationEffective, 'sandboxes'> & { sandboxes: readonly ConfiguredSandboxEntry[] } & FactoryDefinition;
/** The installation's selected Sandbox adapters, in the Operator's order: each with its Slots and its effective profile. */
const selectedSandboxes = (selection: ReturnType<typeof selectSandboxAdapters>): ConfiguredSandboxEntry[] =>
  selection.status === 'selected' ? selection.adapters.map(({ adapter, concurrency, configuration }) => ({ adapter, concurrency, configuration })) : [];
/** The definition the composition reads: the installation's configuration under the definition's blocks. */
export const effectiveDefinition = (
  installation: InstallationEffective,
  definition: FactoryDefinition,
  sandboxes: readonly ConfiguredSandboxEntry[],
): FactoryDefinitionEffective => ({ ...installation, ...definition, sandboxes });
/** How this Controller composes the Factory definition it validates: `composeFactoryDefinition` of the release it runs, over the merged
 * definition; absent (a development checkout, `doctor`, `upgrade`), the definition is validated alone. */
export type FactoryDefinitionCompositionFactory<Composed> = (
  installation: InstallationEffective,
  sandboxes: readonly ConfiguredSandboxEntry[],
) => FactoryDefinitionComposer<Composed>;

/**
 * The definition a repository gives, with what Control uses of it: the tip at the start, otherwise the applied copy, over the installation's
 * configuration — and the composition this Controller has, which a definition it refuses is invalid by.
 */
async function repositoryDefinitionOf<Composed>(
  root: string,
  source: FactoryDefinitionSource,
  installation: Extract<ReturnType<typeof parseInstallationConfiguration>, { valid: true }>,
  tip: {
    readTip: FactoryDefinitionTipReader | undefined;
    readOnly: boolean | undefined;
    compose: FactoryDefinitionCompositionFactory<Composed> | undefined;
    sandboxes: readonly ConfiguredSandboxEntry[];
  },
) {
  const app = installation.effective.githubApp;
  const { readTip, readOnly, compose, sandboxes } = tip;
  const { definition, report } = await repositoryFactoryDefinition(
    root,
    source,
    readTip && (() => readTip(app, source)),
    readOnly,
    compose?.(installation.effective, sandboxes),
  );
  return definition.valid && definition.composed !== undefined ? { definition, report, composition: definition.composed } : { definition, report };
}
/** The Factory definition the installation runs: its repository's when config.yaml names one, otherwise its own factory.yaml. */
async function factoryDefinitionOf<Composed>(
  root: string,
  input: unknown,
  installation: ReturnType<typeof parseInstallationConfiguration>,
  tip: {
    readTip: FactoryDefinitionTipReader | undefined;
    readOnly: boolean | undefined;
    compose: FactoryDefinitionCompositionFactory<Composed> | undefined;
    sandboxes: readonly ConfiguredSandboxEntry[];
  },
): Promise<{
  definition: Awaited<ReturnType<typeof readFactoryDefinition>>;
  report?: FactoryDefinitionReport;
  composition?: Composed;
}> {
  const source = installation.valid ? installation.effective.definition : undefined;
  if (installation.valid && source) return repositoryDefinitionOf(root, source, installation, tip);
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
    composeFactoryDefinition?: FactoryDefinitionCompositionFactory<Composed> | undefined;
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
    };
  }
  const input = read.document;
  const parsed = parseInstallationConfiguration(input);
  // The adapters the Sandbox selects, read before the definition: the composition of a definition runs over them.
  const selection = selectSandboxAdapters(input);
  const sandboxes = selectedSandboxes(selection);
  const { definition, report, composition } = await factoryDefinitionOf(root, input, parsed, {
    readTip: factoryDefinitionTip,
    readOnly,
    compose: composeFactoryDefinition,
    sandboxes,
  });
  const { checks, versions, errors } = await validateSandboxes(input, selection, composeSandbox);
  if (!parsed.valid || !definition.valid || selection.status !== 'selected' || errors.length > 0) {
    const definitionErrors = definition.valid ? [] : definition.errors;
    return {
      checks,
      versions,
      definition: report,
      composition,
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
    composition,
    configuration: {
      valid: true as const,
      effective: {
        ...effective,
        // The installation's adapters in the Operator's order: each with its Slots and its effective profile.
        sandboxes,
        recoveryBackoffSeconds: [5, 15, 45],
        triage,
      },
    },
  };
}
