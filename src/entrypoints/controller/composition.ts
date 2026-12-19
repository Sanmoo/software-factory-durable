import { createHash } from 'node:crypto';
import type {
  AccessDependencies,
  AdapterExecutionPorts,
  ConfiguredRepository,
  DetailPorts,
  SandboxAdapterPort,
  RuntimeInventory,
  TicketSource,
  TriageDetailPorts,
  TriagePorts,
} from '../../control/index.js';
import {
  createIssueTracker,
  createJiraHttpTransport,
  createJiraTracker,
  type JiraHostSite,
  type JiraHttpExchange,
  type JiraHttpResult,
  type JiraTransport,
} from '../../issue-tracker/index.js';
import {
  retroJiraOutputSources,
  triageSources,
  type McpProfileConfiguration,
  type McpServerConfiguration,
  type TicketSourceConfiguration,
  type RetroConfiguration,
  type TriageAvailability,
  type TriagerConfiguration,
} from '../configuration.js';
import { readJiraToken } from './jira-credential.js';
import { createCodeRepository } from '../../code-repository/index.js';
import type { RetroPorts } from '../../control/index.js';
import {
  createInvestigationClones,
  createInvestigationEnvironment,
  createSandbox,
  investigationEnvironmentRoot,
  inventoryRuntime,
  reconcileInterruptedCaches,
  reconcileRuntime,
  removeFromEveryAdapter,
  retiredAdapterActivity,
  retroOccupantKind,
  sandboxAdapters,
  selectSandboxAdapter,
  triageOccupantKind,
  type InvestigationAgent,
  type GuestTransport,
  type BootClock,
  type LambdaImageWait,
  type DaytonaImageWait,
  type LizardImageWait,
  type DaytonaServiceFactory,
  type LizardServiceFactory,
  type GuestAgentSource,
  type LambdaServiceFactory,
  type ObservationTimer,
  type BootWorkerLauncher,
  type RuntimeProbe,
} from '../../sandbox/index.js';
import { realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  forgetWorkRecords,
  inspectWorkRecords,
  listDetails,
  createRecords,
  preserveEvidence,
  preserveSessionWithUsage,
  removeRecordsDetail,
} from '../../records/index.js';
import { bootSessions, invocationSession, readSessionFile, readSessionToPreserve } from '../../platform/host/index.js';
import {
  activeMcpSources,
  createRetrospector,
  createRetrospectorDetails,
  createRetroSessions,
  readLostSession,
  builderSessionCopyName,
  reviewerSessionCopyName,
  createTriager,
  createTriagerDetails,
  createWorkers,
  endSurvivingClaudeCode,
  productionSkillPack,
} from '../../workers/index.js';
import { createBuilderCredentials, createRepositoryFetchCredentials, type GitHubAccess } from '../../platform/github/index.js';
import { chooseHarness, opencodeGoModel, runtimeProfileOf, type ConfiguredModel, type GitHubScope, type WorkerThinkingLevel } from '../../contracts/index.js';
import { piModelsAccepted, productionBuilderPrompt, productionProfile } from '../release.js';

/** Ticket 29: the read-only Records facets inspection uses, over the installation's protected Records root (no secret is registered: read only). */
export function inspectionRecords(root: string): NonNullable<AdapterExecutionPorts['records']> {
  let opened: ReturnType<typeof createRecords> | undefined;
  const records = async () => {
    opened ??= createRecords({ root });
    try {
      return await opened;
    } catch (error) {
      opened = undefined;
      throw error;
    }
  };
  return {
    async find(selection) {
      return (await records()).find(selection);
    },
    async read(input) {
      return (await records()).read(input);
    },
  };
}

type Role = 'builder' | 'standards' | 'spec';
/** One entry of the validated `sandboxes` list; the profile stays opaque here, interpreted by the Sandbox only. */
type ConfiguredSandbox = { adapter: string; concurrency: number; configuration: unknown };
export type ProductionInput = {
  root: string;
  /** Validated effective configuration (subset used here); sandbox stays opaque, interpreted by the Sandbox only. */
  effective: {
    models: Record<Role, ConfiguredModel>;
    repositories: readonly GitHubScope[];
    /** ADR 0011: the installation's Sandbox adapters in order of preference, each with its Slots and its effective profile. */
    sandboxes: readonly ConfiguredSandbox[];
    /** Ticket 30: configuration `retentionDays` (default 30). */
    retentionDays?: number;
  };
  github: GitHubAccess;
  /**
   * v2 ticket 06: what stands UNDER the Lambda adapter (the AWS account, the transport to the guest, the clocks of its waits and the worker
   * process launch). Production passes none: the `aws` CLI, the host's `ssh`/`websocat`, the wall clock and the fixed worker executable.
   * The composed journey test passes the in-memory account and guest; nothing else of the composition changes.
   */
  lambda?: AdapterUnder<LambdaServiceFactory, LambdaImageWait>;
  /** What stands under the Daytona adapter (the organization, the transport to the guest, the clocks, the worker launch); production passes none. */
  daytona?: AdapterUnder<DaytonaServiceFactory, DaytonaImageWait>;
  /** What stands under the Lizard adapter (its account, the transport to the guest, the clocks of its snapshot and boots, the worker launch); production passes none. */
  lizard?: AdapterUnder<LizardServiceFactory, LizardImageWait>;
};

/**
 * What stands UNDER one adapter of the boot life, whatever the adapter: its service (the account), the transport to the guest, the clock
 * of its waits, how Prepare waits on its image, the launch of the worker processes and the watch of a boot's environment. Each option
 * reaches the Sandbox under the adapter's own prefix (`createSandbox`), which `adapterOptions` builds.
 */
type AdapterUnder<Service, ImageWait> = {
  service?: Service;
  transport?: GuestTransport;
  clock?: BootClock;
  imageWait?: ImageWait;
  workerLauncher?: BootWorkerLauncher;
  /** The Factory agent new images are built with (the release's by default). */ agent?: GuestAgentSource;
  /** How the watch of a boot's environment waits between observations (tests move it by hand). */ observationTimer?: ObservationTimer;
};

