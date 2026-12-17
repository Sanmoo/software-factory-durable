import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { until } from '../runner/budget.js';
import { createGitHubAccess, type GhPort } from '../../src/platform/github/index.js';
import {
  openControl,
  type AdapterExecutionPorts,
  type ListView,
  type FactoryDefinitionPort,
  type PollingClock,
  type RetroPorts,
  type RetroSettings,
  type TriagePorts,
  type WorkView,
} from '../../src/control/index.js';
import {
  composeProductionAccess,
  composeProductionExecution,
  composeRuntimeInventory,
  type JiraSiteAccess,
} from '../../src/entrypoints/controller/composition.js';
import type { TicketSourceConfiguration } from '../../src/entrypoints/configuration.js';
import type { JiraTransport } from '../../src/issue-tracker/index.js';
import { productionProfile } from '../../src/entrypoints/release.js';
import { retroRepositoryOutputs } from '../../src/entrypoints/configuration.js';
import type { LambdaServiceFactory, BootWorkerLauncher, SandboxAdapter } from '../../src/sandbox/index.js';
import { manualClock } from '../control/doubles.js';
import { accountClock, accountImageWait, lambdaAccountFake } from '../sandbox/lambda-service-fake.js';
import { guestFake, lambdaGuestFake, lambdaGuestHost, testGuestAgentSource, type FakeGuestHost } from '../sandbox/lambda-guest-fake.js';
import { manualObservationTimer } from '../sandbox/lambda-observation-timer.js';
import { daytonaAccountFake } from '../sandbox/daytona-service-fake.js';
import { daytonaGuestFake, daytonaGuestHost } from '../sandbox/daytona-guest-fake.js';
import { lizardAccountFake, lizardPlan, settleLizardBuild } from '../sandbox/lizard-service-fake.js';
import { lizardGuestFake, lizardGuestHost } from '../sandbox/lizard-guest-fake.js';
import { githubWorld, issue, worldScope, type ChecksWorld, type WorldIssue } from './github-world-fixture.js';

/** What a scenario registers to run when it ends: a `node:test` context, or the world of an E2E scenario. */
type Cleanup = { after(fn: () => Promise<void> | void): void };

// The composed Lambda scenarios share ONE setup: an owner run of the PRODUCTION composition with the Lambda adapter selected, over the
// in-memory AWS account (`lambda-service-fake.ts`), the in-process guest behind the channel seam (`lambda-guest-fake.ts`) and the gh world
// fixture. Real: Control, Pi Durable, SQLite, the Lambda adapter, the Workers facade and the Builder credentials. Substituted: the AWS
// account, the guest and the WORKER PROCESS (agent SDK + model), which each scenario scripts through the launcher it passes.
// No AWS call, no ssh/websocat, no VM, no model. Dublê não comprova fronteira substituída.
export const tip = 'b'.repeat(40);
export const remoteUrl = 'https://github.com/acme/project.git';
export const observationIntervalSeconds = 20;
const pullRequestRule = { type: 'pull_request', ruleset_id: 1, ruleset_source_type: 'Repository', ruleset_source: 'acme/project' };
const model = { provider: productionProfile.model.providerId, model: productionProfile.model.modelId };
const repository = { ...worldScope, correctionLimit: 3, recoveryLimit: 3 };
/** What a scenario changes in the configured repository: its correction limit, its cost ceiling, its Execution timeout, its stacked pull requests. */
export type RepositoryChange = { correctionLimit?: number; costLimitUsd?: number; timeoutSeconds?: number; stackedPullRequests?: boolean };
export const effective = {
  models: { builder: model, standards: model, spec: model },
  repositories: [repository],
  dependencyRepositories: [],
  ticketSources: [{ tracker: 'github' as const, repository: repository.repository, discover: true }],
  triage: { status: 'off' as const },
  sandboxes: [
    {
      adapter: 'lambda',
      concurrency: 1,
      configuration: { adapter: 'lambda', schemaVersion: 1, awsProfile: 'factory', installation: 'acme', observationIntervalSeconds },
    },
  ],
};

type WorldInput = { body: string; labels?: WorldIssue['labels']; checks?: Partial<ChecksWorld> };

