import { parseDocument } from 'yaml';
import { z } from 'zod';
import {
  builderBudgetMaximumFactor,
  builderBudgetV1,
  claudeCodeCredentialFile,
  reviewerBudgetMaximumFactor,
  reviewerBudgetV1,
  defaultExecutionTimeoutSeconds,
  defaultWorkerThinkingLevel,
  harnessConfigurationRefusal,
  harnesses,
  opencodeGoCredentialFile,
  opencodeGoModel,
  workerThinkingLevels,
} from '../contracts/index.js';

// The schemas of config.yaml (the Installation configuration) and factory.yaml (the Factory definition), apart from reading the files,
// validating the Sandbox block and checking the cited credential files, so they are decided without I/O.

// The grammar of Node's net.isIP (lib/internal/net.js), so the schema decides an IP literal without loading node:net.
const v4Seg = '(?:25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9][0-9]|[0-9])';
const v4Str = `(?:${v4Seg}\\.){3}${v4Seg}`;
const v6Seg = '(?:[0-9a-fA-F]{1,4})';
const ipLiteral = new RegExp(
  `^(?:${v4Str}|(?:` +
    `(?:${v6Seg}:){7}(?:${v6Seg}|:)|` +
    `(?:${v6Seg}:){6}(?:${v4Str}|:${v6Seg}|:)|` +
    `(?:${v6Seg}:){5}(?::${v4Str}|(?::${v6Seg}){1,2}|:)|` +
    `(?:${v6Seg}:){4}(?:(?::${v6Seg}){0,1}:${v4Str}|(?::${v6Seg}){1,3}|:)|` +
    `(?:${v6Seg}:){3}(?:(?::${v6Seg}){0,2}:${v4Str}|(?::${v6Seg}){1,4}|:)|` +
    `(?:${v6Seg}:){2}(?:(?::${v6Seg}){0,3}:${v4Str}|(?::${v6Seg}){1,5}|:)|` +
    `(?:${v6Seg}:){1}(?:(?::${v6Seg}){0,4}:${v4Str}|(?::${v6Seg}){1,6}|:)|` +
    `(?::(?:(?::${v6Seg}){0,5}:${v4Str}|(?::${v6Seg}){1,7}|:))` +
    ')(?:%[0-9a-zA-Z-.:]{1,})?)$',
);
/** Whether `value` is an IPv4 or IPv6 literal, as net.isIP decides. */
export const isIpLiteral = (value: string) => ipLiteral.test(value);