/**
 * The runtime inventory the controller owner takes after the exclusive lock and BEFORE the storage opens: the host's own runtime resources, attributed and never ignored, with the repair-free reconciliation of host Git caches a dead owner
 * left in preparation. ADR 0011: each configured adapter is inventoried by its own means and each environment names its adapter. The
 * Lambda adapter's MicroVMs come from its account, the Daytona adapter's Sandboxes from its organization, and the Lizard adapter's from its
 * project (read one by one, because Lizard's list carries no metadata), by the installation tag, label or metadata (`reconcileRuntime`): what a
 * boot record still holds is listed, so Control stops the survivors of Executions that are not alive; what it could not end or attribute is an
 * unknown resource. An account that could not be listed makes THAT adapter's inventory
 * unknown (`unavailable`: its Slots stay closed); only when every adapter is unknown is the whole inventory (dispatch stays closed). An
 * adapter the configuration no longer lists refuses the start while a boot of it may run (`refused`); its stopped environments are orphans,
 * left to the Limpeza of their Work. One function for the controller owner and the crash scenario test.
 */
export async function composeRuntimeInventory(input: {
  root: string;
  effective: { sandboxes: readonly ConfiguredSandbox[] };
  lambda?: Pick<NonNullable<ProductionInput['lambda']>, 'service' | 'clock'>;
  daytona?: Pick<NonNullable<ProductionInput['daytona']>, 'service' | 'clock'>;
  lizard?: Pick<NonNullable<ProductionInput['lizard']>, 'service' | 'clock'>;
}): Promise<{
  runtimeInventory: RuntimeInventory | 'unknown';
  unavailable?: { adapter: string; code: string; detail: string }[];
  refused?: { code: 'SANDBOX_ADAPTER_RETIRED_ACTIVE'; adapter: string; environments: string[] };
}> {
  const configured = input.effective.sandboxes.map(item => item.adapter);
  const refused = await retiredActivity(input.root, configured);
  if (refused) return { runtimeInventory: 'unknown', refused };
  const caches = await reconcileInterruptedCaches(input.root);
  const listed = await inventoryRuntime(input.root);
  const claudeCode = await endSurvivingClaudeCode(input.root);
  const account = await adapterInventory(input);
  if (account.unavailable.length === configured.length) return { runtimeInventory: 'unknown', unavailable: account.unavailable };
  return {
    runtimeInventory: {
      kind: 'listed',
      observedAt: new Date().toISOString(),
      environments: account.environments,
      cache: listed.cache.map(item => ({ ...item, nextStep: caches.find(entry => entry.repositoryId === item.repositoryId)?.nextStep ?? null })),
      unknown: [...listed.unknown, ...account.unknown, ...claudeCode.map(pid => `claude-code/${pid}`)],
      ...(account.unavailable.length ? { unavailable: account.unavailable.map(item => item.adapter) } : {}),
    },
    ...(account.unavailable.length ? { unavailable: account.unavailable } : {}),
  };
}

/** The first adapter the configuration no longer lists with a boot that may still run, refusing the start. */
async function retiredActivity(root: string, configured: readonly string[]) {
  for (const adapter of sandboxAdapters.filter(item => !configured.includes(item))) {
    const environments = await retiredAdapterActivity(root, adapter);
    if (environments.length) return { code: 'SANDBOX_ADAPTER_RETIRED_ACTIVE' as const, adapter, environments };
  }
  return undefined;
}

/** What stands under each adapter, as `reconcileRuntime` takes it: the same options of the inventory. */
const inventoryOptions = (input: Pick<ProductionInput, 'lambda' | 'daytona' | 'lizard'>) => ({
  ...adapterOptions('lambda', input.lambda ?? {}),
  ...adapterOptions('daytona', input.daytona ?? {}),
  ...adapterOptions('lizard', input.lizard ?? {}),
});

/**
 * The adapter's reconciliation port in probe mode, for the periodic probe of an Unconfirmed start: the same `reconcileRuntime` of the
 * controller start, with the adapter's configured profile and the services composed under it. Its probe mode closes unanswered starts
 * only when the inventory proves the absence, and never terminates or removes a Sandbox.
 */
async function reconcileRuntimeProbe(
  input: ProductionInput,
  adapter: (typeof sandboxAdapters)[number],
  configuration: unknown,
  workIds: readonly string[],
): Promise<RuntimeProbe> {
  const reconciled = await reconcileRuntime({
    adapter,
    root: input.root,
    configuration,
    probe: { workIds },
    ...inventoryOptions(input),
  });
  return reconciled.status === 'probed' || reconciled.status === 'unavailable' ? reconciled : { status: 'not-applicable' };
}

/** What stands under each adapter's inventory, under the prefix the Sandbox takes (`lambdaService`, `lizardBootClock`): one table names the
 * options, so a field added to `AdapterUnder` reaches the inventory without a second map. */
const inventoryServices = ({ lambda, daytona, lizard }: Parameters<typeof composeRuntimeInventory>[0]) => ({
  ...adapterOptions('lambda', lambda ?? {}),
  ...adapterOptions('daytona', daytona ?? {}),
  ...adapterOptions('lizard', lizard ?? {}),
});

/**
 * Each configured adapter's part of the inventory, by its own means (for Lambda, its account; for Daytona, its organization; for Lizard, its
 * project, whose Sandboxes its list gives without metadata).
 */
async function adapterInventory(input: Parameters<typeof composeRuntimeInventory>[0]) {
  const inventory = {
    environments: [] as RuntimeInventory['environments'],
    unknown: [] as string[],
    unavailable: [] as { adapter: string; code: string; detail: string }[],
  };
  for (const entry of input.effective.sandboxes) {
    const adapter = sandboxAdapters.find(item => item === entry.adapter);
    if (!adapter) continue;
    const reconciled = await reconcileRuntime({
      adapter,
      root: input.root,
      configuration: entry.configuration,
      ...inventoryServices(input),
    });
    if (reconciled.status === 'unavailable') inventory.unavailable.push({ adapter, code: reconciled.code, detail: reconciled.detail });
    if (reconciled.status !== 'reconciled') continue;
    inventory.environments.push(...reconciled.environments.map(item => ({ ...item, adapter })));
    inventory.unknown.push(...reconciled.unknown);
  }
  return inventory;
}

