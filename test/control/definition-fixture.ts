import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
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
  FactoryDefinitionPort,
  ListView,
  ShowView,
  TicketSource,
  WorkView,
} from '../../src/control/types.js';
import { initialize } from '../../src/control/durable/admission.js';
import { openStore, type Session } from '../../src/control/durable/store.js';
import { works } from '../../src/control/durable/work-record.js';
import { deliveryRepository, ownFacts } from '../control/delivery-fixture.js';
import { githubDoubles, lambdaConfiguration, lambdaSandbox, manualClock, scope, writtenContext, type Remote } from '../control/doubles.js';
import { jiraDoubles, site, type JiraRemote } from '../control/jira-doubles.js';
import { definitionFlow, type DefinitionContent, type SourceContent } from '../entrypoints/definition-flow.js';
import { untilHolds } from '../runner/budget.js';

// What the flows of the Factory definition share, and nothing that runs a root: the definition port the Control receives (a definition
// applied at the end of a polling cycle), the Execution boundaries over doubled GitHub (Sandbox host, credentials, Workers) and a harness
// that drives the owner cycle of a real Control with a manual clock.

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

/** A Claim the Work recorded and never published, as an unsettled intent left on it: the conversation seam still owes it on the Ticket. */
export async function seedUnpublishedClaim(session: Session, work_id: string, body: string) {
  await session.commit(async tx => {
    const work = (await tx.doc(works, work_id, null)).work!;
    work.claim = {
      claimId: 'claim-unpublished',
      body,
      recordedAt: '2026-12-14T09:00:00.000Z',
      publication: { effectId: 'effect-unpublished', state: 'intended', failures: 0, comment: null, code: null, updatedAt: '2026-12-14T09:00:00.000Z' },
    };
  }, BACKGROUND_CONTEXT);
}

/** What a definition port the test composes itself is given: the installation root, the doubled GitHub, the Execution boundaries and the
 * access the Control opens with (the base its composition builds on). */
export type DefinitionContext = {
  root: string;
  github: ReturnType<typeof githubDoubles>;
  execution: ReturnType<typeof executionDoubles>;
  access: AccessDependencies;
};

/** The credential file a Jira source of these flows cites, written under the installation root as the document that cites it needs. */
export const jiraTokenFile = 'credentials/jira-token';

/** The GitHub Ticket source of the doubled repository, as a Factory definition declares it. */
export const githubSource: Extract<SourceContent, { tracker: 'github' }> = { tracker: 'github', repository: scope.repository, discover: true };

/**
 * The definition branch of one flow: the production port over the installation root the harness creates, with the document the test last
 * published composed into the Control's access.
 */
export const definitionOf = (initial: DefinitionContent) => (context: DefinitionContext) => {
  const flow = definitionFlow({ root: context.root, ports: context.execution.ports, access: context.access, content: initial });
  return { port: flow.port, handle: flow };
};

/** The Impediment of `code` on a Work, when it carries it. */
export const impedimentIn = (work: WorkView | undefined, code: string) => work?.impediments.find(item => item.code === code);

/** Waits, while the factory keeps cycling, until the Work carries the Impediment of `code`: the exit of a Work the definition stopped serving. */
export const untilImpediment = (
  h: { until(label: string, predicate: () => Promise<boolean> | boolean): Promise<void>; work(number?: number): Promise<WorkView | undefined> },
  code: string,
  number?: number,
) => h.until(`the Impediment ${code}`, async () => Boolean(impedimentIn(await h.work(number), code)));

/**
 * A real Control over a temporary storage, with the doubled GitHub (tracker, code repository and delivery reads), the Execution boundaries,
 * the Factory definition port the test composes and a manual polling clock the test advances one owner cycle at a time. `seed` writes a
 * storage before the Control opens it.
 */
export async function definitionHarness<Handle = undefined>(
  t: { after(fn: () => Promise<void>): void },
  input: {
    remote: Remote;
    hang?: () => Promise<void>;
    /** Slots of the doubled Sandbox adapter (absent: one). */
    capacity?: number;
    seed?: (session: Session) => Promise<void>;
    /** The executable repositories the definition in force has at the start (absent: the doubled repository). */
    initial?: (typeof scope)[];
    /** The Ticket sources the Control opens with (absent: a GitHub source for every initial repository). */
    sources?: readonly TicketSource[];
    /** A Jira site behind the tracker contract: its doubles are the site the flows read and the calls they assert (absent: no Jira). */
    jira?: Partial<JiraRemote>;
    /**
     * The Factory definition port the Control opens with, and what the test keeps to drive it (the definition branch it published into),
     * handed back as `definition`.
     */
    definition: (context: DefinitionContext) => { port: FactoryDefinitionPort; handle?: Handle };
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
  const jira = input.jira ? jiraDoubles({ siteId: site.siteId, cards: [], ...input.jira } as JiraRemote) : undefined;
  const access: AccessDependencies = {
    tracker: github.tracker,
    repository: {
      ...github.repository,
      readOwnMerge: delivery.repository.readOwnMerge!,
      cleanupBranch: delivery.repository.cleanupBranch!,
    },
    repositories: initial,
    sources: [...(input.sources ?? initial.map(item => ({ tracker: 'github' as const, repository: item.repository, discover: true })))],
    ...(jira ? { trackers: { jira: jira.tracker } } : {}),
  };
  // A Jira source cites its credential file: the definition validator reads the root, so the file is there before any document cites it.
  if (jira) {
    await mkdir(join(dir, 'credentials'), { recursive: true });
    await writeFile(join(dir, jiraTokenFile), 'synthetic-jira-token\n', { mode: 0o600 });
  }
  if (input.seed) {
    const store = await openStore(join(dir, 'control.sqlite'));
    await initialize(store.session);
    await input.seed(store.session);
    await store.close();
  }
  const composed = input.definition({ root: dir, github, execution, access });
  const control: Control = await openControl({
    storagePath: join(dir, 'control.sqlite'),
    runtimeInventory: 'empty',
    execution: execution.ports,
    access,
    polling: { intervalSeconds: 60, clock: time.clock },
    definition: composed.port,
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
    jira,
    execution,
    delivery,
    pulls: deliveryState,
    calls,
    definition: composed.handle as Handle,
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
