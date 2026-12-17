import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { access, mkdir, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import type {
  Control,
  ControlStatus,
  FactoryDefinitionInForce,
  ListView,
  QuestionView,
  RefusedTicketView,
  RetroPorts,
  RetrosView,
  RetroSettings,
  RetroSummaryView,
  ShowView,
  TriageDetailView,
  TriagePorts,
} from '../../src/control/index.js';
import { serveDashboard } from '../../src/dashboard/index.js';
import {
  liveFactoryDefinition,
  repositoryFactoryDefinition,
  type FactoryDefinitionComposer,
  type FactoryDefinitionSource,
} from '../../src/entrypoints/factory-definition.js';
import {
  composeFactoryDefinition,
  composeProductionRetro,
  composeProductionTriage,
  type ComposedFactoryDefinition,
} from '../../src/entrypoints/controller/composition.js';
import { definitionComposer, type InstallationEffective } from '../../src/entrypoints/configuration.js';
import { readFactoryDefinitionTip, withFactoryDefinition } from '../../src/entrypoints/controller/factory-definition-tip.js';
import { createJiraHttpTransport } from '../../src/issue-tracker/index.js';
import { executionClock } from '../control/budget-doubles.js';
import { checkRun, crossReferenced, issue, pull, type World, type WorldIssue, type WorldPull } from '../entrypoints/github-world-fixture.js';
import { jiraHttpWorld, jiraOrigin, type HttpCard } from '../entrypoints/jira-http-world.js';
import {
  combinedWorld,
  daytonaWorld,
  effective,
  lambdaWorld,
  lizardWorld,
  remoteUrl,
  runComposedControl,
  tip,
  type RepositoryChange,
} from '../entrypoints/composed-fixture.js';
import { migrated } from '../entrypoints/configuration-migration.fixture.js';
import { inProcessOperator } from '../entrypoints/triage-cli-fixture.js';
import { createInProcessInvestigationEnvironment } from '../sandbox/investigation-in-process.js';
import { createInvestigationClones, investigationEnvironmentRoot, retroOccupantKind } from '../../src/sandbox/index.js';
import { createRepositoryFetchCredentials } from '../../src/platform/github/index.js';
import { pinnedFactoryDirectory } from '../sandbox/lambda-guest-fake.js';
import { lambdaAccountFake } from '../sandbox/lambda-service-fake.js';
import { daytonaAccountFake } from '../sandbox/daytona-service-fake.js';
import { lizardAccountFake } from '../sandbox/lizard-service-fake.js';
import type { SandboxAdapter } from '../../src/sandbox/index.js';
import { sandboxAdapters } from '../../src/sandbox/index.js';
import { incorporatedHead, incorporatedPatchHead, narratedAgents, proposalHead, workflowPatchCommit } from './agents.js';

// The world of one scenario: the production composition in this process with the `lambda` adapter, over the fake AWS account and guest (or,
// when a "Dado" says so, the `daytona` adapter over the fake Daytona organization, the `lizard` one over the fake Lizard account, or the
// adapters combined, one Slot each, and the same guests), the GitHub world answering in memory, the manual polling clock, the manual clock of
// the Executions, and the real CLI talking to the controller over its socket.
// The default world: one configured repository (three corrections, three recoveries, no Execution timeout), `main` protected by a PR rule,
// the App installed, the developer's account recognized by the installation through its association with the repository, no required
// check, two Slots and a Painel with no credential. Its Ticket source asks for Triage, with the default labels and a Triage capacity of 1.
// A "Dado" says only what departs from it.

/** Where a boot's machine lives in an adapter's account, and how that machine dies on its own. */
type AdapterMachines = { ofBoot(boot: string | null): string | undefined; live(): string | undefined; dies(id: string): void };
/** The machine of each boot in the AWS account: a MicroVM carries no boot label, so the live one is the Builder's. */
const lambdaMachines = (fake: ReturnType<typeof lambdaAccountFake>): AdapterMachines => {
  const live = () => fake.account.microvms.find(item => item.state !== 'TERMINATED')?.microvmId;
  return { ofBoot: live, live, dies: id => fake.kill(id) };
};
/** The machine of each boot in the Daytona organization, by the boot label the Factory puts on the Sandbox. */
const daytonaMachines = (fake: ReturnType<typeof daytonaAccountFake>): AdapterMachines => ({
  ofBoot: boot => fake.account.sandboxes.find(item => item.labels['software-factory-boot'] === boot && item.state !== 'destroyed')?.id,
  live: () => fake.account.sandboxes.find(item => item.state !== 'destroyed')?.id,
  dies: fake.deleteFromOutside,
});
/** The machine of each boot in the Lizard project, by the boot label the Factory puts on the Sandbox's metadata. */
const lizardMachines = (fake: ReturnType<typeof lizardAccountFake>): AdapterMachines => ({
  ofBoot: boot => fake.account.sandboxes.find(item => item.metadata['software-factory-boot'] === boot && item.state !== 'deleted')?.id,
  live: () => fake.account.sandboxes.find(item => item.state === 'running')?.id,
  dies: fake.deleteFromOutside,
});

/** Polling cycles the factory may take to fall asleep before a step looks at it: a bound against a factory that never settles. */
export const maxCycles = 200;
const developer = { id: 9, login: 'operator-one', type: 'User' };
/** "Outra pessoa", "uma pessoa de fora do repositório": a GitHub account the factory does not recognize as developer. */
const otherPerson = { id: 77, login: 'someone-else', type: 'User' };
/** The association with the repository GitHub sends with what each person writes: the developer has write access, the other person none. */
const associationOf = { developer: 'COLLABORATOR', 'other person': 'NONE' } as const;
/** The developer's account on the Jira site. */
const jiraDeveloper = 'acc-developer';
/** The tip of `main` after the developer merges another PR. */
const movedBase = '4'.repeat(40);
/** The tip of `main` after the developer merges a PR that changes the Declaração de ambiente. */
const environmentBase = '5'.repeat(40);
const body = 'Add docs/FACTORY_SMOKE.md. Validation: test -f docs/FACTORY_SMOKE.md';
/** The `triage` block of every Ticket source of the world: the default label names. */
export const triageLabels = { needsTriage: 'needs-triage', needsInfo: 'needs-info', readyForHuman: 'ready-for-human', wontfix: 'wontfix' };
/** The installation's `retro` block: the defaults of the configuration, with the environment of the Retrospector. */
const retro: RetroSettings = {
  everyDays: 7,
  environment: { memoryGiB: 2, processes: 512, commandSeconds: 120 },
  repository: true,
  factory: true,
  investigatedWorks: 5,
  tickets: 3,
  investigationMinutes: 60,
  attempts: 2,
};
/** The installation's `triager` block: the defaults of the configuration. */
const triager = { capacity: 1, investigationMinutes: 15, attempts: 2, environment: { memoryGiB: 2, processes: 512, commandSeconds: 120 }, mcpProfiles: [] };
const githubSource = { tracker: 'github' as const, repository: 'acme/project', discover: true, triage: triageLabels };
/** The Card of a scenario whose Ticket is in Jira: its project routes its component to the configured repository. */
const card: HttpCard = { id: '81042', key: 'PAG-42', projectId: '10010', labels: [], components: ['10022'], summary: 'Factory smoke', description: body };
/** A Card of the same project, not done, that blocks the scenario's Card when the scenario says so; it never gets the admission label. */
const blockerCard: HttpCard = { id: '81043', key: 'PAG-43', projectId: card.projectId, labels: [], components: [], summary: 'Blocker' };
const jiraSource = {
  tracker: 'jira' as const,
  siteId: 'site-A',
  url: jiraOrigin,
  email: 'fabrica@example.org',
  tokenFile: 'credentials/jira-token',
  projectId: card.projectId,
  label: 'factory-ready',
  discover: true,
  routes: [{ componentId: '10022', repository: 'acme/project' }],
  linkTypes: [],
  triage: triageLabels,
  retro: { label: 'factory:retro', issueTypeId: '10101' },
};
/** The `models` entry of a role on the Claude Code Harness: every such entry names the file `factory login` writes. */
const claudeCodeBuilder = {
  provider: 'anthropic',
  model: 'claude-sonnet-5-5',
  harness: 'claude-code' as const,
  credentialFile: 'credentials/claude-code.json',
};
/** The number of the scenario's first Ticket, the one a scenario with a single Ticket calls "o Ticket". */
const firstTicket = 3;
/** The number of the first PR of another person: above the Tickets, which share their numbers with the PRs of the repository. */
const firstOtherPull = 40;
const readyForAgent = { id: 55, name: 'ready-for-agent' };
const needsTriage = { id: 56, name: triageLabels.needsTriage };
/** The id of a Ticket's timeline event: each Ticket number has its own block of ids, numbered in the order of its events. */
const timelineEventId = (ticketNumber: number, index: number) => 71000 + 100 * ticketNumber + index;
const pullRequestRule = { type: 'pull_request', ruleset_id: 1, ruleset_source_type: 'Repository', ruleset_source: 'acme/project' };
const requiredChecksRule = (context: string) => ({
  type: 'required_status_checks',
  ruleset_id: 1,
  ruleset_source_type: 'Repository',
  ruleset_source: 'acme/project',
  parameters: { strict_required_status_checks_policy: false, required_status_checks: [{ context }] },
});
export type ListedWork = ListView['works'][number];

/** `factory status` as the CLI prints it, with the Factory definition report the controller adds to the view. */
type StatusShown = ControlStatus & { definition?: { commit: string | null; tip?: { commit: string; errors: { code: string }[] } | { unread: string } } };

/** The repository of the Factory definition, when a "Dado" puts it there: its own branch, on its own App installation. */
const definitionSource: FactoryDefinitionSource = { repository: 'acme/factory-definition', branch: 'factory', installationId: 7 };
/** A valid factory.yaml: the models of the release's profile, no repository of its own (the world's configuration is the factory's). */
const validDefinition = migrated(`schemaVersion: 4
models:
  builder: {provider: openai, model: gpt-6-luna}
  standards: {provider: openai, model: gpt-6-luna}
  spec: {provider: openai, model: gpt-6-luna}
  triager: {provider: openai, model: gpt-6-luna}
repositories: []
ticketSources: []
`).definition;
/** A factory.yaml the validator refuses: no model for any role. */
const invalidDefinition = 'schemaVersion: 1\nmodels: {}\n';
/**
 * A factory.yaml the validator accepts and the composition refuses: the schema lets a Pi model the release does not run through, and no
 * Harness accepts it for the Builder.
 */
const uncomposableDefinition = migrated(`schemaVersion: 4
models:
  builder: {provider: openai, model: other-model}
  standards: {provider: openai, model: gpt-6-luna}
  spec: {provider: openai, model: gpt-6-luna}
  triager: {provider: openai, model: gpt-6-luna}
repositories: []
ticketSources: []
`).definition;
/** What a developer merges on the branch of the Factory definition: a definition the release applies, one the schema refuses, or one the
 * composition refuses. */
export type DefinitionMerge = 'valid' | 'invalid' | 'uncomposable';
/** Each valid merge is a new factory.yaml text (a comment names the sequence): only a new text is a new definition. */
const definitionOf = (merge: DefinitionMerge, sequence: number) =>
  merge === 'valid' ? `# definition ${sequence}\n${validDefinition}` : merge === 'invalid' ? invalidDefinition : uncomposableDefinition;
/** The installation configuration the world's definition is composed over: its own Sandbox adapter, and what a definition never reads. */
const installation = {
  schemaVersion: 5,
  githubApp: { appId: 1, privateKeyFile: 'credentials/github-app.pem' },
  pollingSeconds: 60,
  retentionDays: 30,
  dashboard: { listen: { host: '127.0.0.1', port: 0 } },
  // The fixture names its adapter as text; here it is the adapter the world composes.
  sandboxes: effective.sandboxes.map(entry => ({ ...entry, adapter: entry.adapter as SandboxAdapter })),
} satisfies InstallationEffective;
/** The Host of the world's composition: the Investigation Environment is the scenario's, never the machine's. */
const hostWithoutTriage = async () => [];
/** The commit of the `n`th merge on the definition branch (0: the one the factory starts with). */
const definitionCommit = (n: number) => createHash('sha1').update(`factory definition ${n}`).digest('hex');

/**
 * Instants, live durations and the identities of an evaluation repeated each cycle (a queued Work's dependencies) change without anything
 * happening: two cycles that differ only in them are the same state.
 */
const timeless = (key: string, value: unknown) =>
  key === 'elapsedMs' || key === 'evaluationId' || key === 'attemptId'
    ? undefined
    : typeof value === 'string' && /^\d{4}-\d\d-\d\dT[\d:.]+Z$/.test(value)
      ? 't'
      : value;

/** Takes the machine out of the account's own list: the service no longer answers for it, and nothing records its end. */
const vanishes = <T>(machines: T[], is: (machine: T) => boolean) => {
  const at = machines.findIndex(is);
  if (at >= 0) machines.splice(at, 1);
};

export class FactoryWorld {
  private readonly cleanups: (() => Promise<void> | void)[] = [];
  /** What closes the server of the CLI over the controller socket: a restart runs it before serving the new controller. */
  private readonly socketClosers: (() => Promise<void> | void)[] = [];
  private readonly requiredChecks: string[] = [];
  private tracker: 'github' | 'jira' = 'github';
  private lastCommentId = 72000;
  private lastReviewId = 81000;
  /** The base moved with a change that conflicts with every commit of the Work that did not incorporate it. */
  private conflictingBase = false;
  /** The Declaração de ambiente the developer merged into the base: its commit and hash. */
  environmentChange: { commit: string; sha256: string } | undefined;
  private slots = 2;
  /** The Retro the operator registered last (`factory retro <id>` without an identity reads it). */
  private lastRetro: string | undefined;
  /** The installation's `retro` block, before the factory starts: a step may change it like the repository's configuration. */
  private retroSettings: RetroSettings = { ...retro };
  /** The installation has the Retro turned on (the `retro` block of the Factory definition); off by default. */
  private retroOn = false;
  /** The Impediments of every Work while the Retro of the scenario was still investigating, before it ended. */
  private impedimentsBeforeRetro: string | undefined;
  /** The local upstream the Retro's repository clone is fetched from, created once per world: `main` with one commit of history. */
  private retroUpstreamPath: string | undefined;
  /** The scenario's Card has no component: no route to the repository until one is put on it. */
  private cardWithoutComponent = false;
  /** The scenario's Card is blocked by another Card of the project, not done. */
  private cardBlocked = false;
  /** The installation's Builder runs on the Claude Code Harness instead of the Pi. */
  private claudeCodeBuilder = false;
  /** The installation's Reviewers run on the Claude Code Harness instead of the Pi. */
  private claudeCodeReviewers = false;
  /** The installation's Retrospector runs on the Claude Code Harness instead of the Pi. */
  private claudeCodeRetro = false;
  /** The installation's Sandboxes are on Daytona instead of Lambda. */
  private onDaytona = false;
  /** The installation's one Sandbox adapter is `lizard`, instead of the `lambda` one. */
  private onLizard = false;
  /** The adapters the installation combines, in the order given and one Slot each, instead of the `lambda` one alone. */
  private combined: readonly SandboxAdapter[] = [];
  /** The Lizard API does not answer when the factory starts: its Slots stay closed, and the other adapters go on. */
  private lizardDown = false;
  /** The runtime inventory the controller takes at start over the world's accounts: the production composition's, not an empty one. */
  private inventoryAtStart = false;
  /** What the scenario's repository changes from the default world's: its correction limit, its cost ceiling, its Execution timeout. */
  private readonly repository: RepositoryChange = {};
  /**
   * The cost every narrated activity reports, in dollars of the SDK's catalog estimate: a scenario that watches the ceiling raises it, and
   * a scenario about a ceiling that does not protect the Work makes the sessions carry no cost estimate at all.
   */
  private costPerActivity: number | null = 0.01;
  /**
   * The local monotonic clock of the Executions (their timeout, the clock of each boot, a Reviewer's retry): it runs when a step says time
   * passes, and each polling cycle ends the waits due within it. It holds many waits at once, unlike the polling clock.
   */
  readonly executionClock = executionClock();
  /** The scenario's Tickets named by a letter, with their numbers on GitHub. */
  private readonly tickets = new Map<string, number>();
  /** The numbers of the PRs other people opened in the scenario, in the order they were opened. */
  private readonly otherPulls: number[] = [];
  private started: Awaited<ReturnType<FactoryWorld['start']>> | undefined;
  /** The operator stopped the factory: no polling cycle runs any more. */
  stopped = false;
  /** The user and password of a Painel that requires a credential. */
  private dashboardAuth: { username: string; password: string } | undefined;
  /** The address of the scenario's only Painel server, once the operator first opens it. */
  private dashboardBase: Promise<string> | undefined;
  /** The commits merged on the branch of the Factory definition, the one the factory starts with first; none without its repository. */
  definitionCommits: string[] = [];
  /** The controller runs the CLI answered in this scenario: an applied Factory definition never starts another one. */
  runIds = new Set<string>();

  after(fn: () => Promise<void> | void) {
    this.cleanups.push(fn);
  }

  /** A check the repository requires for the merge, before the factory starts. */
  requireCheck(context: string) {
    if (this.started) throw new Error('o repositório muda antes de a fábrica começar');
    this.requiredChecks.push(context);
  }

  /** The Painel requires a credential: its server starts with a user and a password. */
  requireDashboardCredential() {
    if (this.dashboardBase) throw new Error('o Painel muda antes de o operador abri-lo');
    this.dashboardAuth = { username: 'operador', password: 'correct-horse-battery-staple' };
  }

  /** The Ticket of the scenario is a Card of a Jira site, the installation's only Ticket source, instead of the GitHub issue #3. */
  ticketInJira() {
    if (this.started) throw new Error('a origem do Ticket muda antes de a fábrica começar');
    this.tracker = 'jira';
  }

  /** The scenario's Card has no component, before the factory starts. */
  cardHasNoComponent() {
    if (this.started) throw new Error('o card muda antes de a fábrica começar');
    this.cardWithoutComponent = true;
  }

  /** The scenario's Card is blocked by another Card of the project, not done, before the factory starts. */
  cardIsBlocked() {
    if (this.started) throw new Error('o card muda antes de a fábrica começar');
    this.cardBlocked = true;
  }

  /** The scenario's Ticket is a Card of the Jira site. */
  get inJira() {
    return this.tracker === 'jira';
  }

  /** The installation's Builder runs on the Claude Code Harness, with the credential file `factory login` writes, before the factory starts. */
  builderOnClaudeCode() {
    if (this.started) throw new Error('a instalação muda antes de a fábrica começar');
    this.claudeCodeBuilder = true;
  }

  /** The installation's Reviewers run on the Claude Code Harness, with the credential file `factory login` writes, before the factory starts. */
  reviewersOnClaudeCode() {
    if (this.started) throw new Error('a instalação muda antes de a fábrica começar');
    this.claudeCodeReviewers = true;
  }

  /** The installation's Retro is on and its Retrospector runs on the Claude Code Harness, with the credential file `factory login` writes. */
  retrospectorOnClaudeCode() {
    if (this.started) throw new Error('a instalação muda antes de a fábrica começar');
    this.enableRetro();
    this.claudeCodeRetro = true;
  }

  /** The repository's correction limit, cost ceiling and Execution timeout, before the factory starts. */
  configureRepository(change: RepositoryChange) {
    if (this.started) throw new Error('o repositório muda antes de a fábrica começar');
    Object.assign(this.repository, change);
  }

  /** Changes the installation's `retro` block before the factory starts, as a "Dado" does. */
  configureRetro(change: Partial<RetroSettings>) {
    if (this.started) throw new Error('a Retro muda antes de a fábrica começar');
    this.retroSettings = { ...this.retroSettings, ...change };
  }

  /** What each narrated activity costs, before the factory starts: the prices the providers report are the world's, not a step's. */
  costsEveryActivity(usd: number | null) {
    if (this.started) throw new Error('o custo muda antes de a fábrica começar');
    this.costPerActivity = usd;
  }

  /** The installation's one Sandbox adapter is `daytona`, before the factory starts. */
  sandboxesOnDaytona() {
    if (this.started) throw new Error('a instalação muda antes de a fábrica começar');
    this.onDaytona = true;
  }

  /** The installation's one Sandbox adapter is `lizard`, before the factory starts. */
  sandboxesOnLizard() {
    if (this.started) throw new Error('a instalação muda antes de a fábrica começar');
    this.onLizard = true;
  }

  /** The installation has one Slot on each adapter named, in that order, before the factory starts. */
  combinesAdapters(adapters: readonly SandboxAdapter[] = ['lambda', 'daytona']) {
    if (this.started) throw new Error('a instalação muda antes de a fábrica começar');
    this.combined = adapters;
    this.slots = 1;
  }

  /** The Lizard API does not answer when the factory starts, before it starts. */
  lizardUnavailable() {
    if (this.started) throw new Error('a instalação muda antes de a fábrica começar');
    this.lizardDown = true;
    this.inventoryAtStart = true;
  }

  /** The installation turns the Retro on, before the factory starts. */
  enableRetro() {
    if (this.started) throw new Error('a Retro muda antes de a fábrica começar');
    this.retroOn = true;
  }

  /** The installation's capacity, before the factory starts. */
  singleSlot() {
    if (this.started) throw new Error('a instalação muda antes de a fábrica começar');
    this.slots = 1;
  }

  /** The installation's Factory definition is on a branch of its repository, with a valid factory.yaml, before the factory starts. */
  definitionInRepository() {
    if (this.started) throw new Error('a instalação muda antes de a fábrica começar');
    this.definitionCommits = [definitionCommit(0)];
  }

  /** The developer merges a factory.yaml, valid or not, on the branch of the Factory definition: its tip moves to a new commit. */
  async mergesDefinition(merge: DefinitionMerge) {
    const { world } = await this.factory();
    const sequence = this.definitionCommits.length;
    const commit = definitionCommit(sequence);
    this.definitionCommits.push(commit);
    await world.update(state => {
      (state.refs ??= {})[definitionSource.branch] = commit;
      (state.definitionFiles ??= {})[commit] = definitionOf(merge, sequence);
    });
  }

  /** `factory status`, as the CLI prints it. */
  async status(): Promise<StatusShown> {
    return (await this.printedStatus('json')).view;
  }

  /** `factory status` as the CLI prints it without `--json`: the text the Operator reads, with the view it printed parsed. */
  async statusText(): Promise<{ text: string; view: StatusShown }> {
    return this.printedStatus('text');
  }

  /** `factory status` in the given form, with the view it printed: the text is the same view, printed. */
  private async printedStatus(format: 'json' | 'text'): Promise<{ text: string; view: StatusShown }> {
    const { cli } = await this.factory();
    const result = format === 'json' ? await cli('status') : await cli.text('status');
    if (result.code !== 0) throw new Error(`factory status saiu com ${result.code}: ${result.stderr}`);
    const view = result.json as ControlStatus;
    this.runIds.add(view.controller_run_id);
    return { text: result.stdout, view };
  }

  /** The number of the Ticket `name`; without a name, the scenario's only Ticket, refused when the scenario names its Tickets. */
  ticketNumber(name?: string): number {
    if (name === undefined) {
      if (this.tickets.size > 0) throw new Error('o cenário nomeia os seus Tickets: um passo sem nome não diz qual');
      return firstTicket;
    }
    const number = this.tickets.get(name);
    if (number === undefined) throw new Error(`o cenário não tem o Ticket "${name}"`);
    return number;
  }

  /** A named Ticket on GitHub, not ready for agent, blocked by the Ticket `dependency` when given; it starts the factory if needed. */
  async namedTicket(name: string, dependency?: string) {
    const { world } = await this.factory();
    const number = firstTicket + this.tickets.size;
    this.tickets.set(name, number);
    const blockedBy = dependency === undefined ? [] : [{ number: this.ticketNumber(dependency) }];
    await world.update(state => {
      let found = state.issues.find(item => item.number === number);
      if (!found) state.issues.push((found = issue(number, { title: `Factory smoke ${name}`, body, labels: [] })));
      if (blockedBy.length) found.blocked_by = blockedBy;
    });
  }

  /** The developer links the Ticket `dependency` as a Dependency of the Ticket `name` on GitHub. */
  async linksDependency(name: string, dependency: string) {
    const { world } = await this.factory();
    const [number, blocker] = [this.ticketNumber(name), this.ticketNumber(dependency)];
    await world.update(state => {
      const found = state.issues.find(item => item.number === number)!;
      found.blocked_by = [...(found.blocked_by ?? []), { number: blocker }];
    });
  }

  /** The native stacks of the repository on GitHub, each as its pull requests' numbers from the bottom. */
  async nativeStacks(): Promise<number[][]> {
    const { world } = await this.factory();
    let stacks: number[][] = [];
    await world.update(state => {
      const listed = (state as { stacks?: Record<string, { pull_requests: { number: number }[] }[] | null> }).stacks?.['acme/project'] ?? [];
      stacks = listed.map(stack => stack.pull_requests.map(item => item.number));
    });
    return stacks;
  }

  get running() {
    return this.started !== undefined;
  }

  /** The factory, started on first use with the Ticket #3 not yet ready for agent. */
  async factory() {
    this.started ??= await this.start();
    return this.started;
  }

  /**
   * The world under the adapter of the scenario, with the Builder's live machine in its account (the verification machine of the image has
   * ended by then) and how that machine dies on its own: the MicroVM ends, or the Sandbox is deleted from outside the factory.
   */
  private async sandboxWorld() {
    const input = {
      body,
      labels: [],
      checks: {
        rules: { main: [pullRequestRule, ...this.requiredChecks.map(requiredChecksRule)] },
        checkRuns: { [proposalHead]: [] },
        statuses: { [proposalHead]: [] },
        compare: { [`${tip}...${proposalHead}`]: { status: 'ahead', ahead_by: 1, behind_by: 0 } },
      },
    };
    if (this.onDaytona) {
      const daytona = await daytonaWorld(this, input);
      const { fake } = daytona;
      const machines: Partial<Record<SandboxAdapter, AdapterMachines>> = { daytona: daytonaMachines(fake) };
      return {
        ...daytona,
        liveMachine: () => machines.daytona?.live(),
        machineVanishes: (id: string) => void vanishes(fake.account.sandboxes, item => item.id === id),
        machines,
      };
    }
    if (this.onLizard) {
      const lizard = await lizardWorld(this, input);
      const { fake } = lizard;
      const machines: Partial<Record<SandboxAdapter, AdapterMachines>> = { lizard: lizardMachines(fake) };
      return {
        ...lizard,
        liveMachine: () => machines.lizard?.live(),
        machineVanishes: (id: string) => void vanishes(fake.account.sandboxes, item => item.id === id),
        machines,
      };
    }
    const lambda = this.combined.length > 0 ? await combinedWorld(this, input, { adapters: this.combined }) : await lambdaWorld(this, input);
    const { fake } = lambda;
    // The Lizard API is down when the factory starts: the key it has is refused by nothing answering.
    if (this.lizardDown && 'lizard' in lambda) lambda.lizard.account.reachable = false;
    const machines: Partial<Record<SandboxAdapter, AdapterMachines>> = {};
    if (this.combined.length === 0 || this.combined.includes('lambda')) machines.lambda = lambdaMachines(fake);
    if ('daytona' in lambda) machines.daytona = daytonaMachines(lambda.daytona);
    if ('lizard' in lambda) machines.lizard = lizardMachines(lambda.lizard);
    // The installation's first adapter is the one a scenario that names no adapter means.
    const first = this.combined.length === 0 ? 'lambda' : this.combined[0]!;
    return {
      ...lambda,
      liveMachine: () => machines[first]?.live(),
      machineVanishes: (id: string) => void vanishes(fake.account.microvms, item => item.microvmId === id),
      machines,
    };
  }

  private async start() {
    const sandboxed = await this.sandboxWorld();
    // `origin` accepts the reduced installation token the host mints for each clone.
    sandboxed.guests.world.origins[remoteUrl] = {
      commits: [tip],
      token: token => token.startsWith('synthetic-installation-secret-'),
      tip: sandboxed.branchTip,
      advance: sandboxed.advance,
    };
    const jiraCard = structuredClone(card);
    if (this.cardWithoutComponent) jiraCard.components = [];
    if (this.cardBlocked) jiraCard.blockedBy = [blockerCard.id];
    const jira = jiraHttpWorld([jiraCard, structuredClone(blockerCard)]);
    const inJira = this.tracker === 'jira';
    const agents = narratedAgents({
      root: sandboxed.world.root,
      gh: sandboxed.gh,
      guests: sandboxed.guests,
      updateRefs: change =>
        sandboxed.world.update(state => {
          change((state.refs ??= {}));
          this.follow(state);
        }),
      costPerActivity: () => this.costPerActivity,
    });
    const triage = await this.triagePorts(sandboxed, agents);
    const under = sandboxed.composition(agents.launcher);
    // The composition of the world's definition: filled with the world's own composed objects once the controller is composed, and what
    // the definition port gives Control when a tip is applied. A definition of this world decides only whether this Release composes it.
    const composition: FactoryDefinitionInForce = {};
    const definition = await this.definitionRepository(sandboxed, 'lambda' in under ? under.lambda : undefined, composition);
    /**
     * A controller over the production composition: on a new storage, or on the storage of a stopped one. With the Factory definition in
     * its repository, its start applies the tip of the branch, as `factory run` does, and its `status` names the commit.
     */
    const compose = async (storage?: string) => {
      const watch = await definition?.();
      const run = await runComposedControl(this, sandboxed, {
        launcher: agents.launcher,
        describe: value => value,
        sources: inJira
          ? {
              ticketSources: [jiraSource],
              jira: site => createJiraHttpTransport({ ...site, credential: async () => 'synthetic-jira-token' }, { send: jira.send }),
            }
          : { ticketSources: [githubSource] },
        ...(storage ? { storage } : {}),
        concurrency: this.slots,
        triage,
        ...(this.retroOn ? { retro: this.retroSettings, retroInvestigation: await this.retroPorts(sandboxed, agents) } : {}),
        ...(this.claudeCodeBuilder ? { builder: claudeCodeBuilder } : {}),
        ...(this.claudeCodeReviewers ? { reviewers: claudeCodeBuilder } : {}),
        repository: this.repository,
        executionClock: this.executionClock.clock,
        ...(this.inventoryAtStart ? { inventory: true } : {}),
        ...(watch ? { definition: watch } : {}),
      });
      Object.assign(composition, {
        execution: run.execution,
        access: run.access,
        ...(run.triage ? { triage: run.triage } : {}),
      });
      return { ...run, control: withFactoryDefinition(run.control, watch) };
    };
    const run = await compose();
    this.after(() => {
      // A call still held when the scenario ends is let go, so the Control stops.
      agents.abandonAll();
    });
    this.after(() => this.closeSocket());
    const cli = await this.serve(sandboxed.world.root, run);
    return { ...sandboxed, ...run, agents, cli, jira, jiraCard, compose };
  }

  /**
   * The Retro's ports from the production composition, with the Retrospector narrated and the Investigation Environment the in-process
   * one, whose agent is the narrated Retrospector's call. The clone is the production one, fetched from a local upstream (the third
   * party), and the cost reader is the production one; the world substitutes no mechanism of the Factory but the agent and the
   * environment the testing strategy allows.
   */
  private async retroPorts(
    sandboxed: Pick<Awaited<ReturnType<typeof lambdaWorld>>, 'world' | 'github'>,
    agents: ReturnType<typeof narratedAgents>,
  ): Promise<RetroPorts> {
    const root = sandboxed.world.root;
    const composed = await composeProductionRetro({
      root,
      release: 'release-under-test',
      effective: {
        retro: this.retroSettings,
        models: { builder: effective.models.builder, retro: this.claudeCodeRetro ? claudeCodeBuilder : effective.models.builder },
        repositories: effective.repositories,
      },
      github: sandboxed.github,
    });
    if (composed.status !== 'composed') throw new Error(`a Retro não foi composta: ${JSON.stringify(composed)}`);
    const environmentRoot = investigationEnvironmentRoot(retroOccupantKind, root);
    await mkdir(environmentRoot, { recursive: true, mode: 0o700 });
    const environment = createInProcessInvestigationEnvironment({
      occupantKind: retroOccupantKind,
      root: environmentRoot,
      launch: agents.investigationLaunch,
    });
    const upstream = await this.retroUpstream(root);
    const clones = createInvestigationClones({
      root,
      fetch: createRepositoryFetchCredentials({ github: sandboxed.github, repositories: effective.repositories }),
      remoteUrl: () => `file://${upstream}`,
    });
    return { ...composed.ports, environment, retrospector: agents.retrospector, clones };
  }

  /** The local upstream of the Retro's repository: `main` with one commit, so the clone has the branch and its history. */
  private async retroUpstream(root: string): Promise<string> {
    if (this.retroUpstreamPath) return this.retroUpstreamPath;
    const upstream = join(root, 'retro-upstream');
    await mkdir(upstream, { recursive: true, mode: 0o700 });
    const git = (...args: string[]) =>
      execFileSync('git', args, {
        cwd: upstream,
        encoding: 'utf8',
        env: {
          PATH: '/usr/bin:/bin',
          HOME: upstream,
          GIT_CONFIG_NOSYSTEM: '1',
          GIT_CONFIG_GLOBAL: '/dev/null',
          GIT_AUTHOR_NAME: 'f',
          GIT_AUTHOR_EMAIL: 'f@x',
          GIT_COMMITTER_NAME: 'f',
          GIT_COMMITTER_EMAIL: 'f@x',
        },
      }).trim();
    git('init', '-q', '-b', 'main');
    await writeFile(join(upstream, 'README.md'), '# acme/project\n', { mode: 0o600 });
    git('add', '.');
    git('commit', '-q', '-m', 'initial');
    this.retroUpstreamPath = upstream;
    return upstream;
  }

  /**
   * The Triage ports of the production composition, with the Triager narrated and the in-process Investigation Environment, whose
   * agent is the narrated Triager's call.
   */
  private async triagePorts(
    sandboxed: Pick<Awaited<ReturnType<typeof lambdaWorld>>, 'world' | 'github'>,
    agents: ReturnType<typeof narratedAgents>,
  ): Promise<TriagePorts> {
    const root = sandboxed.world.root;
    const composed = await composeProductionTriage({
      root,
      release: 'release-under-test',
      effective: {
        triage: { status: 'on' },
        triager,
        mcpServers: [],
        mcpProfiles: [],
        models: { triager: effective.models.builder },
        repositories: effective.repositories,
      },
      github: sandboxed.github,
    });
    if (composed.status !== 'composed') throw new Error(`a Triagem não foi composta: ${JSON.stringify(composed)}`);
    const environmentRoot = join(root, 'investigation');
    await mkdir(environmentRoot, { recursive: true, mode: 0o700 });
    const environment = createInProcessInvestigationEnvironment({ root: environmentRoot, launch: agents.investigationLaunch });
    return { ...composed.ports, environment, triager: agents.triager };
  }

  /**
   * With the Factory definition in its repository, the world's GitHub has it on its branch, and each start of the factory reads its tip
   * (what a start of `factory run` does) and composes it with the production composition over its models, as the controller does; without
   * it, nothing. The composed ports are not the world's (its agents are narrated, its Triage is the scenario's): only the refusal decides.
   */
  private async definitionRepository(
    sandboxed: Pick<Awaited<ReturnType<typeof lambdaWorld>>, 'world' | 'github'>,
    lambda: Parameters<typeof composeFactoryDefinition>[0]['lambda'],
    composition: FactoryDefinitionInForce,
  ) {
    if (this.definitionCommits.length === 0) return undefined;
    const [first] = this.definitionCommits;
    await sandboxed.world.update(state => {
      state.repositories = [
        ...(state.repositories ?? [{ name: 'acme/project', id: 3, installation: 2 }]),
        { name: definitionSource.repository, id: 9, installation: 7 },
      ];
      (state.refs ??= {})[definitionSource.branch] = first!;
      (state.definitionFiles ??= {})[first!] = validDefinition;
    });
    const root = sandboxed.world.root;
    const readTip = () => readFactoryDefinitionTip(sandboxed.github, definitionSource);
    // The composer the controller builds: each definition over the installation's configuration, with the Triage it asks of this Host.
    const compose: FactoryDefinitionComposer<ComposedFactoryDefinition> = definitionComposer(installation, hostWithoutTriage, (effective, triage) =>
      composeFactoryDefinition({
        root,
        effective,
        triage,
        github: sandboxed.github,
        release: 'release-under-test',
        ...(lambda ? { lambda } : {}),
      }),
    );
    // Every definition of this world is composed over its own agents and its own Triage: the composition of a tip decides only whether this
    // Release COMPOSES it (what a refused tip reports), and the port gives Control the world's composition, which is what runs.
    const applied: FactoryDefinitionComposer<FactoryDefinitionInForce> = async definition => {
      const result = await compose(definition);
      return result.status === 'composed' ? { status: 'composed', composed: composition } : result;
    };
    return async () =>
      liveFactoryDefinition(
        root,
        (({ report }) => ({ report: { ...report, commit: report.commit! }, composed: composition }))(
          await repositoryFactoryDefinition(root, definitionSource, readTip, false, applied),
        ),
        readTip,
        applied,
      );
  }

  /** The poller's next sleep: the delay it asks for. */
  private async sleeping(): Promise<number> {
    const { time } = await this.factory();
    return time.sleeping();
  }

  private serve(root: string, run: { control: Control }) {
    return inProcessOperator({ after: fn => void this.socketClosers.push(fn) }, { root, control: () => run.control });
  }
  private async closeSocket() {
    for (const close of this.socketClosers.splice(0)) await close();
  }

  /**
   * The operator stops the factory once it sleeps (what it does on its own is done; its agents' calls wait for steps): the controller stops
   * the clean way, as the scenarios narrate it, and its socket closes. `end` is how it ends when a step says it ends otherwise: `uncertain`,
   * with the cessation of an own activity the host did not confirm. The Painel's server stays up.
   */
  async operatorStops(end: 'clean' | 'uncertain' = 'clean') {
    await this.settle();
    const started = await this.factory();
    started.stop.abort();
    const ended = await started.running;
    if (ended.kind !== end) throw new Error(`o controlador não parou do jeito ${end}: ${ended.kind}`);
    await this.closeSocket();
    this.stopped = true;
  }

  /**
   * The operator restarts the factory: it stops, and another controller opens over the same storage and composition. The AWS account, the
   * guests and the GitHub world are the same, and the CLI talks to the new controller over the same socket.
   */
  async operatorRestarts(end: 'clean' | 'uncertain' = 'clean') {
    await this.operatorStops(end);
    const started = await this.factory();
    const run = await started.compose(started.storage);
    Object.assign(started, run, { cli: await this.serve(started.world.root, run) });
    this.stopped = false;
  }

  /**
   * The Execution of the Ticket `name`'s Work (the scenario's only Work without a name) whose start the CLI shows: the Builder works once its
   * Execution's start is confirmed, and its boot runs.
   */
  private startedExecution(name?: string) {
    return this.until(
      () => `a CLI não mostra a Execução do Trabalho${name === undefined ? '' : ` do Ticket "${name}"`} começada`,
      async () => {
        const works = await this.works();
        const work = name === undefined ? works[0] : works.find(item => item.ticket.number === this.ticketNumber(name));
        return work?.execution?.start ? work.execution : undefined;
      },
    );
  }

  /**
   * The Builder's Sandbox dies (of the Ticket `name`'s Work; without a name, the scenario's only Work), each adapter in its own way: the
   * MicroVM ends in the AWS account, the Daytona Sandbox is deleted from the organization, and the Lizard Sandbox disappears as it does at
   * its deadline. The factory learns it by its usual observation. The id of the Execution it ran.
   */
  async sandboxDies(name?: string): Promise<string> {
    const started = await this.factory();
    const execution = await this.startedExecution(name);
    const adapter = (execution.adapter ?? 'lambda') as SandboxAdapter;
    const account = started.machines[adapter];
    const machine = account?.ofBoot(execution.dispatch.boot);
    if (!account || !machine) throw new Error(`nenhum Builder trabalhando num Sandbox vivo do ${adapter}`);
    account.dies(machine);
    // Each live boot's watch observes once: the dead one's among them.
    for (let watching = started.watch.pending(); watching > 0; watching -= 1) await started.watch.expire();
    return execution.executionId;
  }

  /** The branch the checkout of the live Sandbox of the Execution's boot holds, in the account of the adapter it names (null: none). */
  async checkoutBranch(execution: { adapter?: string | undefined; dispatch: { boot: string | null } }): Promise<string | null> {
    const started = await this.factory();
    const machine = started.machines[(execution.adapter ?? 'lambda') as SandboxAdapter]?.ofBoot(execution.dispatch.boot);
    return (machine && started.guests.guestOf(machine)?.repository?.branch) ?? null;
  }

  /** The adapters, in the configuration's order, whose own records mark `environment` removed by the Limpeza. */
  async removedFrom(environment: string): Promise<string[]> {
    const { world } = await this.factory();
    const marked = await Promise.all(
      sandboxAdapters.map(adapter =>
        access(join(world.root, adapter, 'works', environment, 'removal.json')).then(
          () => [adapter],
          () => [],
        ),
      ),
    );
    return marked.flat();
  }

  /**
   * The host loses the Builder's Sandbox without recording its end (of the Ticket `name`'s Work; without a name, the scenario's only Work):
   * the service no longer answers for that machine, so nothing the host observes can say whether its processes are still running. The id of
   * the Execution it ran.
   */
  async sandboxVanishes(name?: string): Promise<string> {
    const started = await this.factory();
    const execution = await this.startedExecution(name);
    const machine = started.liveMachine();
    if (!machine) throw new Error('nenhum Builder trabalhando num Sandbox vivo');
    started.machineVanishes(machine);
    return execution.executionId;
  }

  /** The commit the checkout of the Builder's live Sandbox holds: the one its boot started from, until the Builder commits. */
  async builderCheckout(): Promise<string | null> {
    const { liveMachine, guests } = await this.factory();
    const machine = liveMachine();
    return (machine && guests.guestOf(machine)?.repository?.commit) ?? null;
  }

  /**
   * The persisted wait before a Recovery passes with no step of time: the calendar jumps once past it while the Work waits, never at each
   * polling cycle (after some fifty jumps of a minute the renewal of the credentials behaves otherwise).
   */
  async recoveryWaitPasses() {
    const { session, agents } = await this.factory();
    await this.until(
      () => 'a fábrica não chegou à espera de uma Recuperação',
      async () => {
        // The wait already passed on the real calendar: the factory called the Builder.
        if (agents.waiting().length) return true;
        const wait = (await this.works())[0]?.pendingRecovery?.waitSeconds;
        if (wait === undefined) return undefined;
        session.calendar += wait * 1000;
        return true;
      },
    );
  }

  /** Once the CLI shows the Work's Execution started: its Builder is at work, and the clock of the Execution runs from then. */
  executionStarted() {
    return this.until(
      () => 'a CLI não mostra a Execução do Trabalho começada',
      async () => ((await this.works())[0]?.execution?.start ? true : undefined),
    );
  }

  /** `minutes` pass on the clock of the Executions, once one started; the factory sees it at once, without waiting for a polling cycle. */
  async timePasses(minutes: number) {
    await this.executionStarted();
    this.executionClock.advance(minutes * 60_000);
  }

  /** The next `hour`:00 UTC on the factory's calendar, as an instant. */
  async nextHour(hour: number): Promise<string> {
    const { session } = await this.factory();
    const now = new Date(Date.now() + session.calendar);
    const at = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), hour));
    if (at <= now) at.setUTCDate(at.getUTCDate() + 1);
    return at.toISOString();
  }

  /** The factory's longest wait between two sends of a refused comment (15 minutes) passes once on its calendar, while it waits. */
  async commentWaitPasses() {
    const { session } = await this.factory();
    await this.calendarReaches(new Date(Date.now() + session.calendar + 15 * 60_000).toISOString());
  }

  /** The factory's calendar reaches `instant`: it jumps once, while the factory waits, never with each polling cycle. */
  async calendarReaches(instant: string) {
    const { session } = await this.factory();
    session.calendar += Math.max(0, Date.parse(instant) - (Date.now() + session.calendar)) + 1000;
  }

  /** `factory retros`: every Retro as the CLI lists it, in arrival order. */
  async retros(): Promise<RetroSummaryView[]> {
    const { cli } = await this.factory();
    const result = await cli('retros');
    if (result.code !== 0) throw new Error(`factory retros saiu com ${result.code}: ${result.stderr}`);
    return (result.json as RetrosView).retros;
  }

  /** The latest Retro the CLI lists, once `holds` accepts it; the factory works until then. */
  untilRetro(holds: (retro: RetroSummaryView) => boolean, missing = 'a CLI não mostra a Retro esperada'): Promise<RetroSummaryView> {
    return this.until(
      () => missing,
      async () => {
        const retro = (await this.retros()).at(-1);
        if (retro === undefined || !holds(retro)) return undefined;
        this.lastRetro = retro.retro_id;
        return retro;
      },
    );
  }

  /** `days` pass once on the factory's calendar: the Retro schedule sees the new instant on the next cycle. */
  async daysPass(days: number) {
    const { session } = await this.factory();
    session.calendar += days * 86_400_000;
  }

  /** `minutes` pass once on the factory's calendar: the Retro publication retries see the new instant on the next cycle. */
  async calendarMinutesPass(minutes: number) {
    const { session } = await this.factory();
    session.calendar += minutes * 60_000;
  }

  /**
   * Lets the factory work, a polling cycle at a time, until `probe` sees what the step expects. Work the factory does between cycles (a
   * boot, an agent's launch) is not tied to them, so the bound is a number of cycles, never a point where it looks idle. A stopped factory
   * runs no cycle: `probe` looks once.
   */
  async until<T>(missing: () => string, probe: () => Promise<T | undefined> | T | undefined): Promise<T> {
    if (this.stopped) {
      const value = await probe();
      if (value !== undefined) return value;
      throw new Error(`${missing()} (com a fábrica parada)`);
    }
    for (let cycle = 0; cycle < maxCycles; cycle += 1) {
      const ms = await this.sleeping();
      const value = await probe();
      if (value !== undefined) return value;
      await this.cycle(ms);
    }
    throw new Error(`${missing()} (depois de ${maxCycles} ciclos de polling)`);
  }

  /**
   * One complete polling cycle after everything that happened so far: what "continua" observes after. A stopped factory runs no cycle,
   * so "continua" observes after the stop.
   */
  async fullCycle() {
    if (this.stopped) return;
    await this.cycle(await this.sleeping());
    await this.sleeping();
  }

  /**
   * The poller's sleep of `ms` passes, then the poller wakes. The Executions' clock moves with it only up to its next wait that ends within
   * the cycle (a Reviewer's retry), and not at all while none does: cycles also pass while the factory works between them (an agent's
   * launch), and moving it by whole cycles would run an Execution into its timeout or its boot's end in the middle of a scenario.
   */
  private async cycle(ms: number) {
    const { time } = await this.factory();
    const next = this.executionClock.nextDue() - this.executionClock.now();
    if (next <= ms) this.executionClock.advance(next);
    time.advance();
  }

  /**
   * Lets the factory work until it sleeps: how a scenario ends. Asleep is two cycles in a row that change nothing a step could see, with no
   * Execution on its way to an agent (one that occupies a Slot while no call of it waits for a step).
   */
  async settle() {
    const { agents } = await this.factory();
    let last = '';
    let calm = 0;
    await this.until(
      () => `a fábrica não dormiu; último estado: ${last.slice(0, 2000)}`,
      async () => {
        const works = await this.works();
        const now = await this.snapshot(works);
        calm = now === last ? calm + 1 : 0;
        last = now;
        const working = works.some(work => work.phase.code === 'executing' || work.phase.code === 'reviewing') && agents.waiting().length === 0;
        return calm >= 2 && !working ? true : undefined;
      },
    );
  }

  private async snapshot(works: ListedWork[]) {
    const { agents, world } = await this.factory();
    // A token the factory mints and revokes for each read changes nothing a step could see.
    const writes = (await world.trace()).filter(
      entry => entry.method !== 'GET' && !entry.endpoint.includes('access_tokens') && entry.endpoint !== '/installation/token',
    ).length;
    return JSON.stringify({ works, waiting: agents.waiting(), writes }, timeless);
  }

  /** `factory list`: the Works as the CLI prints them, every page of them. */
  async works(): Promise<ListedWork[]> {
    const { cli } = await this.factory();
    const works: ListedWork[] = [];
    for (let cursor: number | null = 0; cursor !== null;) {
      const result = await cli('list', '--cursor', String(cursor));
      if (result.code !== 0) throw new Error(`factory list saiu com ${result.code}: ${result.stderr}`);
      const view = result.json as ListView;
      works.push(...view.works);
      cursor = view.page.nextCursor;
    }
    return works;
  }

  /** `factory show`: the Work of the Ticket as the CLI shows it, with its Questions. */
  async show(): Promise<Extract<ShowView, { kind: 'work' }>> {
    const { cli } = await this.factory();
    const [work] = await this.works();
    if (!work) throw new Error('a CLI não lista Trabalho');
    const result = await cli('show', work.work_id);
    if (result.code !== 0) throw new Error(`factory show saiu com ${result.code}: ${result.stderr}`);
    return result.json as Extract<ShowView, { kind: 'work' }>;
  }

  /** The latest Question of the Work, once the CLI shows it published. */
  async publishedQuestion(): Promise<QuestionView> {
    return this.until(
      () => 'a CLI não mostra Pergunta publicada',
      async () => (await this.questions()).findLast(question => question.publication.state === 'published'),
    );
  }

  /** The Questions of the Work as the CLI shows them: on `factory show`, or one by one with `factory question` when the view leaves them out. */
  private async questions(): Promise<QuestionView[]> {
    const shown = await this.show();
    if (!shown.omitted?.questions) return shown.questions;
    const { cli } = await this.factory();
    const ids = shown.omitted.nextSteps.flatMap(step => /^factory question (\S+)$/.exec(step)?.[1] ?? []);
    return Promise.all(
      ids.map(async id => {
        const result = await cli('question', id);
        if (result.code !== 0) throw new Error(`factory question saiu com ${result.code}: ${result.stderr}`);
        return (result.json as { question: QuestionView }).question;
      }),
    );
  }

  /** The comments on the Ticket `name` (without a name, the scenario's only Ticket). */
  async ticketComments(name?: string): Promise<string[]> {
    const { world, jira, jiraCard } = await this.factory();
    const number = name === undefined ? firstTicket : this.ticketNumber(name);
    // On a Card, the comments the factory's account wrote.
    if (this.tracker === 'jira') return (jira.comments[jiraCard.id] ?? []).filter(comment => comment.accountId === 'acc-factory').map(comment => comment.text);
    let comments: string[] = [];
    await world.update(state => {
      comments = (state.comments ?? []).filter(comment => comment.issue === number).map(comment => comment.body ?? '');
    });
    return comments;
  }

  /** The comments on the Work's PR, in its conversation on GitHub. */
  async pullRequestComments(): Promise<string[]> {
    const { world } = await this.factory();
    const { number } = await this.pullRequest();
    let comments: string[] = [];
    await world.update(state => {
      comments = (state.comments ?? []).filter(comment => comment.issue === number).map(comment => comment.body ?? '');
    });
    return comments;
  }

  /** A person answers the Question of the Work on the Ticket, with the answer syntax of its Ticket source. */
  async answersOnTicket(text: string, who: 'developer' | 'other person') {
    const { world, jira, jiraCard } = await this.factory();
    const question = await this.publishedQuestion();
    if (this.tracker === 'jira') {
      if (who !== 'developer') throw new Error('só o desenvolvedor responde num Ticket do Jira neste mundo');
      return void jira.write(jiraCard.id, `/factory answer ${question.jira!.ref} ${text}`, jiraDeveloper);
    }
    // One instant for both timestamps, as GitHub reports a comment never edited.
    const at = new Date().toISOString();
    const id = (this.lastCommentId += 1);
    await world.update(state => {
      state.comments = [
        ...(state.comments ?? []),
        {
          id,
          issue: firstTicket,
          body: `/factory answer ${question.questionId} ${text}`,
          user: who === 'developer' ? developer : otherPerson,
          author_association: associationOf[who],
          created_at: at,
          updated_at: at,
        },
      ];
    });
  }

  /** `factory answer`: the operator answers the Question of the Work. */
  async operatorAnswers(text: string) {
    const { cli } = await this.factory();
    const question = await this.publishedQuestion();
    const result = await cli('answer', question.questionId, text);
    if (result.code !== 0) throw new Error(`factory answer saiu com ${result.code}: ${result.stderr}`);
  }

  /** `factory grant`: the operator adds capacity to ONE counter of the Work, or whole dollars to its cost ceiling. */
  async operatorGrants(counter: 'corrections' | 'recoveries' | 'continuations' | 'cost', amount: number) {
    const { cli } = await this.factory();
    const [work] = await this.works();
    if (!work) throw new Error('a CLI não lista Trabalho');
    const result = await cli('grant', work.work_id, `--${counter}`, String(amount));
    if (result.code !== 0) throw new Error(`factory grant saiu com ${result.code}: ${result.stdout}${result.stderr}`);
    if ((result.json as { outcome?: string }).outcome !== 'accepted') throw new Error(`factory grant não aplicou: ${result.stdout}`);
  }

  /**
   * The developer applies the Workflow patch with a commit of theirs, pushed to the branch of the Work's PR: GitHub moves the PR with the
   * branch, records the push in the branch's activity and compares the commit with the factory's head and with the head that incorporates
   * it; `origin` has the commit from then on, so a later boot clones it.
   */
  async developerPushesWorkflowPatch() {
    const { world, guests } = await this.factory();
    await world.update(state => {
      const pull = (state.pulls as WorldPull[]).find(item => item.state === 'open');
      if (!pull) throw new Error('o Trabalho não tem PR aberto');
      const branch = pull.head.ref;
      const before = state.refs?.[branch] ?? pull.head.sha;
      if (!before) throw new Error('a branch do Trabalho não tem head');
      (state.refs ??= {})[branch] = workflowPatchCommit;
      const activity = ((state as { activity?: Record<string, object[]> }).activity ??= {});
      activity[`refs/heads/${branch}`] = [
        { before, after: workflowPatchCommit, activity_type: 'push', timestamp: new Date().toISOString(), actor: { login: developer.login, id: developer.id } },
        ...(activity[`refs/heads/${branch}`] ?? []),
      ];
      const commit = (sha: string, parent: string, message: string, author: { login: string; id: number }) => ({
        sha,
        author,
        commit: { author: { name: author.login }, message },
        parents: [{ sha: parent }],
      });
      const applied = commit(workflowPatchCommit, before, 'Apply the Workflow patch', developer);
      state.checks!.compare![`${before}...${workflowPatchCommit}`] = {
        status: 'ahead',
        ahead_by: 1,
        behind_by: 0,
        total_commits: 1,
        commits: [applied],
        files: [{ filename: '.github/workflows/ci.yml' }],
      };
      state.checks!.compare![`${workflowPatchCommit}...${incorporatedPatchHead}`] = {
        status: 'ahead',
        ahead_by: 1,
        behind_by: 0,
        total_commits: 1,
        commits: [commit(incorporatedPatchHead, workflowPatchCommit, 'Incorporate the Workflow patch', { login: 'factory-app', id: 1 })],
        files: [],
      };
      this.follow(state);
    });
    for (const origin of Object.values(guests.world.origins)) if (!origin.commits.includes(workflowPatchCommit)) origin.commits.push(workflowPatchCommit);
  }

  /** `factory cancel`: the operator cancels the Work. */
  async operatorCancels() {
    const { cli } = await this.factory();
    const [work] = await this.works();
    if (!work) throw new Error('a CLI não lista Trabalho');
    const result = await cli('cancel', work.work_id);
    if (result.code !== 0) throw new Error(`factory cancel saiu com ${result.code}: ${result.stdout}${result.stderr}`);
  }

  /**
   * What GitHub derives from the refs: an open PR follows its branch, conflicts with a base that moved with a conflict unless its head
   * incorporated it, and compares with the base tip.
   */
  private follow(state: World) {
    const base = state.checks!.branches!.main!.sha;
    for (const pull of state.pulls.filter(item => item.state === 'open')) {
      const tip = state.refs?.[pull.head.ref];
      if (tip) pull.head.sha = tip;
      const conflicts = this.conflictingBase && pull.head.sha !== incorporatedHead;
      pull.mergeable = !conflicts;
      state.checks!.compare![`${base}...${pull.head.sha}`] = conflicts
        ? { status: 'diverged', ahead_by: 1, behind_by: 1 }
        : { status: 'ahead', ahead_by: 1, behind_by: 0 };
    }
  }

  /** The GitHub world as it is now. */
  async github() {
    const { world } = await this.factory();
    let state!: { pulls: WorldPull[]; refs?: Record<string, string> };
    await world.update(current => {
      state = structuredClone(current) as typeof state;
    });
    return state;
  }

  /** The Work's PR on GitHub: the only one the world holds. */
  async pullRequest(): Promise<WorldPull> {
    const pulls = (await this.github()).pulls;
    if (pulls.length !== 1) throw new Error(`o GitHub tem ${pulls.length} PRs`);
    return pulls[0]!;
  }

  /** The developer acts on the Ticket `name` on GitHub; the act leaves its event on the Ticket's timeline. */
  private async onTicket(name: string | undefined, event: Record<string, unknown>, act: (ticket: WorldIssue) => void) {
    const { world } = await this.factory();
    const number = this.ticketNumber(name);
    await world.update(state => {
      const ticket = state.issues.find(item => item.number === number)!;
      act(ticket);
      const id = timelineEventId(number, ticket.timeline?.length ?? 0);
      ticket.timeline = [...(ticket.timeline ?? []), { id, ...event, actor: developer, created_at: new Date().toISOString() }];
    });
  }

  async developerMarksReady(name?: string) {
    if (this.tracker === 'jira') {
      if (name !== undefined) throw new Error(`o mundo do Jira tem um só card, sem nome: "${name}"`);
      const { jira, jiraCard } = await this.factory();
      return jira.edit(jiraCard, { labels: [{ add: jiraSource.label }] }, { accountId: jiraDeveloper });
    }
    return this.onTicket(name, { event: 'labeled', label: { name: readyForAgent.name } }, ticket => {
      ticket.labels = [...ticket.labels, readyForAgent];
    });
  }

  /** The developer removes the admission label from the Ticket `name` (or the scenario's only Ticket, or the Card). */
  async developerRemovesLabel(name?: string) {
    if (this.tracker === 'jira') {
      const { jira, jiraCard } = await this.factory();
      return jira.edit(jiraCard, { labels: [{ remove: jiraSource.label }] }, { accountId: jiraDeveloper });
    }
    return this.onTicket(name, { event: 'unlabeled', label: { name: readyForAgent.name } }, ticket => {
      ticket.labels = ticket.labels.filter(label => label.name !== readyForAgent.name);
    });
  }

  /** GitHub refuses every comment the factory posts (a known failure: nothing is created), until it accepts them again. */
  async githubRefusesComments(refused = true) {
    const { world } = await this.factory();
    await world.update(state => {
      if (refused) state.postFault = { status: 403, created: false };
      else delete state.postFault;
    });
  }

  /** Jira refuses every comment the factory posts (a known failure: nothing is created), until it accepts them again. */
  async jiraRefusesComments(refused = true) {
    const { jira } = await this.factory();
    if (refused) jira.commentFault.status = 403;
    else delete jira.commentFault.status;
  }

  /** The developer asks for the Triage of the Ticket `name` (or of the Card): the Ticket source's triage label goes on it. */
  async developerRequestsTriage(name?: string) {
    if (this.tracker === 'jira') {
      if (name !== undefined) throw new Error(`o mundo do Jira tem um só card, sem nome: "${name}"`);
      const { jira, jiraCard } = await this.factory();
      return jira.edit(jiraCard, { labels: [{ add: triageLabels.needsTriage }] }, { accountId: jiraDeveloper });
    }
    return this.onTicket(name, { event: 'labeled', label: { name: needsTriage.name } }, ticket => {
      ticket.labels = [...ticket.labels, needsTriage];
    });
  }

  /** The reference of the Ticket `name` on the CLI. */
  ticketReference(name?: string) {
    return `acme/project#${this.ticketNumber(name)}`;
  }

  /** `factory triage <Ticket>`: the Ticket's latest Triage request as the CLI shows it, or nothing while the CLI knows none. */
  async triageRequest(name?: string): Promise<TriageDetailView['request'] | undefined> {
    return this.triageRequestFor(this.ticketReference(name));
  }

  /** `factory triage <reference>`: the latest Triage request of the Ticket or Card named by its reference, as the CLI shows it. */
  async triageRequestFor(reference: string): Promise<TriageDetailView['request'] | undefined> {
    const { cli } = await this.factory();
    const result = await cli('triage', reference);
    if (result.code === 2 && (result.json as { kind?: string } | undefined)?.kind === 'triage-not-found') return undefined;
    if (result.code !== 0) throw new Error(`factory triage saiu com ${result.code}: ${result.stderr}`);
    return (result.json as TriageDetailView).request;
  }

  /** The Cards the Factory created from Retro Candidates, as the Jira world holds them now (Retro label and the marker in the description). */
  async jiraRetroCards(): Promise<HttpCard[]> {
    const { jira } = await this.factory();
    return jira.cards.filter(
      card => card.labels.includes('factory:retro') && JSON.stringify(card.descriptionDocument ?? '').includes('software-factory:retro-candidate:'),
    );
  }

  /** The Card of the Retro Candidate the scenario published on Jira (the only one). */
  async jiraRetroCard(): Promise<HttpCard | undefined> {
    const [found] = await this.jiraRetroCards();
    return found;
  }

  /** Jira refuses the next Retro Card creations with `status` (a 400 is the required-field refusal: nothing is created). */
  async jiraRefusesCardCreation(status = 400) {
    const { jira } = await this.factory();
    jira.issueFaults.push({ status });
  }

  /** The issues the Factory created from Retro Candidates, as GitHub holds them now (their marker is the first line of the body). */
  async retroIssues(): Promise<WorldIssue[]> {
    const { world } = await this.factory();
    let found: WorldIssue[] = [];
    await world.update(state => {
      found = state.issues.filter(
        item => item.labels.some(label => label.name === 'factory:retro') && /^<!-- software-factory:retro-candidate:[0-9a-f-]+ -->/.test(item.body ?? ''),
      );
    });
    return found;
  }

  /** The issue of the Retro Candidate the scenario published (the only one). */
  async retroIssue(): Promise<WorldIssue | undefined> {
    const [found] = await this.retroIssues();
    return found;
  }

  /** The Ticket reference of the Retro Candidate's issue, for `factory triage`. */
  async retroIssueReference(): Promise<string> {
    const issue = await this.retroIssue();
    if (!issue) throw new Error('o GitHub não tem a issue do Candidato de Retro');
    return `acme/project#${issue.number}`;
  }

  /** GitHub answers the next `times` issue creations with `status`; `created` says whether the issue was created anyway. */
  async githubIssueFault(status: number, created: boolean, times = 1) {
    const { world } = await this.factory();
    await world.update(state => {
      state.issueFaults = [...(state.issueFaults ?? []), ...Array.from({ length: times }, () => ({ status, created }))];
    });
  }

  /** How many POST /issues calls the GitHub world received. */
  async issueCreationAttempts(): Promise<number> {
    const { world } = await this.factory();
    return (await world.trace()).filter(entry => entry.method === 'POST' && entry.endpoint.endsWith('/issues')).length;
  }

  /** `factory triage cancel` for each issue the Retro published, once discovery made its Triage request: the calls end interrupted. */
  async operatorCancelsRetroTriage() {
    await this.until(
      () => 'a CLI não mostra os Pedidos de Triagem das issues do Candidato',
      async () => {
        const issues = await this.retroIssues();
        if (!issues.length) return undefined;
        const requests: (TriageDetailView['request'] | undefined)[] = [];
        for (const issue of issues) requests.push(await this.triageRequestFor(`acme/project#${issue.number}`));
        return requests.every(request => request !== undefined) ? true : undefined;
      },
    );
    for (const issue of await this.retroIssues()) {
      const { cli } = await this.factory();
      const result = await cli('triage', 'cancel', `acme/project#${issue.number}`);
      if (result.code !== 0) throw new Error(`factory triage cancel saiu com ${result.code}: ${result.stdout}${result.stderr}`);
    }
  }

  /** The Impediments of every Work as `factory list` shows them, one entry per Work. */
  private impedimentsSnapshot(works: ListedWork[]) {
    return JSON.stringify(works.map(work => [work.work_id, work.impediments]));
  }

  /** Keeps the Impediments of every Work as they are now, while the Retro still investigates: what its end must leave unchanged. */
  async rememberImpedimentsBeforeRetroEnds(): Promise<void> {
    this.impedimentsBeforeRetro = this.impedimentsSnapshot(await this.works());
  }

  /** Whether no Work gained or lost an Impediment since they were remembered while the Retro investigated. */
  async impedimentsUnchangedSinceRetro(): Promise<{ same: boolean; before: string | undefined; after: string }> {
    const after = this.impedimentsSnapshot(await this.works());
    return { same: after === this.impedimentsBeforeRetro, before: this.impedimentsBeforeRetro, after };
  }

  /** `factory retro run <owner/repo>`: the operator registers the Retro of the repository now; the CLI's receipt. */
  async operatorRunsRetro(repository = 'acme/project'): Promise<{ retro_id: string; state: string }> {
    const { cli } = await this.factory();
    const result = await cli('retro', 'run', repository);
    if (result.code !== 0) throw new Error(`factory retro run saiu com ${result.code}: ${result.stdout}${result.stderr}`);
    const receipt = result.json as { retro_id: string; state: string; works: unknown[] };
    this.lastRetro = receipt.retro_id;
    return receipt;
  }

  /** The commit at the tip of the Retro's clone (the local upstream's `main`): a commit an addressed Work may name. */
  async retroCloneCommit(): Promise<string> {
    await this.factory();
    const upstream = this.retroUpstreamPath;
    if (!upstream) throw new Error('a Retro não foi composta');
    return execFileSync('git', ['rev-parse', 'main'], {
      cwd: upstream,
      encoding: 'utf8',
      env: { PATH: '/usr/bin:/bin', HOME: upstream, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
    }).trim();
  }

  /** `factory retro <id>` once it shows the report: the completion commit leaves the report to be stored right after it. */
  untilRetroReport(id?: string): Promise<RetroSummaryView & { report: string }> {
    return this.until(
      () => 'a CLI não mostra o Relatório da Retro',
      async () => {
        const shown = await this.retroShown(id);
        return shown?.report ? { ...shown, report: shown.report } : undefined;
      },
    );
  }

  /** `factory retro <id>`: the Retro as the CLI shows it (the last one the operator registered or the latest listed, without `id`). */
  async retroShown(id?: string): Promise<RetroSummaryView | undefined> {
    const target = id ?? this.lastRetro ?? (await this.retros()).at(-1)?.retro_id;
    if (target === undefined) return undefined;
    const { cli } = await this.factory();
    const result = await cli('retro', target);
    if (result.code === 2 && (result.json as { kind?: string } | undefined)?.kind === 'retro-not-found') return undefined;
    if (result.code !== 0) throw new Error(`factory retro saiu com ${result.code}: ${result.stderr}`);
    return (result.json as { retro: RetroSummaryView }).retro;
  }

  /** `factory triage cancel <Ticket>`: the operator cancels the Ticket's Triage request. */
  async operatorCancelsTriage(name?: string) {
    const { cli } = await this.factory();
    const result = await cli('triage', 'cancel', this.ticketReference(name));
    if (result.code !== 0) throw new Error(`factory triage cancel saiu com ${result.code}: ${result.stdout}${result.stderr}`);
  }

  /** The labels of the Ticket (or of the Card) as its tracker holds them. */
  async ticketLabels(): Promise<string[]> {
    const { jiraCard } = await this.factory();
    if (this.tracker === 'jira') return [...jiraCard.labels];
    return (await this.ticket()).labels.map(label => label.name);
  }

  /**
   * A PR of another person on GitHub that names the Ticket `name`. With a closing keyword it claims the Ticket; without one it only mentions
   * it. Either way GitHub records the mention on the Ticket's timeline, where it stays whatever becomes of the PR. It is open, or already merged.
   */
  async otherPersonOpensPullRequest(input: { claims: boolean; merged: boolean }, name?: string) {
    const { world } = await this.factory();
    const ticketNumber = this.ticketNumber(name);
    const number = firstOtherPull + this.otherPulls.length;
    this.otherPulls.push(number);
    const at = new Date().toISOString();
    await world.update(state => {
      state.pulls.push(
        pull(number, {
          title: `Change ${number}`,
          body: input.claims ? `Fixes #${ticketNumber}` : `The cause is in #${ticketNumber}`,
          state: input.merged ? 'closed' : 'open',
          merged_at: input.merged ? at : null,
        }),
      );
      const ticket = state.issues.find(item => item.number === ticketNumber)!;
      ticket.timeline = [
        ...(ticket.timeline ?? []),
        { id: timelineEventId(ticketNumber, ticket.timeline?.length ?? 0), ...crossReferenced(number), actor: otherPerson, created_at: at },
      ];
    });
  }

  /** The number of the PR another person opened in the scenario (the first one when several). */
  otherPullRequestNumber(): number {
    const [number] = this.otherPulls;
    if (number === undefined) throw new Error('o cenário não tem PR de outra pessoa');
    return number;
  }

  /** Another person closes their PR without merging it. */
  async otherPersonClosesPullRequest() {
    const { world } = await this.factory();
    const number = this.otherPullRequestNumber();
    await world.update(state => {
      state.pulls.find(item => item.number === number)!.state = 'closed';
    });
  }

  /** `factory status`: the Tickets whose admission it shows refused, with the code and the next step of each. */
  async refusedTickets(): Promise<RefusedTicketView[]> {
    const { cli } = await this.factory();
    const result = await cli('status');
    if (result.code !== 0) throw new Error(`factory status saiu com ${result.code}: ${result.stderr}`);
    return (result.json as ControlStatus).polling.repositories.flatMap(repository => repository.refusals?.tickets ?? []);
  }

  /** The Ticket on GitHub as it is now. */
  async ticket(name?: string): Promise<WorldIssue> {
    const { world } = await this.factory();
    const number = this.ticketNumber(name);
    let found!: WorldIssue;
    await world.update(state => {
      found = structuredClone(state.issues.find(item => item.number === number)!);
    });
    return found;
  }

  /** The components of the Card. */
  async cardComponents(): Promise<string[]> {
    return [...(await this.factory()).jiraCard.components];
  }

  /** The label of the admission and the label of each outcome of a Triage, in the scenario's Ticket source. */
  get outcomeLabels() {
    return {
      'ready-for-agent': this.tracker === 'jira' ? jiraSource.label : readyForAgent.name,
      'needs-info': triageLabels.needsInfo,
      wontfix: triageLabels.wontfix,
    };
  }

  /** The id of the component that routes the Jira project to the configured repository. */
  readonly routedComponent = jiraSource.routes[0]!.componentId;

  /** Closes the Ticket, as completed or as not planned. */
  developerCloses(reason: 'completed' | 'not_planned', name?: string) {
    return this.onTicket(name, { event: 'closed', state_reason: reason }, ticket => {
      ticket.state = 'closed';
      ticket.state_reason = reason;
    });
  }

  developerReopens(name?: string) {
    return this.onTicket(name, { event: 'reopened' }, ticket => {
      ticket.state = 'open';
      ticket.state_reason = 'reopened';
    });
  }

  /** The developer merges the PR of the Ticket `name` (the one whose body closes it); without a name, the world's first PR. */
  async developerMerges(name?: string) {
    const { world } = await this.factory();
    const closes = name === undefined ? undefined : `Closes #${this.ticketNumber(name)}`;
    await world.update(state => {
      const own = closes === undefined ? state.pulls[0]! : state.pulls.find(pull => pull.body?.includes(closes))!;
      own.state = 'closed';
      own.merged_at = new Date().toISOString();
      // GitHub closes, as completed, the Ticket the PR's closing keyword names.
      for (const [, number] of (own.body ?? '').matchAll(/Closes #(\d+)/g)) {
        const ticket = state.issues.find(item => item.number === Number(number));
        if (ticket) Object.assign(ticket, { state: 'closed', state_reason: 'completed' });
      }
    });
  }

  /** The repository's CI reports the check on the current commit of the PR (the proposal's, before a PR exists). */
  async checkReports(name: string, run: Record<string, unknown>) {
    const { world } = await this.factory();
    await world.update(state => {
      const head = state.pulls[0]?.head.sha ?? proposalHead;
      state.checks!.checkRuns![head] = [checkRun(1, name, { head_sha: head, ...run })];
    });
  }

  /** A person submits a review that requests changes on the PR's current commit. */
  async requestsChanges(text: string, who: 'developer' | 'other person') {
    const { world } = await this.factory();
    const id = (this.lastReviewId += 1);
    await world.update(state => {
      const pull = state.pulls[0]!;
      pull.reviews = [
        ...(pull.reviews ?? []),
        {
          id,
          user: who === 'developer' ? developer : otherPerson,
          author_association: associationOf[who],
          state: 'CHANGES_REQUESTED',
          commit_id: pull.head.sha,
          submitted_at: new Date().toISOString(),
          body: text,
          html_url: `https://github.com/acme/project/pull/${pull.number}#pullrequestreview-${id}`,
        },
      ];
    });
  }

  /** The developer writes `text` in a comment of the scenario's GitHub Ticket, before the factory reads it. */
  async developerCommentsOnTicket(text: string) {
    if (this.tracker === 'jira') throw new Error('o comentário do desenvolvedor é num Ticket do GitHub neste mundo');
    const { world } = await this.factory();
    const at = new Date().toISOString();
    const id = (this.lastCommentId += 1);
    await world.update(state => {
      state.comments = [
        ...(state.comments ?? []),
        { id, issue: firstTicket, body: text, user: developer, author_association: associationOf.developer, created_at: at, updated_at: at },
      ];
    });
  }

  /** The developer asks for a Repair with the factory's command, in a comment of the PR's conversation. */
  async requestsRepairOnPullRequest(reason: string) {
    const { world } = await this.factory();
    const at = new Date().toISOString();
    const id = (this.lastCommentId += 1);
    await world.update(state => {
      const number = state.pulls[0]!.number;
      state.comments = [
        ...(state.comments ?? []),
        {
          id,
          issue: number,
          body: `/factory repair ${reason}`,
          user: developer,
          author_association: associationOf.developer,
          created_at: at,
          updated_at: at,
        },
      ];
    });
  }

  /** The developer merges another PR whose change conflicts with the Work's: the base moves. */
  async mergesConflictingPullRequest() {
    const { world } = await this.factory();
    this.conflictingBase = true;
    await world.update(state => {
      state.checks!.branches!.main!.sha = movedBase;
      (state.refs ??= {}).main = movedBase;
      this.follow(state);
    });
  }

  /**
   * The developer merges another PR that changes the Declaração de ambiente: the base moves to a commit whose `.factory/Dockerfile`
   * installs one package more, and that commit can be cloned from `origin`. Returns the commit and the hash of the new declaration.
   */
  async mergesEnvironmentChange() {
    const { world, guests } = await this.factory();
    const dockerfile = 'FROM docker.io/library/eclipse-temurin:25-jdk\nRUN apt-get update && apt-get install -y util-linux\n';
    this.environmentChange = { commit: environmentBase, sha256: pinnedFactoryDirectory({ Dockerfile: dockerfile }).sha256 };
    guests.world.origins[remoteUrl]!.commits.push(environmentBase);
    await world.update(state => {
      state.checks!.branches!.main!.sha = environmentBase;
      (state.refs ??= {}).main = environmentBase;
      ((state.factoryDirectoriesAt ??= {})['acme/project'] ??= {})[environmentBase] = { Dockerfile: dockerfile };
      this.follow(state);
    });
  }

  /**
   * A page of the Painel served over the controller socket of this installation, as the operator's browser gets it: with the credential
   * when the Painel requires one, unless `credential` is false.
   */
  async dashboard(path: string, credential: boolean): Promise<Response> {
    this.dashboardBase ??= this.serveDashboard();
    const auth = credential && this.dashboardAuth;
    const headers: Record<string, string> = auth ? { authorization: `Basic ${Buffer.from(`${auth.username}:${auth.password}`).toString('base64')}` } : {};
    return fetch(`${await this.dashboardBase}${path}`, { headers });
  }

  /** One Painel server for the whole scenario: it keeps the last observation in memory, which a server per page would lose. */
  private async serveDashboard() {
    const { world } = await this.factory();
    const server = serveDashboard({
      endpoint: join(world.root, 'run', 'control.sock'),
      ...(this.dashboardAuth ? { auth: this.dashboardAuth } : {}),
      log: () => {},
      beforeCycle: async () => {},
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    this.after(() => {
      server.close();
      server.closeAllConnections();
    });
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }

  /** Runs every cleanup the scenario registered, the last one first. */
  async end() {
    for (const cleanup of this.cleanups.reverse()) await cleanup();
  }
}