/**
 * Production composition of Control's GitHub access (the owner's tracking/admission, questions, publication discovery, checks, readiness,
 * delivery and branch cleanup): executable repositories are Ticket origins; dependency-only repositories are read solely for native
 * blocked_by, with their own installation; the Factory App bot identity is resolved lazily, never
 * configured. One function for the controller owner, the composed journey test and the qualification recipes (no per-ticket wiring).
 */
/** Host access of one configured Jira site, given to its transport only: the credential is read lazily from the installation root. */
export type JiraSiteAccess = JiraHostSite;
/**
 * Owner access: GitHub and, only when the configuration names Jira sources, the Jira adapter beside it (selected by the
 * Ticket's persisted origin, never by its destination). `repositories` stay the executable destinations; `sources` the Ticket sources.
 * Without Jira sources no Jira client is created and no Jira credential is opened. A Jira source's `discover` is composed as configured;
 * `discover: false` stops only NEW admissions of that source (the adapter stays composed, so existing Works keep their origin).
 */
export function composeProductionAccess(input: {
  github: GitHubAccess;
  root?: string;
  effective: {
    /** `mcpProfiles`: the ids of the MCP Profiles active for the repository's Builder, resolved here against the registered ones. */
    repositories: (ConfiguredRepository & { mcpProfiles?: readonly string[] })[];
    mcpServers?: readonly McpServerConfiguration[];
    mcpProfiles?: readonly McpProfileConfiguration[];
    dependencyRepositories: readonly { repository: string; installationId: number }[];
    ticketSources: readonly TicketSourceConfiguration[];
    /** Whether Triage is on in this installation. */
    triage: TriageAvailability;
    /** The Factory definition's `retro` block, present when the Retro is on: the authenticated doctor adds its Jira diagnosis. */
    retro?: RetroConfiguration | undefined;
  };
  /**
   * Production: the host HTTPS REST v3 transport of each Jira site (ticket 03). Tests substitute the whole transport, or only its raw
   * HTTPS exchange (`send`) to keep the production origin/auth/failure handling under test.
   */
  jira?: { transport?: (site: JiraSiteAccess) => JiraTransport; send?: (exchange: JiraHttpExchange) => Promise<JiraHttpResult> };
}): AccessDependencies {
  const { github, effective } = input;
  // The Builder of a repository gets the sources of its active MCP Profiles as a policy of each Execution; a server's token stays in its file.
  const repositories: ConfiguredRepository[] = effective.repositories.map(({ mcpProfiles, ...repository }) => {
    if (!mcpProfiles?.length) return repository;
    if (input.root === undefined) throw new Error('MCP_ROOT_UNKNOWN');
    const registration = { servers: effective.mcpServers ?? [], profiles: effective.mcpProfiles ?? [], active: mcpProfiles };
    return { ...repository, mcp: activeMcpSources(input.root, registration), mcpProfiles };
  });
  const dependencyScopes = effective.dependencyRepositories.map(entry => ({
    repository: entry.repository,
    installationId: entry.installationId,
    workflows: false,
  }));
  const configured = effective.ticketSources;
  // The `triage` block of a source, on only where `triageSources` says so. A block the Host cannot serve stays on the
  // source as not available: its requests are kept and `needs-triage` still suspends admission, but nothing is created or investigated.
  const triageOn = new Set<unknown>(triageSources({ triage: effective.triage, ticketSources: configured }));
  // Only the Jira source the Retro may publish through is asked for Create issues and lists Card types; no other source ever creates a Card.
  const retroOutput = retroJiraOutputSources({ retro: effective.retro, triage: effective.triage, ticketSources: configured });
  const triageOf = (source: (typeof configured)[number]) => (source.triage ? { triage: { ...source.triage, available: triageOn.has(source) } } : {});
  const sources: TicketSource[] = configured.map(source =>
    source.tracker === 'github'
      ? { tracker: 'github', repository: source.repository, discover: source.discover, ...triageOf(source) }
      : {
          ...triageOf(source),
          tracker: 'jira',
          siteId: source.siteId,
          url: source.url,
          projectId: source.projectId,
          label: source.label,
          discover: source.discover,
          routes: source.routes.map(route => ({ componentId: route.componentId, repository: route.repository })),
          linkTypes: source.linkTypes.map(item => ({ id: item.id, blocks: item.blocks })),
          ...(retroOutput.has(source) ? { retro: { issueTypeId: source.retro?.issueTypeId ?? null } } : {}),
        },
  );
  const jiraSources = configured.filter(source => source.tracker === 'jira');
  const root = input.root;
  const send = input.jira?.send;
  const transport = input.jira?.transport ?? ((site: JiraSiteAccess) => createJiraHttpTransport(site, send ? { send } : {}));
  const jira = jiraSources.length
    ? createJiraTracker({
        // Each source lists by its entry label, by its needs-triage label with a `triage` block, and by its Retro label for the memory
        // and the publication of Retro Candidates.
        scopes: jiraSources.flatMap(source =>
          [...new Set([source.label, ...(source.triage ? [source.triage.needsTriage] : []), source.retro?.label ?? 'factory:retro'])].map(label => ({
            tracker: 'jira' as const,
            siteId: source.siteId,
            url: source.url,
            projectId: source.projectId,
            label,
            linkTypes: source.linkTypes.map(item => ({ id: item.id, blocks: item.blocks })),
          })),
        ),
        transport: scope => {
          // One account per site (validated by the configuration): its first source names the e-mail and token file.
          const account = jiraSources.find(source => source.siteId === scope.siteId)!;
          return transport({
            siteId: scope.siteId,
            url: scope.url,
            email: account.email,
            credential: () => {
              if (root === undefined) return Promise.reject(new Error('JIRA_CREDENTIAL_ROOT_UNKNOWN'));
              return readJiraToken(root, account.tokenFile);
            },
          });
        },
      })
    : undefined;
  return {
    tracker: createIssueTracker({ github, scopes: repositories, dependencyScopes }),
    repository: createCodeRepository({ github }),
    repositories,
    dependencyRepositories: dependencyScopes,
    sources,
    ...(jira ? { trackers: { jira } } : {}),
    factoryApp: async () => (repositories[0] ? github.appIdentity(repositories[0]) : null),
    github,
  };
}