/** The world of one Ticket (#3) on a protected `main` at `tip`, the in-memory account, its guests and the manual watch of the boots. */
export async function lambdaWorld(t: Cleanup, input: WorldInput) {
  const ticket = await ticketWorld(t, input);
  const fake = lambdaAccountFake();
  const guests = lambdaGuestFake(fake);
  const clock = accountClock(fake);
  const watch = manualObservationTimer(milliseconds => {
    fake.account.clock.now += milliseconds;
  });
  /** What the composition is given: the fixture's Lambda entry and what stands under the adapter, with the scenario's worker launch. */
  const composition = (launcher: BootWorkerLauncher, service?: LambdaServiceFactory) => ({
    sandboxes: effective.sandboxes,
    lambda: lambdaParts({ service: service ?? fake.service, guests, clock, watch }, launcher),
  });
  return { ...ticket, fake, guests, clock, watch, composition };
}

/** What stands under the Lambda adapter of a world, with the scenario's worker launch. */
const lambdaParts = (
  under: {
    service: LambdaServiceFactory;
    guests: ReturnType<typeof guestFake>;
    clock: ReturnType<typeof accountClock>;
    watch: ReturnType<typeof manualObservationTimer>;
  },
  launcher: BootWorkerLauncher,
) => ({
  service: under.service,
  transport: under.guests.transport,
  clock: under.clock,
  imageWait: accountImageWait(under.clock),
  workerLauncher: launcher,
  observationTimer: under.watch.timer,
  agent: testGuestAgentSource,
});

/** The `daytona` entry of the installation's `sandboxes`, with one Slot. */
const daytonaEntry = {
  adapter: 'daytona',
  concurrency: 1,
  configuration: { adapter: 'daytona', schemaVersion: 1, installation: 'acme', apiKeyFile: 'credentials/daytona-api-key', observationIntervalSeconds },
};

/**
 * The in-memory Daytona organization of a world (on `clock` when given, the time of another account) with the Environment contract met
 * in every image, and the key file of its profile under the installation `root`.
 */
async function daytonaOrganization(root: string, clock?: { now: number }) {
  const met = { exitCode: 0, output: JSON.stringify({ contract: 'met', root: '/', items: [{ id: 'git', status: 'ok' }] }) };
  const fake = daytonaAccountFake({ commands: { '/opt/factory/factory-agent': met }, ...(clock ? { clock } : {}) });
  await mkdir(join(root, 'credentials'), { recursive: true, mode: 0o700 });
  await writeFile(join(root, 'credentials', 'daytona-api-key'), 'dtn_' + 'test-key', { mode: 0o600 });
  return fake;
}

/** What stands under the Daytona adapter of a world, with the scenario's worker launch. */
const daytonaParts = (
  fake: ReturnType<typeof daytonaAccountFake>,
  under: { guests: ReturnType<typeof guestFake>; watch: ReturnType<typeof manualObservationTimer> },
  launcher: BootWorkerLauncher,
) => {
  const clock = { now: () => fake.account.clock.now, sleep: async (milliseconds: number) => fake.advance(milliseconds / 1000) };
  return {
    service: fake.service,
    transport: under.guests.transport,
    clock,
    imageWait: { intervalSeconds: 10, buildTimeoutSeconds: 1800, ...clock },
    workerLauncher: launcher,
    observationTimer: under.watch.timer,
    agent: testGuestAgentSource,
  };
};

/** The `lizard` entry of the installation's `sandboxes`, with one Slot. */
const lizardEntry = {
  adapter: 'lizard',
  concurrency: 1,
  configuration: {
    adapter: 'lizard',
    schemaVersion: 1,
    installation: 'acme',
    apiKeyFile: 'credentials/lizard-api-key',
    projectId: 'proj_acme',
    region: 'us-east-1',
    size: 'small',
    observationIntervalSeconds,
  },
};

/**
 * The in-memory Lizard account of a world (on `clock` when given, the time of another account) with the Environment contract met inside the
 * snapshot's rootfs, and the key file of its profile under the installation `root`. The Pro plan: a build, a verification and a boot
 * Sandbox live at the same time.
 */
async function lizardOrganization(root: string, clock?: { now: number }) {
  const met = { exitCode: 0, stdout: JSON.stringify({ contract: 'met', root: '/', items: [{ id: 'git', status: 'ok' }] }) };
  const fake = lizardAccountFake({ plan: lizardPlan('pro'), commands: { chroot: met }, ...(clock ? { clock } : {}) });
  await mkdir(join(root, 'credentials'), { recursive: true, mode: 0o700 });
  await writeFile(join(root, 'credentials', 'lizard-api-key'), ['liz', 'test-key'].join('_'), { mode: 0o600 });
  return fake;
}

