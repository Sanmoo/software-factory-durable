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
  triageSources,
  type McpProfileConfiguration,
  type McpServerConfiguration,
  type TicketSourceConfiguration,
  type TriageAvailability,
  type TriagerConfiguration,
} from '../configuration.js';
import { readJiraToken } from './jira-credential.js';
import { createCodeRepository } from '../../code-repository/index.js';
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
  sandboxAdapters,
  selectSandboxAdapter,
  type InvestigationAgent,
  type GuestTransport,
  type BootClock,
  type LambdaImageWait,
  type DaytonaImageWait,
  type DaytonaServiceFactory,
  type GuestAgentSource,
  type LambdaServiceFactory,
  type ObservationTimer,
  type BootWorkerLauncher,
} from '../../sandbox/index.js';
import { lstat, readdir, realpath } from 'node:fs/promises';
import { join, relative } from 'node:path';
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
import {
  readConfinedFile,
  readPreservedSession,
  readSessionFile,
  sessionRefOfInvocation,
  usageRefOfSession,
  workerRuntimeDirectory,
} from '../../platform/host/index.js';
import {
  activeMcpSources,
  createTriager,
  createTriagerDetails,
  createWorkers,
  endSurvivingClaudeCode,
  skillPackContinues,
  skillPacks,
  type SkillPackId,
} from '../../workers/index.js';
import { createBuilderCredentials, createRepositoryFetchCredentials, type GitHubAccess } from '../../platform/github/index.js';
import { factorySkillPackIds, runtimeProfileOf, sessionFormats, type GitHubScope, type Harness, type WorkerThinkingLevel } from '../../contracts/index.js';
import { latestContinuationPack, productionBuilderPrompt, productionProfile } from '../release.js';

export { latestContinuationPack };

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
/** One validated `models` entry. */
type ConfiguredModel = {
  provider: string;
  model: string;
  thinkingLevel?: WorkerThinkingLevel | undefined;
  harness?: Harness | undefined;
  credentialFile?: string | undefined;
};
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
  lambda?: {
    service?: LambdaServiceFactory;
    transport?: GuestTransport;
    clock?: BootClock;
    imageWait?: LambdaImageWait;
    workerLauncher?: BootWorkerLauncher;
    /** The Factory agent new MicroVM images are built with (the release's by default). */ agent?: GuestAgentSource;
    /** v2 ticket 10: how the watch of a boot's environment waits between observations (tests move it by hand). */ observationTimer?: ObservationTimer;
  };
  /** What stands under the Daytona adapter (the organization, the transport to the guest, the clocks, the worker launch); production passes none. */
  daytona?: {
    service?: DaytonaServiceFactory;
    transport?: GuestTransport;
    clock?: BootClock;
    imageWait?: DaytonaImageWait;
    workerLauncher?: BootWorkerLauncher;
    agent?: GuestAgentSource;
    observationTimer?: ObservationTimer;
  };
};

/**
 * The runtime inventory the controller owner takes after the exclusive lock and BEFORE the storage opens: the host's own runtime resources, attributed and never ignored, with the repair-free reconciliation of host Git caches a dead owner
 * left in preparation. ADR 0011: each configured adapter is inventoried by its own means and each environment names its adapter. The
 * Lambda adapter's MicroVMs come from its account and the Daytona adapter's Sandboxes from its organization, by the installation tag or label
 * (`reconcileRuntime`): what a boot record still holds is listed, so Control stops the survivors of Executions that are
 * not alive; what it could not end or attribute is an unknown resource. An account that could not be listed makes THAT adapter's inventory
 * unknown (`unavailable`: its Slots stay closed); only when every adapter is unknown is the whole inventory (dispatch stays closed). An
 * adapter the configuration no longer lists refuses the start while a boot of it may run (`refused`); its stopped environments are orphans,
 * left to the Limpeza of their Work. One function for the controller owner and the crash scenario test.
 */