/**
 * Ticket 30: the Work details over the installation's Records area (host-only, never mounted): inventory, preservation of a recorded Builder
 * session out of its runtime tree (confined no-follow read, verified against the recorded hash) and confined removal of one detail.
 */
export function detailPorts(root: string): DetailPorts {
  return {
    list: ({ workId }) => listDetails(root, workId),
    reviewerSessionName: ({ executionId, ref }) => reviewerSessionCopyName(executionId, ref),
    builderSessionName: ({ executionId, invocationId }) => builderSessionCopyName(executionId, invocationId),
    runtimeSessions: async ({ boot }) => bootSessions(await realpath(root), boot),
    // The session of an invocation whose boot was lost, found by the launch record of its agent directory (never guessed).
    async lostSession({ workId, boot, executionId, invocationId }) {
      const canonical = await realpath(root);
      const found = await invocationSession(canonical, boot, { workId, executionId, invocationId });
      if (found.state !== 'found') return null;
      const read = await readSessionFile(canonical, found.ref);
      return read.state === 'read' ? { ref: found.ref, sha256: read.sha256, bytes: read.data.length } : null;
    },
    // The lost commits of a substitute come from these sessions: the same confined reads as the preservation and the Retro's.
    lostSessionContent: async request => readLostSession(await realpath(root), request),
    async preserveSession({ workId, executionId, name, session }) {
      // A session found in the boot (a Reviewer's, named copy without a format) is opaque bytes; a recorded Builder session (the working
      // one, or another its Execution recorded, named by its invocation) is read in its format.
      const read = await readSessionToPreserve(await realpath(root), { ...session, opaque: Boolean(name) && !session.format });
      if (read.state !== 'read') return { status: read.state, code: read.code };
      return preserveSessionWithUsage(root, workId, name ?? executionId, read.session, read.usage);
    },
    remove: ({ workId, item, expectedSha256 }) => removeRecordsDetail(root, workId, item, expectedSha256),
    // Ticket 31: the Work's whole Records area for `forget` (inspection, then fail-closed deletion).
    inspectTree: ({ workId }) => inspectWorkRecords(root, workId),
    forget: ({ workId }) => forgetWorkRecords(root, workId),
  };
}

/** The profile a role launches with: the Harness the rule chooses for its entry, with the Factory's prompt; or the rule's refusal. */
function chosenProfile(root: string, role: Role | 'triager' | 'retro', model: ConfiguredModel) {
  const choice = chooseHarness(model, productionProfile, role);
  if (choice.status === 'refused') return choice;
  const { profile } = choice;
  const systemPrompt = productionProfile.prompts[role];
  return {
    status: choice.status,
    profile: 'credentialFile' in profile ? { ...profile, systemPrompt, credentialFile: join(root, profile.credentialFile) } : { ...profile, systemPrompt },
  };
}
type ChosenProfile = ReturnType<typeof chosenProfile>;
/** A role refused for its model, as the composition reports it; a role on Claude Code without its credential file is refused apart. */
const unsupported = (chosen: ChosenProfile) => chosen.status === 'refused' && chosen.code !== 'HARNESS_CREDENTIAL_FILE';
/**
 * The profile of a role the composition did not refuse for its model. The configuration requires the credential file of a role on Claude
 * Code; without it the role is refused, never put back on the Pi.
 */
function launched(chosen: ChosenProfile) {
  if (chosen.status === 'refused') throw new Error(chosen.code);
  return chosen.profile;
}
/**
 * A quota wait holds every role of this credential (its entry's `credentialFile`): a Claude Code one, or the API key of opencode-go on the
 * Pi. The Pi's OAuth login names none.
 */
const quotaCredentialOf = (input: ProductionInput, role: Role) => {
  const model = input.effective.models[role];
  return model.harness === 'claude-code' || model.provider === opencodeGoModel.providerId ? model.credentialFile : undefined;
};
function quotaCredentials(input: ProductionInput) {
  const builder = quotaCredentialOf(input, 'builder');
  const reviewers = Object.fromEntries(
    (['standards', 'spec'] as const).flatMap(role => {
      const credential = quotaCredentialOf(input, role);
      return credential ? [[role, credential]] : [];
    }),
  );
  return { ...(builder ? { builderCredential: builder } : {}), ...(Object.keys(reviewers).length ? { reviewerCredentials: reviewers } : {}) };
}

/** What the composition says of a role's profile: the Pi's SDK profile, or the Claude Code binary with the installation credential file. */
type ProfileSummary =
  | {
      harness: 'pi';
      id: string;
      auth: string;
      providerId: string;
      modelId: string;
      api: string;
      thinkingLevel: WorkerThinkingLevel;
      /** The API key's file of a role on opencode-go; the OAuth login names none. */
      credentialFile?: string;
      systemPromptSha256: string;
    }
  | {
      harness: 'claude-code';
      id: string;
      providerId: 'anthropic';
      modelId: string;
      thinkingLevel: WorkerThinkingLevel;
      credentialFile: string;
      systemPromptSha256: string;
    };

type CompositionRefusal =
  | { status: 'refused'; code: 'WORKER_PROFILE_UNSUPPORTED'; roles: (Role | 'triager' | 'retro')[] }
  /** v2 ticket 01 (V2-01/V2-04): the sandbox section selects no adapter this release can compose (never replaced by another one). */
  | { status: 'refused'; code: 'SANDBOX_CONFIGURATION_INVALID'; roles: [] };