/** What stands under the Lizard adapter of a world, with the scenario's worker launch: its clock also finishes the build of a snapshot. */
const lizardParts = (
  fake: ReturnType<typeof lizardAccountFake>,
  under: { guests: ReturnType<typeof guestFake>; watch: ReturnType<typeof manualObservationTimer> },
  launcher: BootWorkerLauncher,
) => {
  const clock = {
    now: () => fake.account.clock.now,
    sleep: async (milliseconds: number) => {
      fake.advance(milliseconds / 1000);
      settleLizardBuild(fake);
      // The account's clock is injected, so a wait also yields to the event loop: what the host writes meanwhile lands.
      await new Promise(resolve => setImmediate(resolve));
    },
  };
  return {
    service: fake.service,
    transport: under.guests.transport,
    clock,
    imageWait: { intervalSeconds: 10, buildTimeoutSeconds: 1800, snapshotTimeoutSeconds: 1800, ...clock },
    workerLauncher: launcher,
    observationTimer: under.watch.timer,
    agent: testGuestAgentSource,
  };
};

/** The boot durations a scenario gives the entry of the adapter under test (the rest of the profile stays the fixture's). */
type ProfileDurations = { maxBootSeconds?: number; rotationMarginSeconds?: number };

/**
 * The same world with the installation's one Sandbox adapter the `lizard` one: the in-memory Lizard account, the key file of its profile,
 * the guests behind the hostnames of the published bridge port and the manual watch of the boots. `profile` changes the boot durations of
 * the entry.
 */
export async function lizardWorld(t: Cleanup, input: WorldInput, profile: ProfileDurations = {}) {
  const ticket = await ticketWorld(t, input);
  const fake = await lizardOrganization(ticket.world.root);
  const guests = lizardGuestFake(fake);
  const clock = {
    now: () => fake.account.clock.now,
    sleep: async (milliseconds: number) => {
      fake.advance(milliseconds / 1000);
      settleLizardBuild(fake);
      await new Promise(resolve => setImmediate(resolve));
    },
  };
  const watch = manualObservationTimer(milliseconds => {
    fake.advance(milliseconds / 1000);
    settleLizardBuild(fake);
  });
  const composition = (launcher: BootWorkerLauncher) => ({
    sandboxes: [{ ...lizardEntry, configuration: { ...lizardEntry.configuration, ...profile } }],
    lizard: lizardParts(fake, { guests, watch }, launcher),
  });
  return { ...ticket, fake, guests, clock, watch, composition };
}

/**
 * The same world with the installation's one Sandbox adapter the `daytona` one: the in-memory Daytona organization, the key file of its
 * profile, the guests behind the preview URLs and the manual watch of the boots. `profile` changes the boot durations of the entry.
 */
export async function daytonaWorld(t: Cleanup, input: WorldInput, profile: ProfileDurations = {}) {
  const ticket = await ticketWorld(t, input);
  const fake = await daytonaOrganization(ticket.world.root);
  const guests = daytonaGuestFake(fake);
  const clock = { now: () => fake.account.clock.now, sleep: async (milliseconds: number) => fake.advance(milliseconds / 1000) };
  const watch = manualObservationTimer(milliseconds => fake.advance(milliseconds / 1000));
  const composition = (launcher: BootWorkerLauncher) => ({
    sandboxes: [{ ...daytonaEntry, configuration: { ...daytonaEntry.configuration, ...profile } }],
    daytona: daytonaParts(fake, { guests, watch }, launcher),
  });
  return { ...ticket, fake, guests, clock, watch, composition };
}

/**
 * The world of an installation that combines the adapters named, one Slot each and in that order: the in-memory AWS account, Daytona
 * organization and, when it is among them, Lizard account on ONE account time, and one guest world (the same `origin`, the same commands)
 * whether a boot runs on a MicroVM, on a Daytona Sandbox or on a Lizard Sandbox. `fake` is the AWS account, as in `lambdaWorld`; `daytona`
 * and `lizard`, those accounts.
 */