/** The optional `dashboard` block of config.yaml: where the Painel listens and its single HTTP Basic user. */
export const dashboardSchema = z
  .strictObject({
    // An IP literal only, so whether the address is loopback never depends on DNS. Port 0 asks the system for a free one.
    listen: z
      .strictObject({
        host: z.string().refine(isIpLiteral, 'The Painel host is an IPv4 or IPv6 literal').default('127.0.0.1'),
        port: z.number().int().min(0).max(65535).default(8420),
      })
      .prefault({}),
    auth: z
      .strictObject({
        username: z
          .string()
          .min(1)
          .max(256)
          .refine(value => !value.includes(':'), 'An HTTP Basic username has no colon'),
        passwordFile: z.string().regex(/^credentials\/[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$/),
      })
      .optional(),
  })
  .prefault({});
export type DashboardConfiguration = z.infer<typeof dashboardSchema>;

const text = z
  .string()
  .trim()
  .min(1)
  .max(256)
  .refine(
    value =>
      // Atlassian API tokens (ATATT…) join the refused shapes, since Jira sources exist; OpenCode API keys (oc_sk_…), since opencode-go exists.
      !/(?:gh[pousr]_|github_pat_|sk-[a-zA-Z0-9]|ATATT[a-zA-Z0-9]|oc_sk_|-----BEGIN.*PRIVATE KEY)/.test(value),
    'Secret values are forbidden',
  );
/** The polling interval of an installation that declares none. */
export const defaultPollingSeconds = 60;
/**
 * The polling interval a configuration document declares, read without validating the rest: `setup --service` derives the unit's
 * watchdog from it while the document is still incomplete. Anything but a positive integer keeps the default.
 */
export function declaredPollingSeconds(document: unknown): number {
  const declared = (document as { pollingSeconds?: unknown } | null | undefined)?.pollingSeconds;
  return typeof declared === 'number' && Number.isSafeInteger(declared) && declared > 0 ? declared : defaultPollingSeconds;
}
const positive = z.number().int().positive().safe();
// A credential is cited only by its path under credentials/: the value stays in the installation, never in the configuration.
const credentialPath = /^credentials\/[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$/;
const credentialFile = text.regex(credentialPath);
// A Model profile: `thinkingLevel` is the reasoning level of the roles that use it; absent, the role runs at its default (the release's
// maximum). There is no `off`.
const modelProfile = z.strictObject({
  provider: text,
  model: text,
  credentialFile: credentialFile.optional(),
  thinkingLevel: z.enum(workerThinkingLevels).optional(),
  // The Profile's Harness; absent, the Pi. `claude-code` runs any role, with the provider `anthropic` and any model id.
  harness: z.enum(harnesses).optional(),
});
const identifier = text.regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/);
const unique = (values: string[]) => new Set(values).size === values.length;
/** A per-repository budget adjustment: each field optional, a whole number from 1 up to `factor` times the release value. */
const budgetAdjustment = (release: { requests: number; toolCalls: number; requestTimeoutMinutes: number }, factor: number) => {
  const field = (value: number) =>
    z
      .number()
      .int()
      .positive()
      .max(value * factor)
      .optional();
  return z
    .strictObject({ requests: field(release.requests), toolCalls: field(release.toolCalls), requestTimeoutMinutes: field(release.requestTimeoutMinutes) })
    .optional();
};
const repositoryName = text.regex(/^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/);
const branch = text.refine(
  value =>
    !/(?:\.\.|[\s~^:?*\[\\]|@\{|\/\/)/.test(value) &&
    !value.startsWith('-') &&
    !value.startsWith('/') &&
    !value.endsWith('/') &&
    !value.endsWith('.') &&
    !value.includes('\x7f') &&
    value !== '@' &&
    value.split('/').every(part => !part.startsWith('.') && !part.endsWith('.lock')) &&
    !/[\x00-\x1f]/.test(value),
  'Invalid branch',
);
const repository = z.strictObject({
  repository: repositoryName,
  base: branch,
  installationId: positive,
  workflows: z.boolean(),
  label: text.default('ready-for-agent'),
  correctionLimit: z.number().int().nonnegative().safe().default(3),
  recoveryLimit: z.number().int().nonnegative().safe().default(3),
  // The ceiling of the SDK's estimated cost of one Work, in whole dollars: fixed in the Work's Budget at admission.
  costLimitUsd: positive.default(10),
  // The Tempo limite of one Execution: the release default (4 h) unless the repository declares another value.
  timeoutSeconds: positive.default(defaultExecutionTimeoutSeconds),
  // Per-repository adjustment of the Builder budget of one Execution (release values 150 requests, 300 tool calls, 60 minutes per
  // model request). Each value from 1 up to 8x the release value; above it the whole configuration is refused (BUILDER_BUDGET_ABOVE_MAXIMUM).
  builderBudget: budgetAdjustment(builderBudgetV1, builderBudgetMaximumFactor),
  // The same adjustment of both Reviewers' budget (release values 48 requests, 160 tool calls, 30 minutes per model request), up to 8x;
  // above it the whole configuration is refused (REVIEWER_BUDGET_ABOVE_MAXIMUM).
  reviewerBudget: budgetAdjustment(reviewerBudgetV1, reviewerBudgetMaximumFactor),
  /** The MCP Profiles active for this repository's Builder (none by default); independent of `triager.mcpProfiles`. */
  mcpProfiles: z.array(identifier).default([]).refine(unique, 'Each MCP Profile is activated once'),
  /** A Work may start over the open pull request of its Base and join it in a native GitHub stack; off by default. */
  stackedPullRequests: z.boolean().default(false),
  /** How a repair updates the branch with the base on a conflict or a strict rule: `rebase` (default) or `merge`. */
  repairUpdate: z.enum(['rebase', 'merge']).default('rebase'),
  /** Publication requires the base branch to require a pull request by a rule the Factory App cannot bypass; `false` accepts the risk. */
  requireBaseProtection: z.boolean().default(true),
  /** The Builder publishes the Visual evidence of a publication to a hidden ref of this repository; on by default, `false` turns it off. */
  visualEvidence: z.boolean().default(true),
});
// Readable ONLY for native dependency reads (a blocker in another repository): never a Ticket origin, never executable, no base/label/limits.
const dependencyRepository = z.strictObject({
  repository: repositoryName,
  installationId: positive,
});
/**
 * The one config.yaml schema version this release reads, declared in the release manifest (metadata.formats.configuration) and
 * compared by `upgrade rollback`.
 */
export const configurationSchemaVersion = 5;
/** The one factory.yaml schema version this release reads, declared in the release manifest (metadata.formats.factoryDefinition) and compared by `upgrade rollback`. */
export const factoryDefinitionSchemaVersion = 2;
/** The top-level blocks of the Factory definition (factory.yaml), besides its schemaVersion. */
export const factoryDefinitionBlocks = [
  'modelProfiles',
  'models',
  'repositories',
  'dependencyRepositories',
  'ticketSources',
  'mcpServers',
  'mcpProfiles',
  'triager',
  'retro',
] as const;
/** The top-level blocks of the Installation configuration (config.yaml), besides its schemaVersion. */
const installationBlocks = ['githubApp', 'sandboxes', 'dashboard', 'alerts', 'pollingSeconds', 'retentionDays', 'definition'] as const;
const exclusive = (value: { repositories: { repository: string }[]; dependencyRepositories: { repository: string }[] }) =>
  !value.dependencyRepositories.some(dependency =>
    value.repositories.some(executable => executable.repository.toLowerCase() === dependency.repository.toLowerCase()),
  );
const exclusiveIssue = { path: ['dependencyRepositories'], message: 'A repository is either executable or dependency-only, never both' };

// Ticket sources, separate from executable destinations. IDs are numeric strings; the Jira origin is
// HTTPS and nothing but an origin; the token is a credentials/ file read on the host only (never here).
const numericId = z.string().regex(/^[1-9][0-9]{0,17}$/);
const jiraOrigin = text.refine(value => {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password && url.origin === value;
  } catch {
    return false;
  }
}, 'Jira url must be an https origin (no path, query, fragment or credentials)');
/**
 * The `triage` block of a Ticket source: present, it asks for Triage there (`triage: {}` uses the default names of
 * docs/agents/triage-labels.md). The ready-for-agent role is never named here: it is always the admission label of the destination.
 */
const triageLabels = (label: typeof text) =>
  z.strictObject({
    needsTriage: label.default('needs-triage'),
    needsInfo: label.default('needs-info'),
    readyForHuman: label.default('ready-for-human'),
    wontfix: label.default('wontfix'),
  });
/**
 * The `retro` block of a Ticket source: the label of the Tickets the factory creates from the Candidates of a Retro and, on Jira, the Card
 * type it creates. Declaring it turns no Retro on: its fields take effect on the publication of the Candidates.
 */
const sourceRetro = (label: typeof text) => z.strictObject({ label: label.default('factory:retro') });
const githubSource = z.strictObject({
  tracker: z.literal('github'),
  repository: repository.shape.repository,
  discover: z.boolean(),
  triage: triageLabels(text).optional(),
  retro: sourceRetro(text).optional(),
});
const jiraLabel = text.regex(/^\S+$/);
const jiraSource = z.strictObject({
  tracker: z.literal('jira'),
  discover: z.boolean(),
  siteId: text.regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/),
  url: jiraOrigin,
  email: text.regex(/^[^\s@]+@[^\s@]+\.[^\s@]+$/),
  tokenFile: credentialFile,
  projectId: numericId,
  label: jiraLabel,
  triage: triageLabels(jiraLabel).optional(),
  // Jira has no default Card type: the operator names the type the factory creates, and nothing else is guessed.
  retro: z.strictObject({ label: jiraLabel.default('factory:retro'), issueTypeId: numericId }).optional(),
  routes: z
    .array(z.strictObject({ componentId: numericId, repository: repository.shape.repository }))
    .min(1)
    .refine(values => new Set(values.map(value => value.componentId)).size === values.length, 'Each componentId routes once'),
  // The operator's indication for a custom or ambiguous link type, by link type ID (`inward`: the inwardIssue neighbour blocks
  // the Card; `outward`: the outwardIssue neighbour does; `none`: never blocking). It never overrides the unambiguous Blocks type.
  linkTypes: z
    .array(z.strictObject({ id: numericId, blocks: z.enum(['inward', 'outward', 'none']) }))
    .default([])
    .refine(values => new Set(values.map(value => value.id)).size === values.length, 'Each link type ID is indicated once'),
});
/** What the Ticket sources must hold together (destinations, one source per origin, one account and catalogue per site). */
function sourceIssues(value: { repositories: { repository: string }[]; ticketSources: TicketSourceConfiguration[] }, context: z.RefinementCtx) {
  const executable = new Set(value.repositories.map(item => item.repository.toLowerCase()));
  const destination = (name: string, path: (string | number)[]) => {
    if (!executable.has(name.toLowerCase()))
      context.addIssue({ code: 'custom', path, message: 'Only an executable repository is a Ticket source or route destination' });
  };
  const github = new Set<string>(),
    projects = new Set<string>(),
    origins = new Map<string, string>(),
    linkTypesOf = new Map<string, string>();
  value.ticketSources.forEach((source, index) => {
    if (source.tracker === 'github') {
      destination(source.repository, ['ticketSources', index, 'repository']);
      if (github.has(source.repository.toLowerCase()))
        context.addIssue({ code: 'custom', path: ['ticketSources'], message: 'One GitHub source per repository' });
      github.add(source.repository.toLowerCase());
      return;
    }
    source.routes.forEach((route, routeIndex) => destination(route.repository, ['ticketSources', index, 'routes', routeIndex, 'repository']));
    const project = `${source.siteId}\n${source.projectId}`;
    if (projects.has(project)) context.addIssue({ code: 'custom', path: ['ticketSources'], message: 'One Jira source per site project' });
    projects.add(project);
    // One origin and one account (e-mail + token file) per site: the host transport of a site is unique.
    const account = `${source.url}\n${source.email.toLowerCase()}\n${source.tokenFile}`;
    const known = origins.get(source.siteId);
    if (known !== undefined && known !== account)
      context.addIssue({ code: 'custom', path: ['ticketSources'], message: 'A siteId names one origin and one account' });
    origins.set(source.siteId, account);
    // The link type catalogue belongs to the site: every source of a site indicates the same meanings.
    const indications = JSON.stringify([...source.linkTypes].sort((a, b) => a.id.localeCompare(b.id)));
    const knownIndications = linkTypesOf.get(source.siteId);
    if (knownIndications !== undefined && knownIndications !== indications)
      context.addIssue({ code: 'custom', path: ['ticketSources', index, 'linkTypes'], message: 'Every source of a site indicates the same link types' });
    linkTypesOf.set(source.siteId, indications);
  });
}
/** The Ticket sources of a repository are all of one tracker, whatever their `discover`; both sides of a clash are reported. */
function oneTrackerIssues(value: { ticketSources: TicketSourceConfiguration[] }, context: z.RefinementCtx) {
  const message = 'A repository takes Tickets from one tracker: GitHub or Jira, never both';
  value.ticketSources.forEach((source, index) => {
    if (source.tracker !== 'github') return;
    const routes = value.ticketSources.flatMap((jira, jiraIndex) =>
      jira.tracker === 'jira'
        ? jira.routes.flatMap((route, routeIndex) =>
            route.repository.toLowerCase() === source.repository.toLowerCase() ? [['ticketSources', jiraIndex, 'routes', routeIndex, 'repository']] : [],
          )
        : [],
    );
    if (routes.length) [['ticketSources', index, 'repository'], ...routes].forEach(path => context.addIssue({ code: 'custom', path, message }));
  });
}

const byId = (values: { id: string }[]) => unique(values.map(value => value.id));
/** The roles `models` configures, each by the Model profile it names; `retro` is configured only by an installation that turned the Retro on. */
const modelRoles = ['builder', 'standards', 'spec', 'triager', 'retro'] as const;
type ModelRole = (typeof modelRoles)[number];
/** The roles that run at the explicit maximum reasoning level when their Profile declares none; the others take the release default. */
const explicitThinkingLevelRoles: readonly ModelRole[] = ['triager', 'retro'];
/** The name of a Model profile, the one `modelProfiles` declares and a role of `models` cites. */
const profileName = identifier;
type ModelProfileConfiguration = z.infer<typeof modelProfile>;
/** What a role runs: the fields of the Profile it names, with that name, and the reasoning level the role defaults to. */
type ConfiguredRoleModel = ModelProfileConfiguration & { modelProfile: string };
/**
 * The `models` block as written: every role cites its Profile by name, validated apart so that each refusal names the role and never
 * echoes what was written (a mistaken value may be a secret). An absent role is decided with the others, by `modelIssues`.
 */
const modelsBlock = z.strictObject({
  builder: z.unknown(),
  standards: z.unknown(),
  spec: z.unknown(),
  triager: z.unknown(),
  retro: z.unknown().optional(),
});
/** An MCP server Ops already operates, reached by Streamable HTTP at its URL: no stdio, no command to start one, no legacy SSE transport. */
const mcpServer = z.strictObject({
  id: identifier,
  url: text.refine(value => {
    try {
      const url = new URL(value);
      return (url.protocol === 'https:' || url.protocol === 'http:') && !url.username && !url.password && !url.hash;
    } catch {
      return false;
    }
  }, 'An MCP server is an http(s) URL without credentials or fragment'),
  tokenFile: credentialFile.optional(),
});
/** MCP Profile: a named selection of the tools of ONE server (`all`: its present and future catalogue). Registering activates nothing. */
const mcpProfile = z.strictObject({
  id: identifier,
  server: identifier,
  tools: z.union([z.literal('all'), z.array(text).min(1).refine(unique, 'Each tool is named once')]),
});
/**
 * The factory's `retro` block: off when absent. Every field takes effect on the Retro the factory registers; the fixed ceiling of Works one
 * Retro hands to the Retrospector (20) is not configured here, and the period stays below the retention of the Work details, which only
 * config.yaml declares.
 */
const retroSettings = z.strictObject({
  everyDays: positive.default(7),
  // The limits of the Investigation Environment of the Retrospector: the same form and the same defaults as `triager.environment`.
  environment: z.strictObject({ memoryGiB: positive.default(2), processes: positive.default(512), commandSeconds: positive.default(120) }).prefault({}),
  repository: z.boolean().default(true),
  factory: z.boolean().default(true),
  investigatedWorks: positive.default(5),
  tickets: positive.default(3),
  investigationMinutes: positive.default(60),
  attempts: positive.default(2),
});
/** The installation `triager` block: Triage capacity, the budget of one Triage request and the Investigation Environment limits. */
const triager = z.strictObject({
  capacity: positive.default(1),
  investigationMinutes: positive.default(15),
  attempts: positive.default(2),
  environment: z.strictObject({ memoryGiB: positive.default(2), processes: positive.default(512), commandSeconds: positive.default(120) }).prefault({}),
  /** The active MCP Profiles, for every Triage of the installation. */
  mcpProfiles: z.array(identifier).default([]).refine(unique, 'Each MCP Profile is activated once'),
});
const installationSchema = z
  .strictObject({
    schemaVersion: z.literal(configurationSchemaVersion),
    githubApp: z.strictObject({
      appId: positive,
      privateKeyFile: credentialFile,
    }),
    // ADR 0011: the Sandbox adapters are read by the Sandbox (`selectSandboxAdapters`), which also refuses the former `sandbox` block and
    // top-level `concurrency`, naming the list; here they are only let through to it.
    sandboxes: z.unknown().optional(),
    sandbox: z.unknown().optional(),
    concurrency: z.unknown().optional(),
    pollingSeconds: positive.default(defaultPollingSeconds),
    retentionDays: positive.default(30),
    dashboard: dashboardSchema,
    // The webhook the alert unit posts a failed controller's reason to; absent, the installation alerts nowhere.
    alerts: z.strictObject({ webhookFile: credentialFile }).optional(),
    // The repository whose factory.yaml, at the tip of `branch`, is the Factory definition; absent, the installation's own factory.yaml.
    definition: z.strictObject({ repository: repositoryName, branch, installationId: positive }).optional(),
  })
  .transform(({ sandbox: _sandbox, concurrency: _concurrency, ...settings }) => settings);
const opencodeGo = `The provider ${opencodeGoModel.providerId}`;
const harnessRefusalMessages = {
  HARNESS_PROVIDER_MISMATCH: `The provider anthropic goes with the Harness claude-code, and only with it; ${opencodeGoModel.providerId} goes with the Harness pi`,
  CONFIGURATION_INVALID: 'A Claude Code model id is letters, digits, dots, underscores and dashes',
  HARNESS_MODEL_UNSUPPORTED:
    `${opencodeGo} runs only the model ${opencodeGoModel.modelId}, on the Harness pi, for ${opencodeGoModel.roles.join(', ')}; ` +
    'the triager keeps the model of the release',
  HARNESS_THINKING_LEVEL_UNSUPPORTED: `${opencodeGoModel.modelId} accepts only the thinkingLevel ${opencodeGoModel.thinkingLevels.join(', ')}`,
};
// `factory login` writes this file and no other, so the worker reads what the login wrote.
const credentialFileMessage = (model: { provider: string }) =>
  model.provider === opencodeGoModel.providerId
    ? `A role on ${opencodeGoModel.providerId} reads ${opencodeGoCredentialFile}, the file factory login --provider ${opencodeGoModel.providerId} writes`
    : `A role on Claude Code reads ${claudeCodeCredentialFile}, the file factory login writes`;
type ModelIssue = { path: (string | number)[]; code: string; message: string };
const modelIssue = (path: (string | number)[], code: string, message: string): ModelIssue => ({ path, code, message });
const isProfileName = (value: unknown): value is string => profileName.safeParse(value).success;
/** The issues of one name a role cites: not a name, or the name of no declared Profile. Never what was written. */
function referenceIssues(role: ModelRole, path: (string | number)[], name: unknown, profiles: Record<string, unknown>): ModelIssue[] {
  if (!isProfileName(name))
    return [
      modelIssue(path, 'MODEL_REFERENCE_INVALID', `models.${role} names a Model profile of modelProfiles: a name of letters, digits, underscores and dashes`),
    ];
  if (!Object.hasOwn(profiles, name))
    return [modelIssue(path, 'MODEL_PROFILE_UNKNOWN', `models.${role} names a Model profile that modelProfiles does not declare`)];
  return [];
}
/**
 * What `models.<role>` may hold: the name of a Profile, or a list of exactly one name (the same behavior). A list of alternatives is
 * refused until the role runs one, so no alternative is accepted and then ignored. Returns the one name, or the issues.
 */
function roleReference(role: ModelRole, written: unknown, profiles: Record<string, unknown>): { name: string } | { issues: ModelIssue[] } {
  const path: (string | number)[] = ['models', role];
  if (!Array.isArray(written)) {
    const issues =
      typeof written === 'object' && written !== null
        ? [
            modelIssue(
              path,
              'MODEL_REFERENCE_INVALID',
              `models.${role} names a Profile of modelProfiles: the model fields and overrides are not written in the role; declare a Profile and name it`,
            ),
          ]
        : referenceIssues(role, path, written, profiles);
    return issues.length === 0 ? { name: written as string } : { issues };
  }
  if (written.length === 0) return { issues: [modelIssue(path, 'MODEL_QUEUE_EMPTY', `models.${role} names at least one Model profile`)] };
  const issues = written.flatMap((name, index) => referenceIssues(role, [...path, index], name, profiles));
  if (issues.length > 0) return { issues };
  if (new Set(written).size !== written.length) return { issues: [modelIssue(path, 'MODEL_QUEUE_DUPLICATE', `models.${role} names each Model profile once`)] };
  if (written.length > 1)
    return {
      issues: [modelIssue(path, 'MODEL_QUEUE_UNSUPPORTED', `models.${role} runs one Model profile: alternatives are not supported yet, name a single Profile`)],
    };
  return { name: written[0] as string };
}
/** What a role runs: its Profile's fields and name, at the reasoning level the role defaults to when the Profile declares none. */
const roleModel = (role: ModelRole, name: string, profiles: Record<string, ModelProfileConfiguration>): ConfiguredRoleModel => {
  const profile = profiles[name]!;
  return {
    ...profile,
    ...(explicitThinkingLevelRoles.includes(role) ? { thinkingLevel: profile.thinkingLevel ?? defaultWorkerThinkingLevel } : {}),
    modelProfile: name,
  };
};
/** What the `models` block holds against the Profiles: the model each configured role runs, or every issue with the role and path. */
function resolveModels(
  written: z.infer<typeof modelsBlock>,
  profiles: Record<string, ModelProfileConfiguration>,
): { models: Partial<Record<ModelRole, ConfiguredRoleModel>>; issues: ModelIssue[] } {
  const models: Partial<Record<ModelRole, ConfiguredRoleModel>> = {};
  const issues: ModelIssue[] = [];
  for (const role of modelRoles) {
    // An absent `retro` is the Retro turned off, decided with the `retro` block; every other role is required.
    if (written[role] === undefined) {
      if (role !== 'retro') issues.push(modelIssue(['models', role], 'CONFIGURATION_INVALID', `models.${role} names a Model profile of modelProfiles`));
      continue;
    }
    const reference = roleReference(role, written[role], profiles);
    if ('issues' in reference) {
      issues.push(...reference.issues);
      continue;
    }
    const model = roleModel(role, reference.name, profiles);
    // A Pi model the release does not run is accepted here and refused by the composition.
    const refusal = harnessConfigurationRefusal(model, role);
    if (refusal) {
      const reason = refusalReason(refusal.code, model);
      issues.push(modelIssue(['models', role], refusal.code, `models.${role}, the Profile ${reference.name}, field ${refusal.field}: ${reason}`));
      continue;
    }
    models[role] = model;
  }
  return { models, issues };
}
/** The message of a Harness refusal; the credential file one names the file the Profile cites. */
function refusalReason(code: keyof typeof harnessRefusalMessages | 'HARNESS_CREDENTIAL_FILE', configured: Parameters<typeof credentialFileMessage>[0]): string {
  return code === 'HARNESS_CREDENTIAL_FILE' ? credentialFileMessage(configured) : harnessRefusalMessages[code];
}
/** The Profiles no role names: they take the refusals that do not depend on a role, at the field they name. */
function unusedProfileIssues(written: z.infer<typeof modelsBlock>, profiles: Record<string, ModelProfileConfiguration>): ModelIssue[] {
  const used = new Set(modelRoles.flatMap(role => [written[role]].flat().filter(isProfileName)));
  return Object.entries(profiles).flatMap(([name, profile]) => {
    const refusal = used.has(name) ? null : harnessConfigurationRefusal(profile);
    if (!refusal) return [];
    return [modelIssue(['modelProfiles', name, refusal.field], refusal.code, refusalReason(refusal.code, profile))];
  });
}
const definitionSchema = z
  .strictObject({
    schemaVersion: z.literal(factoryDefinitionSchemaVersion),
    // The Model profiles by name, each with the fields of a model; `models` names the one each role runs.
    modelProfiles: z.record(profileName, modelProfile),
    models: modelsBlock,
    repositories: z.array(repository).refine(values => new Set(values.map(value => value.repository.toLowerCase())).size === values.length),
    dependencyRepositories: z
      .array(dependencyRepository)
      .default([])
      .refine(values => new Set(values.map(value => value.repository.toLowerCase())).size === values.length),
    ticketSources: z.array(z.discriminatedUnion('tracker', [githubSource, jiraSource])),
    mcpServers: z.array(mcpServer).default([]).refine(byId, 'Each MCP server id is registered once'),
    mcpProfiles: z.array(mcpProfile).default([]).refine(byId, 'Each MCP Profile id is registered once'),
    triager: triager.prefault({}),
    /** Off when absent: without the block nothing changes, and no command registers a Retro. */
    retro: retroSettings.optional(),
  })
  .refine(exclusive, exclusiveIssue)
  .superRefine(sourceIssues)
  .superRefine(oneTrackerIssues)
  .superRefine((value, context) => {
    const profileNames = Object.keys(value.modelProfiles);
    if (!unique(profileNames.map(name => name.toLowerCase())))
      context.addIssue({
        code: 'custom',
        path: ['modelProfiles'],
        message: 'Each Model profile has its own name, whatever the case',
        params: { code: 'MODEL_PROFILE_DUPLICATE', explained: true },
      });
    const { issues } = resolveModels(value.models, value.modelProfiles);
    // The Retrospector is configured only by an installation that turned the Retro on: without the block, no `models.retro` is required.
    if (value.retro && value.models.retro === undefined)
      context.addIssue({
        code: 'custom',
        path: ['models', 'retro'],
        message: 'The `retro` block requires `models.retro`, the Model profile of the Retrospector.',
      });
    for (const issue of [...issues, ...unusedProfileIssues(value.models, value.modelProfiles)])
      context.addIssue({ code: 'custom', path: issue.path, message: issue.message, params: { code: issue.code, explained: true } });
    value.ticketSources.forEach((source, index) => {
      if (!source.triage) return;
      // The fifth role of the source, ready-for-agent: the Card's admission label, or the one of the issue's repository.
      const admission =
        source.tracker === 'jira'
          ? [source.label]
          : value.repositories.filter(item => item.repository.toLowerCase() === source.repository.toLowerCase()).map(item => item.label);
      if (!unique([...Object.values(source.triage), ...admission].map(label => label.toLowerCase())))
        context.addIssue({ code: 'custom', path: ['ticketSources', index, 'triage'], message: 'Each triage role of a source has its own label' });
    });
    const servers = new Set(value.mcpServers.map(item => item.id));
    value.mcpProfiles.forEach((profile, index) => {
      if (!servers.has(profile.server))
        context.addIssue({ code: 'custom', path: ['mcpProfiles', index, 'server'], message: 'An MCP Profile selects tools of a registered server' });
    });
    const profiles = new Set(value.mcpProfiles.map(item => item.id));
    const activated = (ids: string[], path: (string | number)[]) =>
      ids.forEach((id, index) => {
        if (!profiles.has(id)) context.addIssue({ code: 'custom', path: [...path, index], message: 'Only a registered MCP Profile is activated' });
      });
    activated(value.triager.mcpProfiles, ['triager', 'mcpProfiles']);
    value.repositories.forEach((repository, index) => activated(repository.mcpProfiles, ['repositories', index, 'mcpProfiles']));
  })
  .transform(({ schemaVersion: _schemaVersion, models: written, ...definition }) => ({
    ...definition,
    // The model each role runs, with the name of the Profile it came from: validated above, so every configured role resolves.
    models: resolveModels(written, definition.modelProfiles).models as Record<'builder' | 'standards' | 'spec' | 'triager', ConfiguredRoleModel> & {
      retro?: ConfiguredRoleModel;
    },
  }));
export type TicketSourceConfiguration = z.infer<typeof githubSource> | z.infer<typeof jiraSource>;
export type TriagerConfiguration = z.infer<typeof triager>;
export type RetroConfiguration = z.infer<typeof retroSettings>;
export type McpServerConfiguration = z.infer<typeof mcpServer>;
export type McpProfileConfiguration = z.infer<typeof mcpProfile>;

/** A top-level field of the parsed YAML, before any schema (undefined when the document is not an object or lacks it). */
const fieldOf = (input: unknown, key: string): unknown =>
  input && typeof input === 'object' && key in input ? (input as Record<string, unknown>)[key] : undefined;

/**
 * The `credentials/` file config.yaml declares as the alerts webhook, read without validating the rest of the document: `factory alert`
 * runs when that same document is the reason the controller is down. Anything else (no block, another path shape, a value that is not a
 * string) declares no webhook, and the alert reports only why it could not be sent.
 */
export function declaredWebhookFile(document: unknown): string | undefined {
  const file = fieldOf(fieldOf(document, 'alerts'), 'webhookFile');
  return typeof file === 'string' && credentialPath.test(file) ? file : undefined;
}

/** The blocks that moved out of a version 3 or 4 config.yaml; `modelProfiles` is new, so there is nothing of it to move. */
const movedBlocks = factoryDefinitionBlocks.filter(block => block !== 'modelProfiles');
const factoryDefinitionMove = `Move ${movedBlocks.slice(0, -1).join(', ')} and ${movedBlocks.at(-1)} to factory.yaml, with schemaVersion: ${factoryDefinitionSchemaVersion}, declare each role's model as a Profile of modelProfiles that models names (see the installation guide), and declare schemaVersion: ${configurationSchemaVersion} in config.yaml.`;
/** Why config.yaml's version is refused, or nothing when it is the one read: version 3 and 4 say what to move, any other is refused as such. */
function installationVersionErrors(version: unknown) {
  const code = 'CONFIGURATION_SCHEMA_VERSION_NOT_5';
  // Version 3 differs from 4 by `operators`; dropping it silently would leave the operator believing only those accounts command.
  if (version === 3)
    return [
      {
        code,
        path: 'schemaVersion',
        message: `Remove operators. ${factoryDefinitionMove} On GitHub, developers are recognized by their association with the repository (OWNER, MEMBER or COLLABORATOR).`,
      },
    ];
  if (version === 4) return [{ code, path: 'schemaVersion', message: factoryDefinitionMove }];
  return version === configurationSchemaVersion ? [] : [{ code, path: 'schemaVersion' }];
}
const factoryDefinitionMigration =
  'Version 1 repeats the model fields in every role of models. Declare each combination once in modelProfiles (provider, model, harness, thinkingLevel and credentialFile, by a name of your choice), ' +
  'make every role of models name one of them, and declare schemaVersion: 2. See the migration in the installation guide.';
const definitionVersionErrors = (version: unknown): ConfigurationError[] => {
  const code = 'FACTORY_DEFINITION_SCHEMA_VERSION_NOT_2';
  if (version === factoryDefinitionSchemaVersion) return [];
  return [{ code, path: 'schemaVersion', ...(version === 1 ? { message: factoryDefinitionMigration } : {}) }];
};

/** The issues of a document, each by its code and dotted path, never with the offending value; a Harness refusal with its fixed reason. */
const schemaErrors = (error: z.ZodError) =>
  error.issues.map(issue => ({
    code:
      issue.code === 'custom' && typeof issue.params?.['code'] === 'string'
        ? (issue.params['code'] as string)
        : (invalidName(issue) ?? aboveMaximum(issue) ?? 'CONFIGURATION_INVALID'),
    // The path of a refused name is the map's own: the name may be a secret that was written there.
    path: (invalidName(issue) ? issue.path.slice(0, -1) : issue.path).join('.'),
    ...(issue.code === 'custom' && issue.params?.['explained'] === true ? { message: issue.message } : {}),
  }));

type ConfigurationError = { code: string; path: string; message?: string };
type Parsed<T> = { valid: true; effective: T } | { valid: false; errors: ConfigurationError[] };
/**
 * One file against its schema: a wrong schema version is refused as such, in place of the other issues; a block of the other file is
 * refused at its key, naming the file it belongs in, and the rest is still validated.
 */
function parseFile<T>(
  schema: z.ZodType<T>,
  input: unknown,
  versionErrors: (version: unknown) => ConfigurationError[],
  foreign: { blocks: readonly string[]; file: string },
): Parsed<T> {
  const version = versionErrors(fieldOf(input, 'schemaVersion'));
  if (version.length) return { valid: false, errors: version };
  const misplaced = foreign.blocks.filter(key => fieldOf(input, key) !== undefined);
  const own = misplaced.length ? Object.fromEntries(Object.entries(input as object).filter(([key]) => !misplaced.includes(key))) : input;
  const parsed = schema.safeParse(own);
  const errors = [
    ...misplaced.map(key => ({ code: 'CONFIGURATION_BLOCK_MISPLACED', path: key, message: `${key} belongs in ${foreign.file}.` })),
    ...(parsed.success ? [] : schemaErrors(parsed.error)),
  ];
  return parsed.success && errors.length === 0 ? { valid: true, effective: parsed.data } : { valid: false, errors };
}

/** The refusal of a name of `modelProfiles` that is not a name: the issue's path ends with that name. */
const invalidName = (issue: z.core.$ZodIssue) => (issue.code === 'invalid_key' && issue.path[0] === 'modelProfiles' ? 'MODEL_PROFILE_NAME_INVALID' : undefined);
/** The refusal of a budget adjustment above its maximum, by the budget the value belongs to. */
const aboveMaximumCodes: Record<string, string> = { builderBudget: 'BUILDER_BUDGET_ABOVE_MAXIMUM', reviewerBudget: 'REVIEWER_BUDGET_ABOVE_MAXIMUM' };
const aboveMaximum = (issue: z.core.$ZodIssue) =>
  issue.code === 'too_big' ? issue.path.map(key => aboveMaximumCodes[String(key)]).find(code => code !== undefined) : undefined;

/** The text of config.yaml or factory.yaml as a document. Throws on anything but plain YAML: a syntax error or warning, a duplicate key, an alias. */
export function configurationDocument(text: string): unknown {
  const document = parseDocument(text, { uniqueKeys: true });
  if (document.errors.length || document.warnings.length) throw new Error('Invalid YAML');
  return document.toJS({ maxAliasCount: 0 });
}

/**
 * The Retro period against the retention of the Work details: `everyDays` stays at least 1 (the schema's own rule) AND below the
 * installation's `retentionDays`, so a Retro never hands over a Work the retention already erased. The retention is declared by
 * config.yaml and the period by factory.yaml, so only a reading of both decides it, whichever file the definition came from.
 */
export function retroRetentionErrors(retro: RetroConfiguration | undefined, retentionDays: number): ConfigurationError[] {
  if (!retro || retro.everyDays < retentionDays) return [];
  return [
    {
      code: 'RETRO_EVERY_DAYS_ABOVE_RETENTION',
      path: 'retro.everyDays',
      message: `everyDays must be smaller than retentionDays (${retentionDays}), the retention of the Work details.`,
    },
  ];
}

/** config.yaml against its schema: the Installation configuration, with the `sandboxes` list still unvalidated, or every error, never both. */
export const parseInstallationConfiguration = (input: unknown) =>
  parseFile(installationSchema, input, installationVersionErrors, { blocks: factoryDefinitionBlocks, file: 'factory.yaml' });
/** factory.yaml against its schema, without its schemaVersion: the Factory definition, or every error, never both. */
export const parseFactoryDefinition = (input: unknown) =>
  parseFile(definitionSchema, input, definitionVersionErrors, { blocks: installationBlocks, file: 'config.yaml' });
export type InstallationConfiguration = z.infer<typeof installationSchema>;
export type FactoryDefinition = z.infer<typeof definitionSchema>;
