import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { OwnPullRequestFacts } from '../../src/code-repository/index.js';
import { openControl } from '../../src/control/index.js';
import type {
  AccessDependencies,
  AdapterExecutionPorts,
  Control,
  ControlInput,
  ControlStatus,
  FactoryDefinitionInForce,
  FactoryDefinitionPort,
  ListView,
  ShowView,
  WorkView,
} from '../../src/control/types.js';
import { initialize } from '../../src/control/durable/admission.js';
import { openStore, type Session } from '../../src/control/durable/store.js';
import { deliveryRepository, ownFacts } from './delivery-fixture.js';
import { githubDoubles, lambdaConfiguration, lambdaSandbox, manualClock, scope, writtenContext, type Remote } from './doubles.js';
import { untilHolds } from '../runner/budget.js';

// What the flows of the Factory definition share, and nothing that runs a root: the definition port the Control receives (a definition
// applied at the end of a polling cycle), the Execution boundaries over doubled GitHub (Sandbox host, credentials, Workers) and a harness
// that drives the owner cycle of a real Control with a manual clock.

/** One Factory definition as the operator applies it: the commit and the executable repositories it declares. */
export type Applied = { commit: string; repositories: (typeof scope)[]; dependencyRepositories?: (typeof scope)[] };

/**
 * The Factory definition port the Control receives. `apply` turns the next definition the test publishes into the one in force, as the
 * production Host does at the end of a polling cycle; `fixed` answers for the definition in force and for the commits an Execution holds.
 */
export function definitionDoubles(context: { ports: AdapterExecutionPorts; access: AccessDependencies; repositories: (typeof scope)[] }) {
  const composed = (applied: Applied): FactoryDefinitionInForce => ({
    execution: context.ports,
    access: {
      ...context.access,
      repositories: applied.repositories,
      dependencyRepositories: applied.dependencyRepositories ?? [],
      sources: applied.repositories.map(item => ({ tracker: 'github' as const, repository: item.repository, discover: true })),
    },
  });
  let inForce: Applied = { commit: '1'.repeat(40), repositories: context.repositories };
  let pending: Applied | null = null;
  // Every definition the test applied, and the commits an Execution holds: the composition of an older one stays while its Execution runs.
  const known = new Map<string, Applied>([[inForce.commit, inForce]]);
  const held = new Set<string>();
  const port: FactoryDefinitionPort = {
    commit: () => inForce.commit,
    async apply() {
      if (!pending) return null;
      inForce = pending;
      known.set(inForce.commit, inForce);
      pending = null;
      return { commit: inForce.commit, composed: composed(inForce) };
    },
    hold: commit => void held.add(commit),
    release: commit => void held.delete(commit),
    fixed: commit => {
      const found = commit === inForce.commit || held.has(commit) ? known.get(commit) : undefined;
      return found ? composed(found) : undefined;
    },
  };
  return { port, apply: (applied: Applied) => void (pending = applied) };
}

/**
 * The Execution boundaries of a flow: one Sandbox adapter of `capacity` Slots over the doubled world, a credential issuance per activation
 * and Workers whose Builder `hang` keeps the activation (and the Execution) open until the test releases it. Every call is recorded in
 * `calls` for the assertions of what reached the composition.
 */
export function executionDoubles(world: Remote, options: { capacity?: number; hang?: (() => Promise<void>) | undefined; calls?: string[] }) {
  const calls = options.calls ?? [];
  const activations: { copyOutput: boolean | undefined; executionId: string }[] = [];
  const issuances: { installationId: number | undefined; executionId: string }[] = [];
  const hang = options.hang ?? (() => Promise.resolve());
  const receipt = (workId: string) => ({ workId, id: '99999999-2222-4333-8444-555555555555' });
  const ports: AdapterExecutionPorts = {
    builder: { skillPack: 'factory-skills-v1', modelBudget: 'builder-v1', copyOutput: true, editSourceMaxBytes: 8192 },
    sandboxes: [
      {
        adapter: 'sandbox',
        capacity: options.capacity ?? 1,
        configuration: lambdaConfiguration,
        sandbox: {
          ...lambdaSandbox(world),
          async prepare(input) {
            calls.push('prepare');
            return {
              status: 'success',
              environment: `env-${'c'.repeat(64)}` as never,
              seeds: [{ name: 'factory/skill-pack/factory-skills-v1', manifestSha256: 'f'.repeat(64), reused: false }],
              checkout: {
                path: '/workspace/checkout',
                repository: input.checkout.repository,
                repositoryId: input.checkout.repositoryId,
                base: 'main',
                branch: input.checkout.branch,
                baseCommit: 'a'.repeat(40),
                origin: 'synthetic origin',
                reused: false,
                preparedAt: new Date().toISOString(),
              },
            };
          },
          async start() {
            calls.push('start');
            return { status: 'success', boot: 'boot-11111111-2222-4333-8444-555555555555' as never };
          },
          async stop() {
            calls.push('stop');
            return { status: 'success', cessationConfirmed: true, termination: 'unconfirmed', guestFinalization: 'observed' } as never;
          },
        },
      },
    ],
    credentials: {
      async issue(context) {
        calls.push(`issue:${context.repository.installationId}`);
        issuances.push({ installationId: context.repository.installationId, executionId: context.executionId });
        return {
          delivery: { token: 'ghs_' + 'syntheticDefinitionFlow0123456789' },
          metadata: {
            role: 'builder',
            purpose: 'builder-start',
            repository: context.repository.repository,
            repositoryId: 3,
            installationId: context.repository.installationId,
            permissions: { metadata: 'read', contents: 'read', issues: 'read' },
            issuedAt: new Date().toISOString(),
            expiresAt: new Date(Date.now() + 3600000).toISOString(),
          },
        };
      },
      async revoke() {
        return { kind: 'not-attempted' as const, nextStep: 'synthetic' };
      },
    },
    workers: {
      async activate(invocation) {
        calls.push('activate');
        activations.push({ copyOutput: invocation.copyOutput, executionId: invocation.context.executionId });
        const started = hang().then(() => ({
          receipt: receipt(invocation.context.workId),
          invocation: { executionId: invocation.context.executionId, invocationId: invocation.context.invocationId },
          harness: 'pi' as const,
        }));
        const completed = started.then(() => ({ status: 'success' as const, receipt: receipt(invocation.context.workId) }));
        return { worker: invocation.context.invocationId, started, completed, close() {} };
      },
      writeReviewContext: writtenContext,
      async deliver(_worker, directive) {
        calls.push(`deliver:${directive.kind}`);
        return { status: directive.kind === 'credential' ? ('delivered' as const) : ('withdrawn' as const) };
      },
    },
  };
  return { ports, activations, issuances, calls };
}