export async function combinedWorld(t: Cleanup, input: WorldInput, options: { adapters?: readonly SandboxAdapter[] } = {}) {
  const adapters = options.adapters ?? ['lambda', 'daytona'];
  const ticket = await ticketWorld(t, input);
  const fake = lambdaAccountFake();
  const daytona = await daytonaOrganization(ticket.world.root, fake.account.clock);
  const lizard = adapters.includes('lizard') ? await lizardOrganization(ticket.world.root, fake.account.clock) : undefined;
  const hosts = [lambdaGuestHost(fake), daytonaGuestHost(daytona), ...(lizard ? [lizardGuestHost(lizard)] : [])];
  const guests = guestFake(anyGuestHost(hosts));
  const clock = accountClock(fake);
  const watch = manualObservationTimer(milliseconds => {
    fake.account.clock.now += milliseconds;
    if (lizard) settleLizardBuild(lizard);
  });
  const entry = { lambda: effective.sandboxes[0] as (typeof effective.sandboxes)[number], daytona: daytonaEntry, lizard: lizardEntry };
  const composition = (launcher: BootWorkerLauncher, service?: LambdaServiceFactory) => ({
    sandboxes: adapters.map(adapter => entry[adapter]),
    ...(adapters.includes('lambda') ? { lambda: lambdaParts({ service: service ?? fake.service, guests, clock, watch }, launcher) } : {}),
    ...(adapters.includes('daytona') ? { daytona: daytonaParts(daytona, { guests, watch }, launcher) } : {}),
    ...(lizard ? { lizard: lizardParts(lizard, { guests, watch }, launcher) } : {}),
  });
  return { ...ticket, fake, daytona, ...(lizard ? { lizard } : {}), guests, clock, watch, composition };
}

/** The guest hosts of the accounts as one: each endpoint belongs to the host that knows its machine. All run on the same account time. */
function anyGuestHost(hosts: readonly FakeGuestHost[]): FakeGuestHost {
  const hostOf = (endpoint: string) => hosts.find(host => host.machine(endpoint)) ?? hosts[0]!;
  return {
    machine: endpoint => hosts.find(host => host.machine(endpoint))?.machine(endpoint) ?? null,
    alive: id => hosts.some(host => host.alive(id)),
    admits: target => hostOf(target.endpoint).admits(target),
    now: () => hosts[0]!.now(),
    settle() {
      for (const host of hosts) host.settle();
    },
  };
}

/** The GitHub side of the world: one Ticket (#3) on a protected `main` at `tip`, and how a guest's push or `ls-remote` reaches it. */
async function ticketWorld(t: Cleanup, input: WorldInput) {
  const world = await githubWorld(
    t,
    {
      issues: [issue(3, { title: 'Factory smoke', body: input.body, ...(input.labels ? { labels: input.labels } : {}) })],
      pulls: [],
      refs: {},
      rulesets: { 1: { enforcement: 'active', current_user_can_bypass: 'never' } },
      comments: [],
      checks: {
        branches: { main: { sha: tip, protected: true, protection: { enabled: false, required_status_checks: { enforcement_level: 'off', contexts: [] } } } },
        rules: { main: [pullRequestRule] },
        checkRuns: {},
        statuses: {},
        compare: {},
        ...input.checks,
      },
    },
    'world',
    { inProcess: true },
  );
  const gh = world.gh!;
  const github = createGitHubAccess({ root: world.root, gh, appId: 1, privateKeyFile: 'credentials/app.pem' });
  /** What a push of the loss marker holder does on `origin`: the ref appears in the gh world Control reads (await `pushes` before reading). */
  const pushes: Promise<void>[] = [];
  const markerPush = (ref: string, sha: string) => {
    pushes.push(
      world.update(state => {
        state.factoryRefs = { ...state.factoryRefs, [ref]: sha };
      }),
    );
  };
  /** What a push of a branch does on `origin`: the branch moves in the gh world Control reads, before the push answers. */
  const advance = (branch: string, sha: string) =>
    world.update(state => {
      (state.refs ??= {})[branch] = sha;
    });
  /** `ls-remote` from the guest answers what the gh world holds for the branch at that instant. */
  const branchTip = async (branch: string) => {
    let sha: string | null = null;
    await world.update(state => {
      sha = state.refs?.[branch] ?? null;
    });
    return sha;
  };
  return { world, gh, github, pushes, markerPush, branchTip, advance };
}