/** Why each refusal of the composition refuses, in the Operator's terms: the reason a refused tip reports beside its commit. */
const compositionRefusalReason: Record<CompositionRefusal['code'], string> = {
  WORKER_PROFILE_UNSUPPORTED: `Every role must name a worker profile of the release explicitly: on the Pi, ${piModelsAccepted}.`,
  SANDBOX_CONFIGURATION_INVALID: 'The configured sandbox adapter cannot be composed by this release; there is no fallback to another sandbox.',
};
/** The refusal of the composition of a Factory definition: its code, its reason and one error per block to fix. */
export type FactoryDefinitionRefusal = {
  status: 'refused';
  code: CompositionRefusal['code'];
  roles: (Role | 'triager' | 'retro')[];
  /** Why the composition refuses, in the Operator's terms. */
  reason: string;
  /**
   * One error per block to fix, each with the code of the refusal and the dotted path of the block; the block names its file when it belongs
   * to another one than the definition (the installation's Sandbox adapters live in `config.yaml`), and the reading of a definition stamps
   * its own file on the others.
   */
  errors: { code: CompositionRefusal['code']; path: string; file?: string; message: string }[];
};
/** Everything Control uses that the Factory definition decides: its Execution ports, its Triage ports where Triage is on, its Retro ports, and its access. */
export type ComposedFactoryDefinition = {
  /** The ports of the release's Execution; absent in a development checkout, which runs nothing (dispatch stays closed). */
  execution?: AdapterExecutionPorts;
  /** The Triage of the installation; absent where Triage is off or the Host cannot serve it. */
  triage?: TriagePorts;
  /** The Retro of the installation; absent where the definition has no `retro` block. */
  retroInvestigation?: RetroPorts;
  access: AccessDependencies;
};
/** What the composition reads of a validated Factory definition: the definition's blocks, over the installation's configuration they run on. */
export type FactoryDefinitionCompositionEffective = Parameters<typeof composeProductionExecution>[0]['effective'] &
  Omit<Parameters<typeof composeProductionTriage>[0]['effective'], 'triage'> &
  Omit<Parameters<typeof composeProductionAccess>[0]['effective'], 'triage'> &
  Parameters<typeof composeProductionRetro>[0]['effective'];
/** What composes a validated Factory definition: the definition over the installation's configuration, and what stands under its adapters. */
export type FactoryDefinitionCompositionInput = {
  root: string;
  effective: FactoryDefinitionCompositionEffective;
  /** Whether Triage is on for this definition: a Ticket source of it asks for it and this Host can serve it. */
  triage: TriageAvailability;
  github: GitHubAccess;
  /** The running release; absent in a development checkout, which composes no Execution and no Triage. */
  release?: string | undefined;
  lambda?: AdapterUnder<LambdaServiceFactory, LambdaImageWait>;
  daytona?: AdapterUnder<DaytonaServiceFactory, DaytonaImageWait>;
  lizard?: AdapterUnder<LizardServiceFactory, LizardImageWait>;
};
/** What stands under each adapter, as `createSandbox` takes it; production passes none. */
const adaptersUnder = ({ lambda, daytona, lizard }: FactoryDefinitionCompositionInput) => ({
  ...(lambda ? { lambda } : {}),
  ...(daytona ? { daytona } : {}),
  ...(lizard ? { lizard } : {}),
});
/** The refusal of the composition, with one error per block to fix: a role's model in the definition, or the adapters of `config.yaml`. */
function refuseComposition(refusal: CompositionRefusal): FactoryDefinitionRefusal {
  const reason = compositionRefusalReason[refusal.code];
  const blocks = refusal.roles.length ? refusal.roles.map(role => ({ path: `models.${role}` })) : [{ path: 'sandboxes', file: 'config.yaml' }];
  return {
    status: 'refused',
    code: refusal.code,
    roles: refusal.roles,
    reason,
    errors: blocks.map(block => ({ code: refusal.code, ...block, message: reason })),
  };
}

/**
 * The Sandbox option each key of `AdapterUnder` reaches, after the adapter's prefix (`clock` is the adapter's boot clock). `satisfies`
 * makes a field added to `AdapterUnder` without its entry here a compile error, instead of an option silently named `<adapter>undefined`.
 */
const optionSuffixes = {
  agent: 'Agent',
  service: 'Service',
  transport: 'Transport',
  clock: 'BootClock',
  imageWait: 'ImageWait',
  workerLauncher: 'WorkerLauncher',
  observationTimer: 'ObservationTimer',
} as const satisfies Record<keyof AdapterUnder<unknown, unknown>, string>;
type OptionSuffix<Key extends string> = Key extends keyof typeof optionSuffixes ? (typeof optionSuffixes)[Key] : never;
/** What `adapterOptions` builds: the options of a Sandbox under the adapter's prefix, exactly as `createSandbox` takes them. */
type PrefixedOptions<Prefix extends string, Under> = { [Key in keyof Under & string as `${Prefix}${OptionSuffix<Key>}`]?: Under[Key] };

/** What stands under one adapter, as the Sandbox takes it under the adapter's prefix (`lizardBootClock`, `daytonaService`, ...); production passes none. */
function adapterOptions<Prefix extends string, Under extends object>(prefix: Prefix, under: Under): PrefixedOptions<Prefix, Under> {
  const named = Object.entries(under)
    .filter(([, value]) => value !== undefined)
    .map(([key, value]) => [`${prefix}${optionSuffixes[key as keyof typeof optionSuffixes]}`, value]);
  return Object.fromEntries(named) as PrefixedOptions<Prefix, Under>;
}

type SelectedAdapter = Extract<ReturnType<typeof selectSandboxAdapter>, { status: 'selected' }>;
/** What refuses the whole composition before anything is composed, or the profile of each role and the installation's selected adapters in their order. */
function compositionRefusal(
  input: ProductionInput,
):
  | CompositionRefusal
  | { status: 'selected'; profiles: Record<Role, ReturnType<typeof launched>>; adapters: { entry: ConfiguredSandbox; selected: SelectedAdapter }[] } {
  const choose = (role: Role) => chosenProfile(input.root, role, input.effective.models[role]);
  const chosen = { builder: choose('builder'), standards: choose('standards'), spec: choose('spec') };
  const refused = (['builder', 'standards', 'spec'] as const).filter(role => unsupported(chosen[role]));
  if (refused.length > 0) return { status: 'refused', code: 'WORKER_PROFILE_UNSUPPORTED', roles: refused };
  // ADR 0011: every adapter of the list, each selected from its own effective profile. Control receives its boot duration only; each
  // lifecycle below is its adapter's. An entry that is not the adapter it names refuses the whole.
  const adapters = input.effective.sandboxes.map(entry => ({ entry, selection: selectSandboxAdapter(entry.configuration) }));
  const invalid = adapters.find(({ entry, selection }) => selection.status !== 'selected' || selection.adapter !== entry.adapter);
  if (adapters.length === 0 || invalid) return { status: 'refused', code: 'SANDBOX_CONFIGURATION_INVALID', roles: [] };
  return {
    status: 'selected',
    profiles: { builder: launched(chosen.builder), standards: launched(chosen.standards), spec: launched(chosen.spec) },
    adapters: adapters.map(({ entry, selection }) => ({ entry, selected: selection as SelectedAdapter })),
  };
}