export async function composeRuntimeInventory(input: {
  root: string;
  effective: { sandboxes: readonly ConfiguredSandbox[] };
  lambda?: Pick<NonNullable<ProductionInput['lambda']>, 'service' | 'clock'>;
  daytona?: Pick<NonNullable<ProductionInput['daytona']>, 'service' | 'clock'>;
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

/** What stands under each adapter's inventory: its account or organization and its clock (the production ones when absent). */
const inventoryServices = ({ lambda, daytona }: Parameters<typeof composeRuntimeInventory>[0]) => ({
  ...(lambda?.service ? { lambdaService: lambda.service } : {}),
  ...(lambda?.clock ? { lambdaBootClock: lambda.clock } : {}),
  ...(daytona?.service ? { daytonaService: daytona.service } : {}),
  ...(daytona?.clock ? { daytonaBootClock: daytona.clock } : {}),
});

/** Each configured adapter's part of the inventory, by its own means (for Lambda, its account; for Daytona, its organization). */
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
        },
  );
  const jiraSources = configured.filter(source => source.tracker === 'jira');
  const root = input.root;
  const send = input.jira?.send;
  const transport = input.jira?.transport ?? ((site: JiraSiteAccess) => createJiraHttpTransport(site, send ? { send } : {}));
  const jira = jiraSources.length
    ? createJiraTracker({
        // Each source lists by its entry label and, with a `triage` block, by its needs-triage label too.
        scopes: jiraSources.flatMap(source =>
          [source.label, ...(source.triage ? [source.triage.needsTriage] : [])].map(label => ({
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
    // Every agent session of one boot (Builder and reviewers): each file read confined (private dirs, no-follow, header) for its hash.
    async runtimeSessions({ boot }) {
      const canonical = await realpath(root);
      const runtime = workerRuntimeDirectory(canonical, boot);
      const workers = await readdir(runtime).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return [] as string[];
        throw error;
      });
      const found: ({ ref: string; sha256: string; bytes: number } | { ref: string; code: string })[] = [];
      for (const worker of workers.filter(name => /^w-[A-Za-z0-9]{1,64}$/.test(name)).sort()) {
        const directory = join(runtime, worker, 'profile', 'sessions');
        if (
          !(await lstat(directory).then(
            () => true,
            () => false,
          ))
        )
          continue;
        for (const name of (await readdir(directory)).filter(file => file.endsWith('.jsonl')).sort()) {
          const ref = relative(canonical, join(directory, name));
          // Review LOW: an empty or non-session file is kept as an opaque, hashed byte copy (never interpreted, never blocking); only an unsafe
          // path/file (symlink, foreign, writable by others) is reported with its code and keeps the environment.
          const read = await readConfinedFile(canonical, ref, { allowEmpty: true });
          found.push(read.state === 'read' ? { ref, sha256: read.sha256, bytes: read.data.length } : { ref, code: read.code });
        }
      }
      return found;
    },
    // Finding A7: the session of an invocation whose boot was lost, found by the launch record of its worker directory (never guessed).
    async lostSession({ workId, boot, executionId, invocationId }) {
      const canonical = await realpath(root);
      const found = await sessionRefOfInvocation(canonical, workerRuntimeDirectory(canonical, boot), { workId, executionId, invocationId });
      if (found.state !== 'found') return null;
      const read = await readSessionFile(canonical, found.ref);
      return read.state === 'read' ? { ref: found.ref, sha256: read.sha256, bytes: read.data.length } : null;
    },
    async preserveSession({ workId, executionId, name, session }) {
      // The recorded Builder session is read in its format (a Pi session keeps its header); another agent's session (named copy) is copied
      // as opaque bytes at its hash.
      const canonical = await realpath(root);
      const read = name
        ? await readConfinedFile(canonical, session.ref, { allowEmpty: true })
        : await readPreservedSession(canonical, session.ref, session.format ?? sessionFormats.pi);
      if (read.state === 'lost') return { status: 'lost', code: read.code };
      if (read.state !== 'read') return { status: 'failed', code: read.code };
      if (read.sha256 !== session.sha256) return { status: 'failed', code: 'SESSION_ALTERED' };
      // #584: a worker on Claude Code keeps its usage in its own record, not in the session: it goes with the session, or the copy fails.
      const usage = await readConfinedFile(canonical, usageRefOfSession(session.ref), { allowEmpty: true });
      if (usage.state !== 'read' && usage.state !== 'lost') return { status: 'failed', code: `USAGE_RECORD_${usage.code}` };
      return preserveSessionWithUsage(root, workId, name ?? executionId, read, usage.state === 'read' ? usage : undefined);
    },
    remove: ({ workId, item, expectedSha256 }) => removeRecordsDetail(root, workId, item, expectedSha256),
    // Ticket 31: the Work's whole Records area for `forget` (inspection, then fail-closed deletion).
    inspectTree: ({ workId }) => inspectWorkRecords(root, workId),
    forget: ({ workId }) => forgetWorkRecords(root, workId),
  };
}

/** Production Builder skill pack: the latest registered Factory pack able to continue a preserved session (spec §5.5), verified by its manifest. */
export function productionSkillPack(): Promise<SkillPackId> {
  return latestContinuationPack(factorySkillPackIds, skillPackContinues);
}

/** The role on the Claude Code Harness, with the Factory's prompt, its configured model and its own entry's credential; else `pi`. */
function claudeCodeProfile<R extends Role | 'triager', Pi>(input: { root: string; effective: { models: Record<R, ConfiguredModel> } }, role: R, pi: Pi) {
  const model = input.effective.models[role];
  if (model.harness !== 'claude-code') return pi;
  // The configuration requires the file; without it the role is refused, never put back on the Pi.
  if (!model.credentialFile) throw new Error('HARNESS_CREDENTIAL_FILE');
  return {
    harness: 'claude-code' as const,
    systemPrompt: productionProfile.prompts[role],
    providerId: 'anthropic' as const,
    modelId: model.model,
    thinkingLevel: model.thinkingLevel ?? productionProfile.model.thinkingLevel.default,
    credentialFile: join(input.root, model.credentialFile),
  };
}
/** A quota wait of the Claude Code Harness holds every role of this credential (its entry's `credentialFile`); the Pi names none. */
const claudeCodeCredentialOf = (input: ProductionInput, role: Role) => {
  const model = input.effective.models[role];
  return model.harness === 'claude-code' ? model.credentialFile : undefined;
};
function quotaCredentials(input: ProductionInput) {
  const builder = claudeCodeCredentialOf(input, 'builder');
  const reviewers = Object.fromEntries(
    (['standards', 'spec'] as const).flatMap(role => {
      const credential = claudeCodeCredentialOf(input, role);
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
  | { status: 'refused'; code: 'WORKER_PROFILE_UNSUPPORTED'; roles: Role[] }
  /** v2 ticket 01 (V2-01/V2-04): the sandbox section selects no adapter this release can compose (never replaced by another one). */
  | { status: 'refused'; code: 'SANDBOX_CONFIGURATION_INVALID'; roles: [] };

/** What stands under the Lambda adapter, as the Sandbox takes it (production passes none). */
function lambdaOptions({ service, transport, clock, imageWait, workerLauncher, observationTimer, agent }: NonNullable<ProductionInput['lambda']> = {}) {
  return {
    ...(agent ? { lambdaAgent: agent } : {}),
    ...(service ? { lambdaService: service } : {}),
    ...(transport ? { lambdaTransport: transport } : {}),
    ...(clock ? { lambdaBootClock: clock } : {}),
    ...(imageWait ? { lambdaImageWait: imageWait } : {}),
    ...(workerLauncher ? { lambdaWorkerLauncher: workerLauncher } : {}),
    ...(observationTimer ? { lambdaObservationTimer: observationTimer } : {}),
  };
}

/** What stands under the Daytona adapter, as the Sandbox takes it (production passes none). */
function daytonaOptions({ service, transport, clock, imageWait, workerLauncher, observationTimer, agent }: NonNullable<ProductionInput['daytona']> = {}) {
  return {
    ...(agent ? { daytonaAgent: agent } : {}),
    ...(service ? { daytonaService: service } : {}),
    ...(transport ? { daytonaTransport: transport } : {}),
    ...(clock ? { daytonaBootClock: clock } : {}),
    ...(imageWait ? { daytonaImageWait: imageWait } : {}),
    ...(workerLauncher ? { daytonaWorkerLauncher: workerLauncher } : {}),
    ...(observationTimer ? { daytonaObservationTimer: observationTimer } : {}),
  };
}

type SelectedAdapter = Extract<ReturnType<typeof selectSandboxAdapter>, { status: 'selected' }>;
/** What refuses the whole composition before anything is composed, or the installation's selected adapters in their order. */
function compositionRefusal(
  input: ProductionInput,
): CompositionRefusal | { status: 'selected'; adapters: { entry: ConfiguredSandbox; selected: SelectedAdapter }[] } {
  // The configuration admits the Claude Code Harness on the Builder and the Reviewers, with any Anthropic model id.
  const unsupported = (['builder', 'standards', 'spec'] as const).filter(
    role =>
      input.effective.models[role].harness !== 'claude-code' &&
      (input.effective.models[role].provider !== productionProfile.model.providerId || input.effective.models[role].model !== productionProfile.model.modelId),
  );
  if (unsupported.length > 0) return { status: 'refused', code: 'WORKER_PROFILE_UNSUPPORTED', roles: unsupported };
  // ADR 0011: every adapter of the list, each selected from its own effective profile. Control receives its boot duration only; each
  // lifecycle below is its adapter's. An entry that is not the adapter it names refuses the whole.
  const adapters = input.effective.sandboxes.map(entry => ({ entry, selection: selectSandboxAdapter(entry.configuration) }));
  const invalid = adapters.find(({ entry, selection }) => selection.status !== 'selected' || selection.adapter !== entry.adapter);
  if (adapters.length === 0 || invalid) return { status: 'refused', code: 'SANDBOX_CONFIGURATION_INVALID', roles: [] };
  return { status: 'selected', adapters: adapters.map(({ entry, selection }) => ({ entry, selected: selection as SelectedAdapter })) };
}

/**
 * Production composition of the execution ports (ticket 32; deferred to the release by tickets 09/10/12/20): the same public Sandbox,
 * Workers and Builder credential implementations the qualification recipes composed, with the release's single worker profile, the
 * latest registered skill pack with the continuation capability, session observation, parallel multi-round reviews, and configured capacity/sandbox.
 * No broker, scheduler or registry: plain objects handed to `openControl`. A role whose configured provider/model is not exactly the
 * release profile refuses the whole composition (spec §6.1: explicit per role, no default or fallback, no partial application).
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
  const { adapters } = selection;
  const profile = (role: Role) => ({
    harness: 'pi' as const,
    id: productionProfile.sdkProfileId,
    systemPrompt: productionProfile.prompts[role],
    auth: productionProfile.model.auth,
    providerId: productionProfile.model.providerId,
    modelId: productionProfile.model.modelId,
    api: productionProfile.model.api,
    // #48: the role's configured reasoning level; absent, the release default (the maximum).
    thinkingLevel: input.effective.models[role].thinkingLevel ?? productionProfile.model.thinkingLevel.default,
  });
  const profiles = {
    builder: claudeCodeProfile(input, 'builder', profile('builder')),
    standards: claudeCodeProfile(input, 'standards', profile('standards')),
    spec: claudeCodeProfile(input, 'spec', profile('spec')),
  };
  const skillPack = await productionSkillPack();
  const pack = skillPacks[skillPack];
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
      ...lambdaOptions(input.lambda),
      ...daytonaOptions(input.daytona),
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
      observe: input => workers.observe(input),
      // Ticket 26: protected start receipt of an invocation, discovered without its notification.
      observeStart: input => workers.observeStart(input),
      // Ticket 28: a reviewer's complete opinion record located without its notification (partial review recovery).
      observeOpinion: input => workers.observeOpinion(input),
      observeQuestion: input => workers.observeQuestion(input),
      // The session a Builder left in its boot when an administrative stop ended it before its completion.
      observeLeftSession: input => workers.observeLeftSession(input),

      // Ticket 29: model usage of preserved sessions, for `factory usage` (read-only).
      observeUsage: input => workers.observeUsage(input),
    },
    // Ticket 29: read-only `Records.read(selection)` of the protected Records for `factory logs` (opened lazily; a failed open is retried).
    records: inspectionRecords(input.root),
    // Ticket 13: multi-round reviews (treatments, Host-evidenced gates, end-of-Execution verification) with the release's bound.
    // Ticket 28: partial review recovery (only the failed reviewer re-obtained on the unchanged proposal; lost notifications from Records).
    reviews: {
      reviewer: { ...productionProfile.reviewer },
      rounds: { ...productionProfile.reviewRounds },
      partialRecovery: true,
    },
    credentials: createBuilderCredentials({ github: input.github, repositories: input.effective.repositories }),
    ...quotaCredentials(input),
    // No `deadlineMs` policy: the worker gets no clock from production (spec §4.4). `modelBudget` bounds requests/tools/bytes only.
    // Per-repository correction/recovery limits and the optional `timeoutSeconds` (ticket 19) reach Control with the configured repositories.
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
  if (model.harness !== 'claude-code' && (model.provider !== productionProfile.model.providerId || model.model !== productionProfile.model.modelId))
    return { status: 'refused', code: 'WORKER_PROFILE_UNSUPPORTED', roles: ['triager'] };
  const triager = createTriager({
    root,
    skillPack: await productionSkillPack(),
    mcp: { servers: effective.mcpServers, profiles: effective.mcpProfiles, active: effective.triager.mcpProfiles },
    profile: claudeCodeProfile(input, 'triager', {
      harness: 'pi' as const,
      id: productionProfile.sdkProfileId,
      systemPrompt: productionProfile.prompts.triager,
      auth: productionProfile.model.auth,
      providerId: productionProfile.model.providerId,
      modelId: productionProfile.model.modelId,
      api: productionProfile.model.api,
      thinkingLevel: model.thinkingLevel ?? productionProfile.model.thinkingLevel.default,
    }),
    agent: triagerAgentStart,
  });
  return {
    status: 'composed',
    ports: {
      release: input.release,
      environment: createInvestigationEnvironment({ root: investigationEnvironmentRoot(root), factoryRoot: root }),
      limits: { ...effective.triager.environment },
      investigationMinutes: effective.triager.investigationMinutes,
      capacity: effective.triager.capacity,
      attempts: effective.triager.attempts,
      triager: { activate: request => triager.activate(request) },
      clones: createInvestigationClones({ root, fetch: createRepositoryFetchCredentials({ github: input.github, repositories: effective.repositories }) }),
    },
  };
}
