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
import type { RetroIssueSource, RetroOptions, RetroRepositoryOutput } from '../control/index.js';
import {
  parseInstallationConfiguration,
  retroRetentionErrors,
  type FactoryDefinition,
  type RetroConfiguration,
  type TicketSourceConfiguration,
} from './configuration-schema.js';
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
/** Whether the Retro can run on this Host: `off` without its block, `unavailable` when it asks for the Investigation Environment and the
 * Host lacks a prerequisite (then no Retro is launched), `on` otherwise. */
export type RetroAvailability = TriageAvailability;
/** `asked`: whether anything asks the Host for the Investigation Environment. The Host is probed only when something does. */
async function investigationAvailability(asked: boolean, probe: InvestigationHostProbe): Promise<TriageAvailability> {
  if (!asked) return { status: 'off' };
  const missing = await probe();
  return missing.length === 0 ? { status: 'on' } : { status: 'unavailable', missing };
}
/** `sources`: how many Ticket sources carry a `triage` block. The Host is probed only when one does. */
const triageAvailability = (sources: number, probe: InvestigationHostProbe) => investigationAvailability(sources > 0, probe);
/** The diagnostic of one block that asks the Host for the Investigation Environment: ok when the Host has it, blocked naming what is missing. */
function prerequisitesDiagnostic(
  block: 'triage' | 'retro',
  availability: Exclude<TriageAvailability, { status: 'off' }>,
  text: { ok: string; blocked: (missing: string) => string; nextStep: string },
): Diagnostic {
  const on = availability.status === 'on';
  return {
    id: `${block}:prerequisites`,
    status: on ? 'ok' : 'blocked',
    message: on ? text.ok : text.blocked(availability.missing.join(', ')),
    nextStep: text.nextStep,
  };
}
/** The installation diagnostic of a configured Triage (none while it is off: nothing was asked of the Host). */
function triageDiagnostics(availability: TriageAvailability): Diagnostic[] {
  if (availability.status === 'off') return [];
  return [
    prerequisitesDiagnostic('triage', availability, {
      ok: 'The Host has what the Investigation Environment needs (Linux, bwrap, unprivileged namespaces, user systemd, git, rg).',
      blocked: missing => `Triage is off in every Ticket source: the Host lacks ${missing}. Works are admitted as without the triage block.`,
      nextStep: 'Administrator provides the named Host prerequisite, or the operator removes the `triage` block; nothing is installed or repaired.',
    }),
  ];
}
/** The Retro's own Host check: blocked, naming what the Host lacks, while the configuration stays valid and nothing is launched. */
function retroPrerequisitesDiagnostic(availability: Exclude<RetroAvailability, { status: 'off' }>): Diagnostic {
  return prerequisitesDiagnostic('retro', availability, {
    ok: "The Host has what the Retro's Investigation Environment needs (Linux, bwrap, unprivileged namespaces, user systemd, git, rg).",
    blocked: missing => `No Retro runs: the Host lacks ${missing}. The configuration stays valid; Works and Triage run as before.`,
    nextStep:
      availability.status === 'on'
        ? 'None.'
        : 'Administrator provides the named Host prerequisite, or the operator removes the `retro` block; nothing is installed or repaired.',
  });
}
/** What one available repository output publishes: the label and Triage request label of a GitHub issue, or the project, type, component and labels of a Jira Card. */
function describeRepositoryOutput(output: RetroRepositoryOutput): string {
  return output.tracker === 'github'
    ? `GitHub issue in ${output.repository}, with the labels ${output.retroLabel} and ${output.triageRequestLabel}`
    : `Jira Card in project ${output.projectId} (${output.siteId}), type ${output.issueTypeId}, component ${output.componentId}, labels ${output.retroLabel} and ${output.triageRequestLabel}`;
}
/** The next step of a repository output unavailable for its reason: what to configure, or the switch that turns it off. */
function repositoryOutputNextStep(state: Extract<RetroRepositoryOutputState, { status: 'unavailable' }>, repository: string, factory: boolean): string {
  const fix =
    state.reason === 'jira-without-issue-type'
      ? `Set retro.issueTypeId in the Jira source to a Card type of project ${state.projectId} (\`factory doctor --authenticated\` lists them), or set retro.repository to false.`
      : `Add a \`triage\` block to a Ticket source of ${repository} (on a Host that can run the Investigation Environment), or set retro.repository to false.`;
  return factory ? fix : `${fix} Or turn retro.factory on if ${repository} should have a Retro.`;
}
/** One served repository's check: the available repository output, or why there is none, or that the repository has no Retro. */
function retroRepositoryDiagnostic(
  effective: { retro?: { repository: boolean; factory: boolean } | undefined; triage: TriageAvailability; ticketSources: readonly TicketSourceConfiguration[] },
  availability: Exclude<RetroAvailability, { status: 'off' }>,
  repository: string,
): Diagnostic {
  const id = `retro:repository:${repository}`;
  const factory = effective.retro?.factory ?? true;
  const state = retroRepositoryOutputState(effective, repository);
  if (state.status === 'disabled' && !factory)
    return { id, status: 'ok', message: 'No Retro: retro.repository and retro.factory are both off.', nextStep: 'None.' };
  // A Host without the Investigation Environment prerequisites launches no Retro: no output runs, whatever the switches say.
  if (availability.status === 'unavailable')
    return {
      id,
      status: 'blocked',
      message: `No Retro: the Host lacks ${availability.missing.join(', ')}; no Retro is launched.`,
      nextStep: 'Administrator provides the named Host prerequisite; nothing is installed or repaired.',
    };
  if (state.status === 'available')
    return { id, status: 'ok', message: `Repository output is available: ${describeRepositoryOutput(state.output)}.`, nextStep: 'None.' };
  if (state.status === 'disabled')
    return { id, status: 'ok', message: 'Repository output is off (retro.repository is false); the factory output is on.', nextStep: 'None.' };
  const reason =
    state.reason === 'jira-without-issue-type'
      ? `the Jira source of ${repository} has no retro.issueTypeId`
      : `no Ticket source of ${repository} with Triage on`;
  const nextStep = repositoryOutputNextStep(state, repository, factory);
  return factory
    ? { id, status: 'unverified', message: `Repository output is unavailable: ${reason}. The factory output is on, so the Retro still runs.`, nextStep }
    : { id, status: 'unverified', message: `No Retro: the repository output is unavailable (${reason}) and retro.factory is off.`, nextStep };
}
/**
 * The Retro checks of a valid configuration: none without the `retro` block; with it, the Host prerequisites in their own check and one
 * repository-output check per served repository. An unavailable output is a warning that never blocks; only a Host prerequisite blocks.
 */