/** What a world's composition hands the production composition: its `sandboxes` list and what stands under each configured adapter. */
type WorldComposition = {
  sandboxes: readonly object[];
  lambda?: Parameters<typeof composeRuntimeInventory>[0]['lambda'];
  daytona?: Parameters<typeof composeRuntimeInventory>[0]['daytona'];
  lizard?: Parameters<typeof composeRuntimeInventory>[0]['lizard'];
};

/**
 * Composes the production execution over `lambdaWorld` with the scenario's worker launcher and runs Control on it. `settle` polls the Work
 * until `predicate` holds, moving the poller's manual clock; with `jumpCalendar` set it also jumps the calendar a persisted recovery wait
 * runs on (never slept).
 */
export async function runComposedControl(
  t: Cleanup,
  lambda: Pick<Awaited<ReturnType<typeof lambdaWorld>>, 'world' | 'github'> & {
    composition(launcher: BootWorkerLauncher, service?: LambdaServiceFactory): WorldComposition;
  },
  input: {
    launcher: BootWorkerLauncher;
    service?: LambdaServiceFactory;
    describe: (value: WorkView | undefined) => unknown;
    /** The installation's Ticket sources, and the Jira sites' transport when one of them is Jira; the GitHub source by default. */
    sources?: { ticketSources: TicketSourceConfiguration[]; jira?: (site: JiraSiteAccess) => JiraTransport };
    /** The directory of the Control storage of a stopped run, which this run reopens (a restart); a new one by default. */
    storage?: string;
    /** The installation's Slots; the fixture's configuration otherwise. */
    concurrency?: number;
    /** What composes a Triager attempt: Triage is on for the sources with a `triage` block; off by default. */
    triage?: TriagePorts;
    /** The `retro` block of the Factory definition: off by default. */
    retro?: RetroSettings;
    /** What investigates a Retro: absent, a registered Retro stays `investigating` and nothing is launched. */
    retroInvestigation?: RetroPorts;
    /** The `models.builder` entry; the release's Pi profile by default. */
    builder?: { provider: string; model: string; harness?: 'pi' | 'claude-code'; credentialFile?: string };
    /** The `models.standards` and `models.spec` entry; the release's Pi profile by default. */
    reviewers?: { provider: string; model: string; harness?: 'pi' | 'claude-code'; credentialFile?: string };
    /** What the configured repository changes from the fixture's: its correction limit, its Execution timeout. */
    repository?: RepositoryChange;
    /** The local monotonic clock of the Executions (their timeout, the clock of each boot); the real one by default. */
    executionClock?: PollingClock;
    /** The Factory definition of a repository the controller follows; none by default. */
    definition?: FactoryDefinitionPort;
    /** The runtime inventory the production composition takes at start, over this world's accounts; `'empty'` otherwise. */
    inventory?: boolean;
  },
) {
  const { world, github } = lambda;
  const { sandboxes, ...adapters } = lambda.composition(input.launcher, input.service);
  const configured = {
    ...effective,
    sandboxes: (sandboxes as typeof effective.sandboxes).map(item => ({ ...item, concurrency: input.concurrency ?? item.concurrency })),
    repositories: [{ ...repository, ...input.repository }],
    ticketSources: input.sources?.ticketSources ?? effective.ticketSources,
    triage: input.triage ? ({ status: 'on' } as const) : effective.triage,
    ...(input.retro ? { retro: input.retro } : {}),
    models: {
      ...effective.models,
      builder: input.builder ?? effective.models.builder,
      ...(input.reviewers ? { standards: input.reviewers, spec: input.reviewers } : {}),
    },
  };
  const accounts = {
    ...(adapters.lambda ? { lambda: adapters.lambda } : {}),
    ...(adapters.daytona ? { daytona: adapters.daytona } : {}),
    ...(adapters.lizard ? { lizard: adapters.lizard } : {}),
  };
  const composed = await composeProductionExecution({ root: world.root, effective: configured, github, ...accounts });
  if (composed.status !== 'composed') throw new Error(`not composed: ${JSON.stringify(composed)}`);
  const { ports } = composed;
  // The controller start's inventory, taken by the production composition (`composeRuntimeInventory`) over this world's accounts.
  const inventory = input.inventory
    ? (await composeRuntimeInventory({ root: world.root, effective: configured, ...accounts })).runtimeInventory
    : ('empty' as const);
  const dir = input.storage ?? (await mkdtemp(join(tmpdir(), 'factory-lambda-')));
  const time = manualClock();
  const session = { jumpCalendar: false, calendar: 0 };
  // What Control is opened with, returned as it is: a world whose Factory definition applies another one hands these very objects to its
  // definition port, so the application replaces the definition in force with the world's own composition.
  const execution: AdapterExecutionPorts = {
    ...ports,
    calendar: { now: () => Date.now() + session.calendar },
    ...(input.executionClock ? { clock: input.executionClock } : {}),
  };
  const access = composeProductionAccess({ github, effective: configured, ...(input.sources?.jira ? { jira: { transport: input.sources.jira } } : {}) });
  const control = await openControl({
    storagePath: join(dir, 'control.sqlite'),
    dataRoot: join(world.root, 'data'),
    // The composed journeys and the scenarios prove no power cut: no fsync per commit, as the flow tests of Control (flow-storage.ts).
    durability: 'process-loss',
    runtimeInventory: inventory,
    execution,
    access,
    polling: { intervalSeconds: 60, clock: time.clock },
    ...(input.triage ? { triage: input.triage } : {}),
    ...(input.retro
      ? {
          retro: {
            settings: input.retro,
            repositories: [repository.repository],
            repositoryOutputs: retroRepositoryOutputs({ triage: configured.triage, ticketSources: configured.ticketSources }),
          },
        }
      : {}),
    ...(input.retroInvestigation ? { retroInvestigation: input.retroInvestigation } : {}),
    ...(input.definition ? { definition: input.definition } : {}),
  });
  const stop = new AbortController();
  const running = control.run(stop.signal);
  // `after` hooks run in the order they were added: the directory goes only once the controller writing in it has stopped.
  t.after(async () => {
    if (!stop.signal.aborted) {
      stop.abort();
      await running;
    }
    if (!input.storage) await rm(dir, { recursive: true, force: true });
  });
  const work = async () => ((await control.inspect({ kind: 'list' })) as ListView).works[0] as WorkView | undefined;
  let lastSeen = '';
  const settle = (label: string, predicate: (value: WorkView | undefined) => boolean | undefined) =>
    until(
      () => `${label} ${lastSeen}`,
      async () => {
        const value = await work();
        if (predicate(value)) return value!;
        lastSeen = JSON.stringify(input.describe(value));
        if (time.isSleeping()) {
          if (session.jumpCalendar) session.calendar += 60000;
          time.advance();
        }
        return undefined;
      },
      10,
    );
  return { ports, execution, access, triage: input.triage, control, running, stop, time, session, work, settle, storage: dir };
}