/**
 * Production composition of the execution ports: the same public Sandbox, Workers and Builder credential implementations the
 * qualification recipes composed, with the release's single worker profile, the one Factory skill pack of the release (the production
 * pack of every role, docs/adr/0030-skill-pack-id-from-content.md), session observation, parallel multi-round reviews, and configured
 * capacity/sandbox. No broker, scheduler or registry: plain objects handed to `openControl`. A role whose configured provider/model is
 * not exactly the release profile refuses the whole composition: explicit per role, no default or fallback, no partial application.
 */
export async function composeProductionExecution(input: ProductionInput): Promise<
  | {
      status: 'composed';
      ports: AdapterExecutionPorts;
      summary: {
        artifactSeeds: string[];
        profiles: Record<Role, ProfileSummary>;
      };
    }
  | CompositionRefusal
> {
  const roles = ['builder', 'standards', 'spec'] as const;
  const selection = compositionRefusal(input);
  if (selection.status === 'refused') return selection;
  const { adapters, profiles } = selection;
  // The production pack of every role is the one pack of the release (docs/adr/0030-skill-pack-id-from-content.md).
  const pack = productionSkillPack();
  const skillPack = pack.id;
  const repositoryFetch = createRepositoryFetchCredentials({ github: input.github, repositories: input.effective.repositories });
  // ADR 0011: one Sandbox port per adapter of the list; each serves only its own adapter's environments.
  const sandboxes = adapters.map(({ entry, selected }) => {
    // The Lambda adapter is composed with its own lifecycle. Its profile stays inside the composition: Control receives the
    // boot duration and an opaque `configuration` that is null for it (the profile is given to the Sandbox here, never through Control).
    const service = createSandbox({
      root: input.root,
      adapter: selected.adapter,
      repositoryFetch,
      artifactSeeds: [{ name: pack.seedName, directory: pack.directory }],
      // This process launches the workers, so it hosts the owner of every boot it starts.
      lambdaBootOwner: true,
      daytonaBootOwner: true,
      lizardBootOwner: true,
      ...adapterOptions('lambda', input.lambda ?? {}),
      ...adapterOptions('daytona', input.daytona ?? {}),
      ...adapterOptions('lizard', input.lizard ?? {}),
    });
    // The adapter's configuration as the Sandbox reads it: the composition's own, never Control's.
    const configured = <T extends { configuration: unknown }>(request: T): T => ({ ...request, configuration: entry.configuration });
    const port: SandboxAdapterPort = {
      adapter: selected.adapter,
      capacity: entry.concurrency,
      configuration: null,
      sandbox: {
        bootDuration: selected.bootDuration,
        prepare: request => service.prepare(configured(request)),
        start: request => service.start(configured(request)),
        stop: input => service.stop(input),
        observeProposal: input => service.observeProposal(input),
        // Confined Host confirmation of preserved-source authorizations (absent = none would ever correlate).
        verifyPreservedSource: input => service.verifyPreservedSource(input),
        // Host observation for boot reconciliation of survivors.
        observe: input => service.observe(input),
        // The preservation gate's observation in the guest.
        preservationGate: input => service.preservationGate(input),
        // The Factory's own checkpoint of the work a Builder left uncommitted when no session is left to commit it; the adapter runs the fixed program.
        checkpoint: input => service.checkpoint(input),
        // The boot's own host record answers.
        channelReport: input => service.channelReport(input),
        // The boot owner of this process watches the environment; Control only waits for its confirmed end.
        awaitEnvironmentEnd: input => service.awaitEnvironmentEnd(input),
        // Asked with half the rotation margin left.
        interruptCalls: input => service.interruptCalls(input),
        // Boot seconds and environment builds, reported by the sandbox whose boots are measured by its service.
        usage: input => service.usage(input),
        environmentBuilds: () => service.environmentBuilds(),
      },
    };
    return { port, service };
  });
  const services = sandboxes.map(item => item.service);
  // ADR 0011: the Limpeza removes the Work's environments from every adapter, the configured ones and, beyond them, the retired ones: no
  // inventory reconciles a retired adapter any more, so the Limpeza of their Work is the only thing that removes its stopped orphans.
  // What a Work left in an adapter it migrated from stays as cache until then.
  const configuredAdapters = adapters.map(item => item.selected.adapter);
  const retired = sandboxAdapters.filter(adapter => !configuredAdapters.includes(adapter)).map(adapter => createSandbox({ root: input.root, adapter }));
  const everyAdapter = [...services, ...retired];
  // A Lambda boot's owner is served by this process, found by the Sandbox port that started it. The workers' launch context
  // names no adapter, so each port is asked in the list's order: only the one holding the boot as its current one answers.
  const ownerEndpoint = async (context: Parameters<(typeof services)[number]['workerOwnerEndpoint']>[0]) => {
    let refused: unknown;
    for (const service of services) {
      try {
        return await service.workerOwnerEndpoint(context);
      } catch (error) {
        refused = error;
      }
    }
    throw refused;
  };
  // Ticket 18: the Builder's system prompt is chosen per session mode, naming only the tools of that session.
  const workers = createWorkers({
    root: input.root,
    knownSecrets: [],
    profile: profiles.builder,
    profiles,
    builderPrompt: productionBuilderPrompt,
    // v2 ticket 06: the owner of a boot is found by the Sandbox (a Lambda boot's owner is served by this process).
    ownerEndpoint,
  });
  const ports: AdapterExecutionPorts = {
    sandboxes: sandboxes.map(item => item.port),
    workers: {
      activate: (invocation, delivery, events) => workers.activate(invocation, delivery, events),
      deliver: (worker, directive) => workers.deliver(worker, directive),
      writeReviewContext: (worker, input) => workers.writeReviewContext(worker, input),
      observe: input => workers.observe(input),
      // Ticket 26: protected start receipt of an invocation, discovered without its notification.
      observeStart: input => workers.observeStart(input),
      // Ticket 28: a reviewer's complete opinion record located without its notification (partial review recovery).
      observeOpinion: input => workers.observeOpinion(input),
      observeQuestion: input => workers.observeQuestion(input),
      // The Notas do Builder a Builder invocation preserved in the Work's Records, read when the Execution ends.
      observeBuilderNotes: input => workers.observeBuilderNotes(input),
      // The session a Builder left in its boot when an administrative stop ended it before its completion.
      observeLeftSession: input => workers.observeLeftSession(input),

      // Ticket 29: model usage of preserved sessions, for `factory usage` (read-only).
      observeUsage: input => workers.observeUsage(input),
    },
    // Ticket 29: read-only `Records.read(selection)` of the protected Records for `factory logs` (opened lazily; a failed open is retried).
    records: inspectionRecords(input.root),
    // Multi-round reviews (treatments, the gates the Builder declares, end-of-Execution verification) with the release's bound.
    // Ticket 28: partial review recovery (only the failed reviewer re-obtained on the unchanged proposal; lost notifications from Records).
    reviews: {
      reviewer: { ...productionProfile.reviewer },
      rounds: { ...productionProfile.reviewRounds },
      partialRecovery: true,
    },
    credentials: createBuilderCredentials({ github: input.github, repositories: input.effective.repositories }),
    ...quotaCredentials(input),
    // The adapter reconciliation port, in probe mode, for the periodic probe of an Unconfirmed start.
    reconcile: ({ adapter, workIds }) => {
      const found = adapters.find(item => item.selected.adapter === adapter);
      return found
        ? reconcileRuntimeProbe(input, found.selected.adapter, found.entry.configuration, workIds)
        : Promise.resolve({ status: 'not-applicable' as const });
    },
    // No `deadlineMs` policy: the worker gets no clock from production. `modelBudget` bounds requests/tools/bytes only.
    // Per-repository correction/recovery limits and the `timeoutSeconds` (4 h when the repository declares none) reach Control with the
    // configured repositories.
    builder: { ...productionProfile.builder, skillPack },
    // Ticket 17: after a confirmed delivery, Control removes only OWN environments (the Sandbox re-proves ownership and cessation) once
    // their review/request/instruction evidence is preserved in the protected records area (the installation root, never mounted).
    cleanup: {
      remove: request => removeFromEveryAdapter(everyAdapter, request),
      async preserve({ workId, environment }) {
        let absent = true;
        const result = await preserveEvidence({
          root: input.root,
          workId,
          label: environment,
          // The evidence leaves whichever adapter holds it before the Limpeza removes anything (the Lambda adapter keeps none).
          stage: async destination => {
            for (const sandbox of everyAdapter) {
              const exported = await sandbox.exportEvidence({ environment, destination });
              if (exported.status === 'failure') throw new Error(exported.code);
              if (exported.status !== 'absent') absent = false;
            }
          },
        });
        return absent && result.status === 'preserved' ? { status: 'absent' } : result;
      },
      retrySeconds: 86400,
      // Ticket 30: logs/sessions retention (boot sweep after reconciliation, then daily) and explicit cleanup over the Records area.
      details: detailPorts(input.root),
      retentionDays: input.effective.retentionDays ?? 30,
      sweepSeconds: 86400,
    },
  };
  const sha = (text: string) => createHash('sha256').update(text).digest('hex');
  return {
    status: 'composed',
    ports,
    summary: {
      artifactSeeds: [pack.seedName],
      profiles: Object.fromEntries(
        roles.map(role => {
          const { systemPrompt, ...rest } = profiles[role];
          // The runtime a session of this role runs on: the Pi's SDK profile, or the release's Claude Code binary.
          return [role, { ...rest, id: runtimeProfileOf(rest), systemPromptSha256: sha(systemPrompt) }];
        }),
      ) as Record<Role, ProfileSummary>,
    },
  };
}

