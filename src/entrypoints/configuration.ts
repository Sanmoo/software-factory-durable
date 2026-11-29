import { lstat, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseDocument } from 'yaml';
import { z } from 'zod';
import {
  createInvestigationHostProbe,
  createSandbox,
  type HostToolProbe,
  type InvestigationHostProbe,
  type InvestigationPrerequisite,
  type LambdaServiceFactory,
} from '../sandbox/index.js';
import { builderBudgetMaximumFactor, builderBudgetV1, defaultWorkerThinkingLevel, workerThinkingLevels, type Diagnostic } from '../contracts/index.js';
import { dashboardSchema } from './dashboard-configuration.js';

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

const text = z
  .string()
  .trim()
  .min(1)
  .max(256)
  .refine(
    value =>
      // Jira ticket 01: Atlassian API tokens (ATATT…) join the refused shapes.
      !/(?:gh[pousr]_|github_pat_|sk-[a-zA-Z0-9]|ATATT[a-zA-Z0-9]|-----BEGIN.*PRIVATE KEY)/.test(value),
    'Secret values are forbidden',
  );
const positive = z.number().int().positive().safe();
const login = text.regex(/^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,37}[a-zA-Z0-9])?$/);
const credentialFile = text.regex(/^credentials\/[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$/);
// #48: `thinkingLevel` is the role's reasoning level; absent, the role runs at the release default (the maximum). There is no `off`.
const model = z.strictObject({
  provider: text,
  model: text,
  credentialFile: credentialFile.optional(),
  thinkingLevel: z.enum(workerThinkingLevels).optional(),
});
const repository = z.strictObject({
  repository: text.regex(/^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/),
  base: text.refine(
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
  ),
  installationId: positive,
  workflows: z.boolean(),
  label: text.default('ready-for-agent'),
  correctionLimit: z.number().int().nonnegative().safe().default(3),
  recoveryLimit: z.number().int().nonnegative().safe().default(3),
  timeoutSeconds: positive.optional(),
  // Ticket 48: per-repository adjustment of the Builder budget of one Execution (release values 150 requests, 300 tool calls, 60 minutes per
  // model request). Each value from 1 up to 2x the release value; above it the whole configuration is refused (BUILDER_BUDGET_ABOVE_MAXIMUM).
  builderBudget: z
    .strictObject({
      requests: z
        .number()
        .int()
        .positive()
        .max(builderBudgetV1.requests * builderBudgetMaximumFactor)
        .optional(),
      toolCalls: z
        .number()
        .int()
        .positive()
        .max(builderBudgetV1.toolCalls * builderBudgetMaximumFactor)
        .optional(),
      requestTimeoutMinutes: z
        .number()
        .int()
        .positive()
        .max(builderBudgetV1.requestTimeoutMinutes * builderBudgetMaximumFactor)
        .optional(),
    })
    .optional(),
});
// Readable ONLY for native dependency reads (spec §4.2): never a Ticket origin, never executable, no base/label/limits.
const dependencyRepository = z.strictObject({
  repository: text.regex(/^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/),
  installationId: positive,
});
/**
 * The one config.yaml schema version this release reads, declared in the release manifest (metadata.formats.configuration) and
 * compared by `upgrade rollback`.
 */
export const configurationSchemaVersion = 3;
type Common = { repositories: { repository: string }[]; dependencyRepositories: { repository: string }[] };
const exclusive = (value: Common) =>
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
const unique = (values: string[]) => new Set(values).size === values.length;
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
const githubSource = z.strictObject({
  tracker: z.literal('github'),
  repository: repository.shape.repository,
  discover: z.boolean(),
  triage: triageLabels(text).optional(),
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
  routes: z
    .array(z.strictObject({ componentId: numericId, repository: repository.shape.repository }))
    .min(1)
    .refine(values => new Set(values.map(value => value.componentId)).size === values.length, 'Each componentId routes once'),
  // Spec §3.2: the operator's indication for a custom or ambiguous link type, by link type ID (`inward`: the inwardIssue neighbour blocks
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
/** The `triager` role: configured like the others, with the reasoning level made explicit (default: the maximum; there is no `off`). */
const triagerModel = model.extend({ thinkingLevel: z.enum(workerThinkingLevels).default(defaultWorkerThinkingLevel) });
const identifier = text.regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/);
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
/** The installation `triager` block: Triage capacity, the budget of one Triage request and the Investigation Environment limits. */
const triager = z.strictObject({
  capacity: positive.default(1),
  investigationMinutes: positive.default(15),
  attempts: positive.default(2),
  environment: z.strictObject({ memoryGiB: positive.default(2), processes: positive.default(512), commandSeconds: positive.default(120) }).prefault({}),
  /** The active MCP Profiles, for every Triage of the installation. */
  mcpProfiles: z.array(identifier).default([]).refine(unique, 'Each MCP Profile is activated once'),
});
const schema = z
  .strictObject({
    schemaVersion: z.literal(configurationSchemaVersion),
    // Login, or {login, id}: the pinned immutable GitHub user id (comments then match by id only; spec §11.3 authorized operator).
    operators: z
      .array(z.union([login, z.strictObject({ login, id: positive })]))
      .refine(values => new Set(values.map(value => (typeof value === 'string' ? value : value.login).toLowerCase())).size === values.length)
      .refine(values => {
        const ids = values.flatMap(value => (typeof value === 'string' ? [] : [value.id]));
        return new Set(ids).size === ids.length;
      }),
    models: z.strictObject({ builder: model, standards: model, spec: model, triager: triagerModel }),
    githubApp: z.strictObject({
      appId: positive,
      privateKeyFile: credentialFile,
    }),
    sandbox: z.unknown(),
    repositories: z.array(repository).refine(values => new Set(values.map(value => value.repository.toLowerCase())).size === values.length),
    dependencyRepositories: z
      .array(dependencyRepository)
      .default([])
      .refine(values => new Set(values.map(value => value.repository.toLowerCase())).size === values.length),
    concurrency: positive.default(1),
    pollingSeconds: positive.default(60),
    retentionDays: positive.default(30),
  dashboard: dashboardSchema,
ticketSources: z.array(z.discriminatedUnion('tracker', [githubSource, jiraSource])),
    mcpServers: z.array(mcpServer).default([]).refine(byId, 'Each MCP server id is registered once'),
    mcpProfiles: z.array(mcpProfile).default([]).refine(byId, 'Each MCP Profile id is registered once'),
    triager: triager.prefault({}),
  })
  .refine(exclusive, exclusiveIssue)
  .superRefine(sourceIssues)
  .superRefine(oneTrackerIssues)
  .superRefine((value, context) => {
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
    value.triager.mcpProfiles.forEach((id, index) => {
      if (!profiles.has(id))
        context.addIssue({ code: 'custom', path: ['triager', 'mcpProfiles', index], message: 'Only a registered MCP Profile is activated' });
    });
  });
export type TicketSourceConfiguration = z.infer<typeof githubSource> | z.infer<typeof jiraSource>;
export type TriagerConfiguration = z.infer<typeof triager>;
export type McpServerConfiguration = z.infer<typeof mcpServer>;
export type McpProfileConfiguration = z.infer<typeof mcpProfile>;

/** A top-level field of the parsed YAML, before any schema (undefined when the document is not an object or lacks it). */
const fieldOf = (input: unknown, key: string): unknown =>
  input && typeof input === 'object' && key in input ? (input as Record<string, unknown>)[key] : undefined;

/** Why a document is refused. Schemas 1 and 2 no longer exist: any version but the one read is refused as such, and nothing else of it is reported. */
function configurationErrors(input: unknown, error: z.ZodError) {
  if (fieldOf(input, 'schemaVersion') !== configurationSchemaVersion) return [{ code: 'CONFIGURATION_SCHEMA_VERSION_NOT_3', path: 'schemaVersion' }];
  return error.issues.map(issue => ({
    code: issue.code === 'too_big' && issue.path.includes('builderBudget') ? 'BUILDER_BUDGET_ABOVE_MAXIMUM' : 'CONFIGURATION_INVALID',
    path: issue.path.join('.'),
  }));
}

/** `guestAssets`: the pin of a verified release (trusted composition data), never read from the YAML. */
/** `triageHost`: what the Host lacks to triage; the real PATH and user systemd by default, a double in tests. */
/** `lambdaService` (v2 ticket 02): how a Lambda installation's AWS account is reached; the `aws` CLI by default, a double in tests.
 * `lambdaHostTool`: whether a host tool of the Lambda channel can be run; the real PATH by default, a double in tests. */
export async function readConfiguration(
  root: string,
  guestAssets?: { directory: string; manifestSha256: string },
  {
    lambdaService,
    lambdaHostTool,
    triageHost,
  }: { lambdaService?: LambdaServiceFactory; lambdaHostTool?: HostToolProbe; triageHost?: InvestigationHostProbe } = {},
) {
  const sandboxOf = () =>
    createSandbox({
      root,
      ...(guestAssets ? { guestAssets } : {}),
      ...(lambdaService ? { lambdaService } : {}),
      ...(lambdaHostTool ? { lambdaHostTool } : {}),
    });
  let input: unknown;
  try {
    const configPath = join(root, 'config.yaml');
    const info = await lstat(configPath);
    if (!info.isFile() || info.isSymbolicLink()) throw new Error('Configuration must be a regular file');
    const document = parseDocument(await readFile(configPath, 'utf8'), { uniqueKeys: true });
    if (document.errors.length || document.warnings.length) throw new Error('Invalid YAML');
    input = document.toJS({ maxAliasCount: 0 });
  } catch {
    // Parser diagnostics can contain the offending scalar (including a secret).
    const sandbox = await sandboxOf().validate(undefined);
    return {
      configuration: { valid: false as const, errors: [{ code: 'CONFIGURATION_UNREADABLE', path: 'config.yaml' }] },
      checks: sandbox.checks,
      versions: sandbox.versions,
    };
  }
  const parsed = schema.safeParse(input);
  // V2-30: the sandbox adapter compares the installation's Builder concurrency with its own capacity (unknown when the rest is invalid).
  const sandbox = await sandboxOf().validate(fieldOf(input, 'sandbox'), parsed.success ? { concurrency: parsed.data.concurrency } : {});
  const validatedSandbox = sandbox.configuration;
  if (!parsed.success || !validatedSandbox.valid) {
    return {
      checks: sandbox.checks,
      versions: sandbox.versions,
      configuration: {
        valid: false as const,
        errors: [...(parsed.success ? [] : configurationErrors(input, parsed.error)), ...(!validatedSandbox.valid ? validatedSandbox.errors : [])],
      },
    };
  }
  const effective = parsed.data;
  // A `triage` block only turns on where the Host can run the Investigation Environment; the diagnostic says what is missing.
  const triage = await triageAvailability(effective.ticketSources.filter(source => source.triage).length, triageHost ?? createInvestigationHostProbe());
  return {
    checks: [...sandbox.checks, ...triageDiagnostics(triage)],
    versions: sandbox.versions,
    configuration: {
      valid: true as const,
      effective: { ...effective, sandbox: validatedSandbox.effective, recoveryBackoffSeconds: [5, 15, 45], triage },
    },
  };
}