/**
 * A real Control over a temporary storage, with the doubled GitHub (tracker, code repository and delivery reads), the Execution boundaries
 * and a manual polling clock the test advances one owner cycle at a time. `seed` writes a storage before the Control opens it.
 */
/** What a definition port the test composes itself is given: the installation root, the doubled GitHub and the Execution boundaries. */
export type DefinitionContext = { root: string; github: ReturnType<typeof githubDoubles>; execution: ReturnType<typeof executionDoubles> };

export async function definitionHarness(
  t: { after(fn: () => Promise<void>): void },
  input: {
    remote: Remote;
    hang?: () => Promise<void>;
    /** Slots of the doubled Sandbox adapter (absent: one). */
    capacity?: number;
    seed?: (session: Session) => Promise<void>;
    /** The executable repositories the definition in force has at the start (absent: the doubled repository). */
    initial?: (typeof scope)[];
    /** The definition port the Control opens with (absent: the doubled one the test publishes its definitions into). */
    definition?: (context: DefinitionContext) => FactoryDefinitionPort | undefined;
  },
) {
  const dir = await mkdtemp(join(tmpdir(), 'factory-definition-flow-'));
  const github = githubDoubles(input.remote);
  const deliveryState: { pull: OwnPullRequestFacts | 'unavailable'; branch: Record<string, string> } = { pull: ownFacts(), branch: {} };
  const delivery = deliveryRepository(deliveryState);
  const calls: string[] = [];
  const execution = executionDoubles(input.remote, {
    calls,
    ...(input.hang ? { hang: input.hang } : {}),
    ...(input.capacity === undefined ? {} : { capacity: input.capacity }),
  });
  const time = manualClock();
  const initial = input.initial ?? [scope];
  const access: AccessDependencies = {
    tracker: github.tracker,
    repository: {
      ...github.repository,
      readOwnMerge: delivery.repository.readOwnMerge!,
      cleanupBranch: delivery.repository.cleanupBranch!,
    },
    repositories: initial,
    sources: initial.map(item => ({ tracker: 'github' as const, repository: item.repository, discover: true })),
  };
  if (input.seed) {
    const store = await openStore(join(dir, 'control.sqlite'));
    await initialize(store.session);
    await input.seed(store.session);
    await store.close();
  }
  const definition = definitionDoubles({ ports: execution.ports, access, repositories: initial });
  const port = input.definition?.({ root: dir, github, execution }) ?? definition.port;
  const control: Control = await openControl({
    storagePath: join(dir, 'control.sqlite'),
    runtimeInventory: 'empty',
    execution: execution.ports,
    access,
    polling: { intervalSeconds: 60, clock: time.clock },
    ...(port ? { definition: port } : {}),
  });
  const stop = new AbortController();
  const running = time.watch(control.run(stop.signal));
  t.after(async () => {
    if (!stop.signal.aborted) stop.abort();
    await running;
    await rm(dir, { recursive: true, force: true });
  });
  await time.sleeping();
  const works = async () => ((await control.inspect({ kind: 'list' })) as ListView).works as WorkView[];
  const work = async (number = 3) => (await works()).find(item => item.ticket.number === number);
  const shown = async (work_id: string) => (await control.inspect({ kind: 'show', work_id })) as Extract<ShowView, { kind: 'work' }>;
  const status = async () => (await control.inspect({ kind: 'status' })) as ControlStatus;
  const cycle = async () => {
    time.advance();
    await time.sleeping();
  };
  /** A condition the factory reaches while its poller keeps cycling: the clock moves on while the predicate does not hold. */
  const until = (label: string, predicate: () => Promise<boolean> | boolean) =>
    untilHolds(
      label,
      async () => {
        if (await predicate()) return true;
        if (time.isSleeping()) time.advance();
        return false;
      },
      20,
    );
  const accept = (request: ControlInput) => control.accept(request);
  return {
    control,
    dir,
    github,
    execution,
    delivery,
    pulls: deliveryState,
    calls,
    definition,
    time,
    works,
    work,
    shown,
    status,
    cycle,
    until,
    accept,
  };
}