/**
 * The composition of everything the Factory definition decides (the profile of each role, the repositories and Ticket sources, the MCP
 * registrations and the Triager), from a definition this Release validated: what Control uses of it, or the refusal that makes the
 * definition invalid — the same refusal the start and the `status` report. It reads the installation's configuration (its Sandbox adapters,
 * the retention of its details) as the frame the definition's blocks come over, and composes a Sandbox port for each adapter it lists; the
 * host's own runtime inventory is observed together with the start, never here.
 */
export async function composeFactoryDefinition(
  input: FactoryDefinitionCompositionInput,
): Promise<{ status: 'composed'; composed: ComposedFactoryDefinition } | FactoryDefinitionRefusal> {
  const effective = { ...input.effective, triage: input.triage };
  const access = composeProductionAccess({ root: input.root, github: input.github, effective });
  // A development checkout carries no release: there is no Execution, Triage or Retro to compose, and nothing of the definition runs.
  if (!input.release) return { status: 'composed', composed: { access } };
  const execution = await composeProductionExecution({ root: input.root, effective, github: input.github, ...adaptersUnder(input) });
  if (execution.status === 'refused') return refuseComposition(execution);
  const triagePorts = await composeProductionTriage({ root: input.root, effective, github: input.github, release: input.release });
  if (triagePorts.status === 'refused') return refuseComposition(triagePorts);
  const retro = await composeProductionRetro({ root: input.root, effective, github: input.github, release: input.release });
  if (retro.status === 'refused') return refuseComposition(retro);
  return {
    status: 'composed',
    composed: {
      execution: execution.ports,
      ...(triagePorts.status === 'composed' ? { triage: triagePorts.ports } : {}),
      ...(retro.status === 'composed' ? { retroInvestigation: retro.ports } : {}),
      access,
    },
  };
}

/**
 * How the Investigation Environment starts the agent of one attempt: the fixed `triager` entrypoint of this
 * release under the running Node, with the attempt's bootstrap file as its only argument. `env` is its WHOLE environment and travels on a
 * command line, so nothing secret is in it (the model credential is read from the installation's own store).
 */
export function triagerAgentStart(bootstrap: string): InvestigationAgent {
  return {
    executable: process.execPath,
    argv: [fileURLToPath(new URL('../triager.js', import.meta.url)), bootstrap],
    env: { PATH: '/usr/bin:/bin', LANG: 'C', LC_ALL: 'C', NODE_DISABLE_COMPILE_CACHE: '1' },
  };
}