/** All the Executions of a Work, the previous ones first. */
export const executionsOf = (value: WorkView | undefined) => [...(value?.previousExecutions ?? []), ...(value?.execution ? [value.execution] : [])];

/** What the Builder's `gh`/`git` do at GitHub with the token of their process environment (the gh world answers in process). */
export async function builderGh(gh: GhPort, token: string, endpoint: string, body: object, method: 'POST' | 'PATCH' = 'POST'): Promise<number> {
  const argv = [
    'api',
    '--hostname',
    'github.com',
    '--method',
    method,
    '--include',
    '-H',
    'Accept: application/vnd.github+json',
    '-H',
    'X-GitHub-Api-Version: 2026-03-10',
    '--input',
    '-',
    '--',
    endpoint,
  ];
  const { stdout } = await gh({ argv, env: { PATH: process.env.PATH ?? '', GH_TOKEN: token }, cwd: '/', input: JSON.stringify(body) });
  return Number(/^HTTP\/[\d.]+ (\d{3})/.exec(stdout)?.[1] ?? 0);
}

/** Every child process the test process creates from now until the test ends: the command of each (`node:child_process` is wrapped). */
export function childProcesses(t: TestContext): string[] {
  // The default import is the module's mutable exports object; syncing carries each wrapper to the named imports of every module.
  const exports = childProcess as unknown as Record<string, (...args: unknown[]) => unknown>;
  const created: string[] = [];
  const names = ['spawn', 'spawnSync', 'execFile', 'execFileSync', 'exec', 'execSync', 'fork'] as const;
  const originals = names.map(name => exports[name]!);
  names.forEach((name, index) => {
    exports[name] = (...args: unknown[]) => {
      created.push(String(args[0]));
      return originals[index]!(...args);
    };
  });
  syncBuiltinESMExports();
  t.after(() => {
    names.forEach((name, index) => (exports[name] = originals[index]!));
    syncBuiltinESMExports();
  });
  return created;
}