function retroDiagnostics(
  effective: {
    retro?: RetroConfiguration | undefined;
    repositories: readonly { repository: string }[];
    triage: TriageAvailability;
    ticketSources: readonly TicketSourceConfiguration[];
  },
  availability: RetroAvailability,
): Diagnostic[] {
  if (!effective.retro || availability.status === 'off') return [];
  return [
    retroPrerequisitesDiagnostic(availability),
    ...effective.repositories.map(repository => retroRepositoryDiagnostic(effective, availability, repository.repository)),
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

/** Why a served repository has no repository output when `retro.repository` is on: no Ticket source with Triage on, or a Jira source without `issueTypeId`. */
type RetroRepositoryOutputReason = 'no-triage-source' | 'jira-without-issue-type';
/** The repository output of one served repository, as the doctor reports it. */
type RetroRepositoryOutputState =
  | { status: 'available'; output: RetroRepositoryOutput }
  | { status: 'disabled' }
  | { status: 'unavailable'; reason: RetroRepositoryOutputReason; projectId?: string };
/** Whether a Ticket source serves the repository: a GitHub source names it, a Jira source routes a component to it. */
const sourceServes = (source: TicketSourceConfiguration, repository: string): boolean => {
  const lower = repository.toLowerCase();
  return source.tracker === 'github' ? source.repository.toLowerCase() === lower : source.routes.some(route => route.repository.toLowerCase() === lower);
};
/**
 * The Ticket source that decides one served repository's output: the first source with Triage on that serves it and can publish (GitHub, or
 * Jira with `retro.issueTypeId`), or, while none can, the first Jira source with Triage on (the one missing its Card type). The one place
 * the doctor reads that rule, for the reason of an unavailable output and for the Jira source asked for Create issues.
 */
function retroOutputSource(
  effective: { triage: TriageAvailability; ticketSources: readonly TicketSourceConfiguration[] },
  repository: string,
): TicketSourceConfiguration | undefined {
  const on = new Set<unknown>(triageSources(effective));
  const serving = effective.ticketSources.filter(source => sourceServes(source, repository) && on.has(source));
  return serving.find(source => source.tracker === 'github' || source.retro?.issueTypeId) ?? serving.find(source => source.tracker === 'jira');
}
/**
 * The repository output of one served repository: off when `retro.repository` is false, the available output, or why there is none: no
 * Ticket source of the repository with Triage on, or a Jira source with Triage on but without `retro.issueTypeId`.
 */
function retroRepositoryOutputState(
  effective: { retro?: { repository: boolean } | undefined; triage: TriageAvailability; ticketSources: readonly TicketSourceConfiguration[] },
  repository: string,
): RetroRepositoryOutputState {
  if (!effective.retro?.repository) return { status: 'disabled' };
  const output = retroRepositoryOutputs(effective).find(item => item.repository.toLowerCase() === repository.toLowerCase());
  if (output) return { status: 'available', output };
  const picked = retroOutputSource(effective, repository);
  const jira = picked?.tracker === 'jira' ? picked : undefined;
  return jira ? { status: 'unavailable', reason: 'jira-without-issue-type', projectId: jira.projectId } : { status: 'unavailable', reason: 'no-triage-source' };
}

/**
 * The Jira sources the Retro may publish through: with `retro.repository` on, the Jira source with Triage on that the repository output
 * rule picks for some repository its routes serve (the one that wins it, or, while no source has an output yet, the first Jira source
 * with Triage on, which is the one `retro.issueTypeId` is missing from). Only these need the Create issues permission and list Card types.
 */
export function retroJiraOutputSources(effective: {
  retro?: { repository: boolean } | undefined;
  triage: TriageAvailability;
  ticketSources: readonly TicketSourceConfiguration[];
}): Set<TicketSourceConfiguration> {
  const chosen = new Set<TicketSourceConfiguration>();
  if (!effective.retro?.repository) return chosen;
  const served = new Set(
    effective.ticketSources.flatMap(source => (source.tracker === 'jira' ? source.routes.map(route => route.repository.toLowerCase()) : [])),
  );
  for (const repository of served) {
    const picked = retroOutputSource(effective, repository);
    if (picked?.tracker === 'jira') chosen.add(picked);
  }
  return chosen;
}

/**
 * What Control needs to register a Retro of a valid configuration: absent without the block; with it, the block, the served repositories, the
 * available repository outputs, the memory sources and whether the Host can run the Investigation Environment. A Host without the
 * prerequisites launches no Retro.
 */
export function retroControlOptions(effective: {
  retro?: RetroConfiguration | undefined;
  repositories: readonly { repository: string }[];
  triage: TriageAvailability;
  retroHost: RetroAvailability;
  ticketSources: readonly TicketSourceConfiguration[];
}): RetroOptions | undefined {
  if (!effective.retro) return undefined;
  return {
    settings: effective.retro,
    repositories: effective.repositories.map(item => item.repository),
    repositoryOutputs: retroRepositoryOutputs(effective),
    issueSources: retroIssueSources(effective),
    hostAvailable: effective.retroHost.status === 'on',
  };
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
  // The Host's Investigation Environment prerequisites, probed once and asked for each definition read here (Triage and the Retro).
  const probe = triageHost ?? createInvestigationHostProbe();
  let probed: Promise<InvestigationPrerequisite[]> | undefined;
  const probeHost: InvestigationHostProbe = () => (probed ??= probe());
  const {
    definition,
    report,
    composition,
    triage: decided,
  } = await factoryDefinitionOf(root, input, parsed, installation, {
    readTip: factoryDefinitionTip,
    readOnly,
    compose: composeFactoryDefinition,
    probe: probeHost,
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
  const triage = decided ?? (await triageOfDefinition(effective, probeHost));
  // The Retro asks the same Host prerequisites as Triage, in a check of its own: missing one keeps the configuration valid and launches
  // no Retro, and the check names what is missing.
  const retroHost = await investigationAvailability(effective.retro !== undefined, probeHost);
  return {
    checks: [...checks, ...triageDiagnostics(triage), ...retroDiagnostics({ ...effective, triage }, retroHost)],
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
        retroHost,
      },
    },
  };
}