/**
 * Production composition of the Retro's ports, only where the Factory definition has the `retro` block. The Retrospector is the release's
 * single worker profile, or its configured model on the Claude Code Harness, at the configured reasoning level: a `retro` role on the Pi
 * that is not the release profile refuses the composition instead of moving the role to another Harness. Its agent is the fixed
 * `retrospector` entrypoint, started by the Investigation Environment with a closed environment and the attempt's bootstrap file as its only
 * argument; the repository of the Retro is cloned from the same bare cache the Works and the Triages use, at the tip of its configured base.
 */
export async function composeProductionRetro(input: {
  root: string;
  /** The running release, recognized by its manifest, recorded on every attempt it starts. */
  release: string;
  effective: {
    retro?: RetroConfiguration | undefined;
    models: { builder: ConfiguredModel; retro?: ConfiguredModel | undefined };
    /** The executable repositories, with the base branch each Retro's clone is made at. */
    repositories: readonly (GitHubScope & { base: string })[];
  };
  github: GitHubAccess;
}): Promise<{ status: 'off' } | { status: 'composed'; ports: RetroPorts } | { status: 'refused'; code: 'WORKER_PROFILE_UNSUPPORTED'; roles: ['retro'] }> {
  const { effective, root } = input;
  if (!effective.retro || !effective.models.retro) return { status: 'off' };
  const chosen = chosenProfile(root, 'retro', effective.models.retro);
  if (unsupported(chosen)) return { status: 'refused', code: 'WORKER_PROFILE_UNSUPPORTED', roles: ['retro'] };
  const retrospector = createRetrospector({
    root,
    skillPack: productionSkillPack().id,
    profile: launched(chosen) as Parameters<typeof createRetrospector>[0]['profile'],
    agent: retrospectorAgentStart,
  });
  const details = createRetrospectorDetails(root);
  return {
    status: 'composed',
    ports: {
      release: input.release,
      environment: createInvestigationEnvironment({
        occupantKind: retroOccupantKind,
        root: investigationEnvironmentRoot(retroOccupantKind, root),
        factoryRoot: root,
      }),
      limits: { ...effective.retro.environment },
      repositories: effective.repositories.map(item => ({ repository: item.repository, base: item.base, installationId: item.installationId })),
      retrospector: {
        start: (request: Parameters<RetroPorts['retrospector']['start']>[0]) => retrospector.start(request),
        activate: (request: Parameters<RetroPorts['retrospector']['activate']>[0]) => retrospector.activate(request),
      },
      clones: createInvestigationClones({ root, fetch: createRepositoryFetchCredentials({ github: input.github, repositories: effective.repositories }) }),
      sessions: createRetroSessions(root),
      usage: (attempt: string) => details.usage(attempt),
    },
  };
}

/**
 * How the Investigation Environment starts the Retrospector of one attempt: the fixed `retrospector` entrypoint of this release under the
 * running Node, with the attempt's bootstrap file as its only argument. `env` is its WHOLE environment and travels on a command line, so
 * nothing secret is in it (the model credential is read from the installation's own store).
 */
export function retrospectorAgentStart(bootstrap: string): InvestigationAgent {
  return {
    executable: process.execPath,
    argv: [fileURLToPath(new URL('../retrospector.js', import.meta.url)), bootstrap],
    env: { PATH: '/usr/bin:/bin', LANG: 'C', LC_ALL: 'C', NODE_DISABLE_COMPILE_CACHE: '1' },
  };
}

/**
 * The session files of the Triager attempts of this installation, composed whether or not Triage is on now,
 * so that the transcripts of earlier requests are still read on purpose, measured and removed when their retention ends.
 */
export const composeTriageDetails = (root: string): TriageDetailPorts => createTriagerDetails(root);
/**
 * Production composition of the Triage ports, only where Triage is on. The Triager is the release's single
 * worker profile, or its configured model on the Claude Code Harness, at the configured reasoning level, activated with the same pack as the Builder; its agent is the fixed `triager`
 * entrypoint, started by the Investigation Environment with a closed environment and the attempt's bootstrap file as its only argument.
 * The candidates are cloned from the bare cache the Works use, with the Host's read credential. A `triager` role on the Pi that is not exactly the
 * release profile refuses the composition, like any other role. The registered MCP servers and Profiles go to the Triager with
 * the active ones; the agent of each attempt reads a server's token from its file, so no token passes through here.
 */
export async function composeProductionTriage(input: {
  root: string;
  /** The running release, recognized by its manifest, recorded on every attempt it starts. */
  release: string;
  effective: {
    triage: TriageAvailability;
    triager: TriagerConfiguration;
    mcpServers: readonly McpServerConfiguration[];
    mcpProfiles: readonly McpProfileConfiguration[];
    models: { triager: ConfiguredModel };
    repositories: readonly GitHubScope[];
  };
  github: GitHubAccess;
}): Promise<{ status: 'off' } | { status: 'composed'; ports: TriagePorts } | { status: 'refused'; code: 'WORKER_PROFILE_UNSUPPORTED'; roles: ['triager'] }> {
  const { effective, root } = input;
  const model = effective.models.triager;
  if (effective.triage.status !== 'on') return { status: 'off' };
  const chosen = chosenProfile(root, 'triager', model);
  if (unsupported(chosen)) return { status: 'refused', code: 'WORKER_PROFILE_UNSUPPORTED', roles: ['triager'] };
  const triager = createTriager({
    root,
    skillPack: productionSkillPack().id,
    mcp: { servers: effective.mcpServers, profiles: effective.mcpProfiles, active: effective.triager.mcpProfiles },
    profile: launched(chosen),
    agent: triagerAgentStart,
  });
  return {
    status: 'composed',
    ports: {
      release: input.release,
      environment: createInvestigationEnvironment({
        occupantKind: triageOccupantKind,
        root: investigationEnvironmentRoot(triageOccupantKind, root),
        factoryRoot: root,
      }),
      limits: { ...effective.triager.environment },
      investigationMinutes: effective.triager.investigationMinutes,
      capacity: effective.triager.capacity,
      attempts: effective.triager.attempts,
      triager: { activate: request => triager.activate(request) },
      clones: createInvestigationClones({ root, fetch: createRepositoryFetchCredentials({ github: input.github, repositories: effective.repositories }) }),
    },
  };
}
