import type {
  LizardCommandResult,
  LizardProject,
  LizardRegion,
  LizardSandbox,
  LizardSandboxRequest,
  LizardSandboxSummary,
  LizardService,
  LizardServiceFactory,
  LizardServiceFailure,
  LizardServiceResult,
  LizardSize,
  LizardSnapshot,
} from '../../src/sandbox/index.js';
import { lizardSizes } from '../../src/sandbox/index.js';

/**
 * The in-memory Lizard account behind the `LizardService` port, for every test that needs Lizard (the CI has no Lizard account). It models
 * an ACCOUNT, not call scripts: tests change `account` (revoke a key, take the API down, refuse a plan, delete a Sandbox from outside) and
 * read `calls`. A Sandbox is created from a snapshot of the project, starts as `starting` and runs `startingSeconds` of account time
 * later; a direct read carries its metadata and the deadline Lizard deletes it at, while the project's list carries neither. A snapshot is
 * `building` until `snapshotSeconds` pass. The plan of the account refuses a size, a region, a lifetime and the running limit with the
 * codes Lizard sends.
 */
export type FakeLizardPlan = {
  kind: 'trial' | 'pro';
  /** The sizes the account may create. */
  sizes: readonly LizardSize[];
  /** The regions it may place workloads in (the trial: the United States only). */
  regions: readonly string[];
  /** The longest Sandbox life it accepts. */
  maxLifetimeSeconds: number;
  /** The vCPU of running Sandboxes it allows at once (the trial counts one size at a time instead). */
  vcpuLimit: number;
};
/** The plan an account carries: the trial's limits, or Pro's. */
export function lizardPlan(kind: FakeLizardPlan['kind']): FakeLizardPlan {
  return kind === 'trial'
    ? { kind, sizes: ['nano', 'mini', 'small'], regions: ['us-east-1', 'us-west-2'], maxLifetimeSeconds: 3600, vcpuLimit: 2 }
    : { kind, sizes: [...lizardSizes], regions: ['us-east-1', 'us-west-2', 'eu-west-lim-a', 'sa-east-1'], maxLifetimeSeconds: 86_400, vcpuLimit: 40 };
}
/** How many Sandboxes of one size the trial runs at a time; past it, Lizard refuses the next one until one is deleted. */
const trialAtOnce: Partial<Record<LizardSize, number>> = { nano: 2, mini: 2, small: 1 };
/**
 * The build Sandbox's own `docker` finishes the build it was given, once, leaving what the Prepare polls: the id of the image it built,
 * the log whose bases it resolves and the state word that ends the wait. It is what Lizard's side does while a Prepare waits.
 */
export function settleLizardBuild(
  fake: Pick<ReturnType<typeof lizardAccountFake>, 'account' | 'fileOf' | 'write'>,
  imageId = `sha256:${'a'.repeat(64)}`,
  log = '#5 [2/3] RUN true\n',
) {
  const running = fake.account.sandboxes.find(
    sandbox => sandbox.state === 'running' && fake.fileOf(sandbox.id, '/build/build.sh') !== null && fake.fileOf(sandbox.id, '/build/state') === null,
  );
  if (!running) return;
  fake.write(running.id, '/build/image-id', `${imageId}\n`);
  fake.write(running.id, '/build/log', log);
  fake.write(running.id, '/build/state', 'rootfs');
}

/** The vCPU each size counts against the plan. */
const sizeVcpus: Record<LizardSize, number> = { nano: 0.5, mini: 1, small: 2, medium: 4, large: 8, big: 16 };
/** Lizard's own limit on one command, in seconds. */
const commandSeconds = 600;

type FakeSandbox = LizardSandbox & { template: string; projectId: string; deleteAt: number; changedAt: number };
/** One file of a Sandbox's filesystem: what the Factory wrote into it, or what the software running there wrote. */
type FakeFile = { sandboxId: string; path: string; content: Uint8Array };
type FakeSnapshot = LizardSnapshot & { projectId: string; sandboxId: string; readyAt: number };
type FakePort = { sandboxId: string; projectId: string; port: number; token: string; hostname: string; url: string };

export type FakeLizardAccount = {
  /** API keys of the account by value, with their name and the projects each reaches (`undefined`: every project). */
  keys: Record<string, { name: string; projects?: string[] }>;
  /** Whether the API answers at all. */
  reachable: boolean;
  projects: LizardProject[];
  /** The regions the API offers, each with whether it accepts new workloads. */
  regions: LizardRegion[];
  plan: FakeLizardPlan;
  /** Sandboxes and snapshots of every project, deleted ones included (their state is `deleted`). */
  sandboxes: FakeSandbox[];
  snapshots: FakeSnapshot[];
  /** Account time in milliseconds: only the test moves it. */
  clock: { now: number };
  /** Seconds a new Sandbox stays `starting` and a snapshot stays `building`. */
  startingSeconds: number;
  snapshotSeconds: number;
  exposedPorts: FakePort[];
  /** Files of every Sandbox: the ones the Factory wrote and the ones its software wrote, newest last. */
  files: FakeFile[];
  /**
   * What `run` answers in a Sandbox, by the command's first word; else exit 0 with no output. `line` narrows the answer to the commands
   * whose line carries that text, because one first word runs more than one step (`/bin/sh` is the shell of two of them).
   */
  commands: Record<string, { exitCode: number; stdout?: string; stderr?: string; seconds?: number; line?: string }>;
};
export type FakeLizardCall = { operation: keyof LizardService; apiKey: string; input?: unknown };

export function lizardAccountFake(overrides: Partial<FakeLizardAccount> = {}) {
  const account: FakeLizardAccount = {
    keys: { [['liz', 'test-key'].join('_')]: { name: 'factory' } },
    reachable: true,
    projects: [
      { id: 'proj_acme', name: 'Acme', slug: 'acme' },
      { id: 'proj_other', name: 'Other', slug: 'other' },
    ],
    regions: [
      { id: 'us-east-1', available: true },
      { id: 'us-west-2', available: true },
      { id: 'eu-west-lim-a', available: true },
      { id: 'sa-east-1', available: false },
    ],
    plan: lizardPlan('trial'),
    sandboxes: [],
    snapshots: [],
    clock: { now: Date.parse('2026-12-12T00:00:00Z') },
    startingSeconds: 3,
    snapshotSeconds: 2,
    exposedPorts: [],
    files: [],
    commands: {},
    ...overrides,
  };
  const calls: FakeLizardCall[] = [];
  const projects = new WeakMap<LizardService, string>();
  let sequence = 0;
  const refused = (kind: LizardServiceFailure['kind'], code?: string, detail?: string): { ok: false; failure: LizardServiceFailure } => ({
    ok: false,
    failure: { kind, ...(code === undefined ? {} : { code }), ...(detail === undefined ? {} : { detail }) },
  });
  const live = (projectId: string) => account.sandboxes.filter(sandbox => sandbox.projectId === projectId && sandbox.state !== 'deleted');
  const found = (projectId: string, id: string) => live(projectId).find(sandbox => sandbox.id === id);
  const snapshotsOf = (projectId: string) => account.snapshots.filter(snapshot => snapshot.projectId === projectId);
  const settle = () => {
    for (const snapshot of account.snapshots) if (snapshot.status === 'building' && account.clock.now >= snapshot.readyAt) snapshot.status = 'ready';
    for (const sandbox of account.sandboxes) {
      if (sandbox.state === 'deleted') continue;
      if (sandbox.state === 'starting' && account.clock.now >= sandbox.changedAt + account.startingSeconds * 1000) sandbox.state = 'running';
      if (account.clock.now >= sandbox.deleteAt) sandbox.state = 'deleted';
    }
  };
  const plain = ({ id, state, metadata, size, region, startedAt, endAt }: FakeSandbox): LizardSandbox => ({
    id,
    state,
    metadata: { ...metadata },
    ...(size === undefined ? {} : { size }),
    ...(region === undefined ? {} : { region }),
    ...(startedAt === undefined ? {} : { startedAt }),
    ...(endAt === undefined ? {} : { endAt }),
  });
  const snapshotOf = ({ id, name, status, region, error }: FakeSnapshot): LizardSnapshot => ({
    id,
    name,
    status,
    region,
    ...(error === undefined ? {} : { error }),
  });

  /** The plan's answer for one request, before anything is created. */
  const planRefusal = (request: LizardSandboxRequest, projectId: string) => {
    if (!account.plan.sizes.includes(request.size)) return refused('limit', 'SANDBOX_SIZE_NOT_ALLOWED');
    const region = account.plan.kind === 'trial' ? 'TRIAL_SANDBOX_REGION' : 'SANDBOX_REGION';
    if (!account.plan.regions.includes(request.region)) return refused('limit', region);
    if (request.deleteAfterSeconds > account.plan.maxLifetimeSeconds)
      return refused('limit', account.plan.kind === 'trial' ? 'TRIAL_SANDBOX_LIFETIME' : 'SANDBOX_LIFETIME');
    const running = live(projectId);
    const atOnce = trialAtOnce[request.size];
    if (account.plan.kind === 'trial' && atOnce !== undefined && running.filter(item => item.size === request.size).length >= atOnce)
      return refused('limit', 'TRIAL_SIZE_RUNNING');
    const used = running.reduce((total, item) => total + (sizeVcpus[item.size as LizardSize] ?? 0), 0);
    if (account.plan.kind !== 'trial' && used + sizeVcpus[request.size] > account.plan.vcpuLimit) return refused('limit', 'SANDBOX_LIMIT_REACHED');
    return null;
  };
  /** The snapshot a new Sandbox restores from, or why it cannot: only a ready snapshot of this project restores. */
  const restoreRefusal = (request: LizardSandboxRequest, projectId: string) => {
    if (request.snapshotId === undefined) return null;
    const snapshot = snapshotsOf(projectId).find(item => item.id === request.snapshotId);
    if (!snapshot) return refused('not-found', 'SNAPSHOT_NOT_FOUND');
    return snapshot.status === 'ready' ? null : refused('conflict', 'SNAPSHOT_NOT_READY');
  };

  const service: LizardServiceFactory = input => {
    const projectId = input.projectId;
    /** One project-scoped call: the API must answer, accept the key and reach this project. */
    const call = async <T>(operation: keyof LizardService, body: () => LizardServiceResult<T>, argument?: unknown): Promise<LizardServiceResult<T>> => {
      calls.push({ operation, apiKey: input.apiKey, ...(argument === undefined ? {} : { input: argument }) });
      if (!account.reachable) return refused('unreachable', undefined, 'connect ECONNREFUSED');
      const key = account.keys[input.apiKey];
      if (!key) return refused('unauthorized', undefined, 'Invalid API key');
      if (key.projects !== undefined && !key.projects.includes(projectId)) return refused('forbidden', 'PROJECT_OUT_OF_SCOPE');
      settle();
      return body();
    };
    /** One account-scoped call: the key alone decides what it reaches, and one that reaches no project sees none. */
    const accountCall = async <T>(body: (projects: string[] | undefined) => LizardServiceResult<T>): Promise<LizardServiceResult<T>> => {
      if (!account.reachable) return refused('unreachable', undefined, 'connect ECONNREFUSED');
      const key = account.keys[input.apiKey];
      if (!key) return refused('unauthorized', undefined, 'Invalid API key');
      return body(key.projects);
    };
    const created: LizardService = {
      projects: async () => {
        calls.push({ operation: 'projects', apiKey: input.apiKey });
        return accountCall(reach =>
          reach === undefined
            ? { ok: true, value: account.projects.map(project => ({ ...project })) }
            : { ok: true, value: account.projects.filter(project => reach.includes(project.id)) },
        );
      },
      regions: async () => {
        calls.push({ operation: 'regions', apiKey: input.apiKey });
        return accountCall(() => ({ ok: true, value: account.regions.map(region => ({ ...region })) }));
      },
      createSandbox: request =>
        call(
          'createSandbox',
          () => {
            const refusal = planRefusal(request, projectId) ?? restoreRefusal(request, projectId);
            if (refusal) return refusal;
            const sandbox: FakeSandbox = {
              id: `sbx_${++sequence}`,
              state: 'starting',
              metadata: { ...request.metadata },
              size: request.size,
              region: request.region,
              startedAt: new Date(account.clock.now).toISOString(),
              endAt: new Date(account.clock.now + request.deleteAfterSeconds * 1000).toISOString(),
              template: request.template,
              projectId,
              deleteAt: account.clock.now + request.deleteAfterSeconds * 1000,
              changedAt: account.clock.now,
            };
            account.sandboxes.push(sandbox);
            return { ok: true, value: plain(sandbox) };
          },
          request,
        ),
      sandbox: id =>
        call(
          'sandbox',
          () => {
            const sandbox = found(projectId, id);
            return sandbox ? { ok: true, value: plain(sandbox) } : refused('not-found');
          },
          id,
        ),
      listSandboxes: () =>
        call('listSandboxes', () => ({
          ok: true,
          value: live(projectId).map(({ id, state }): LizardSandboxSummary => ({ id, state })),
        })),
      deleteSandbox: id =>
        call(
          'deleteSandbox',
          () => {
            const sandbox = found(projectId, id);
            if (!sandbox) return refused('not-found');
            sandbox.state = 'deleted';
            return { ok: true, value: null };
          },
          id,
        ),
      takeSnapshot: ({ sandboxId, name }) =>
        call(
          'takeSnapshot',
          () => {
            const sandbox = found(projectId, sandboxId);
            if (!sandbox) return refused('not-found');
            if (snapshotsOf(projectId).some(snapshot => snapshot.name === name)) return refused('conflict', 'SNAPSHOT_NAME_TAKEN');
            const snapshot: FakeSnapshot = {
              id: `snap_${++sequence}`,
              name,
              status: 'building',
              region: sandbox.region ?? 'us-east-1',
              projectId,
              sandboxId,
              readyAt: account.clock.now + account.snapshotSeconds * 1000,
            };
            account.snapshots.push(snapshot);
            return { ok: true, value: snapshotOf(snapshot) };
          },
          { sandboxId, name },
        ),
      snapshot: idOrName =>
        call(
          'snapshot',
          () => {
            const snapshot = snapshotsOf(projectId).find(item => item.id === idOrName || item.name === idOrName);
            return snapshot ? { ok: true, value: snapshotOf(snapshot) } : refused('not-found');
          },
          idOrName,
        ),
      snapshots: prefix =>
        call('snapshots', () => ({
          ok: true,
          value: snapshotsOf(projectId)
            .filter(snapshot => snapshot.name.startsWith(prefix))
            .map(snapshotOf),
        })),
      deleteSnapshot: id =>
        call(
          'deleteSnapshot',
          () => {
            const index = account.snapshots.findIndex(snapshot => snapshot.id === id && snapshot.projectId === projectId);
            if (index < 0) return refused('not-found');
            account.snapshots.splice(index, 1);
            return { ok: true, value: null };
          },
          id,
        ),
      exposePort: (sandboxId, port) =>
        call(
          'exposePort',
          () => {
            const sandbox = found(projectId, sandboxId);
            if (!sandbox) return refused('not-found');
            if (sandbox.state !== 'running') return refused('conflict', 'SANDBOX_NOT_RUNNING');
            const token = `access-${++sequence}`;
            // Lizard puts the Sandbox in the hostname, which takes no underscore.
            const hostname = `${port}-${sandbox.id.replaceAll('_', '-')}.sandbox.${sandbox.region ?? 'us-east-1'}.onlizard.com`;
            account.exposedPorts.push({ sandboxId, projectId, port, token, hostname, url: `https://${hostname}?lizard_token=${token}` });
            return { ok: true, value: { hostname, url: `https://${hostname}?lizard_token=${token}`, port, token } };
          },
          { sandboxId, port },
        ),
      writeFile: (sandboxId, path, data) =>
        call(
          'writeFile',
          () => {
            const sandbox = found(projectId, sandboxId);
            if (!sandbox) return refused('not-found');
            if (sandbox.state !== 'running') return refused('conflict', 'SANDBOX_NOT_RUNNING');
            account.files.push({ sandboxId, path, content: new Uint8Array(data) });
            return { ok: true, value: null };
          },
          { sandboxId, path, bytes: data.byteLength },
        ),
      readFile: (sandboxId, path) =>
        call(
          'readFile',
          () => {
            const sandbox = found(projectId, sandboxId);
            if (!sandbox) return refused('not-found');
            const file = account.files.findLast(item => item.sandboxId === sandboxId && item.path === path);
            return file ? { ok: true, value: { content: Buffer.from(file.content).toString('utf8') } } : refused('not-found');
          },
          { sandboxId, path },
        ),
      run: (sandboxId, argv) =>
        call(
          'run',
          () => {
            const sandbox = found(projectId, sandboxId);
            if (!sandbox) return refused('not-found');
            if (sandbox.state !== 'running') return refused('conflict', 'SANDBOX_NOT_RUNNING');
            if (argv.length === 0) return refused('conflict', 'COMMAND_REQUIRED');
            const named = account.commands[argv[0] ?? ''];
            const command = named !== undefined && (named.line === undefined || argv.join(' ').includes(named.line)) ? named : { exitCode: 0 };
            const seconds = command.seconds ?? 0;
            if (seconds > commandSeconds) return refused('limit', 'COMMAND_ABOVE_LIMIT');
            account.clock.now += seconds * 1000;
            settle();
            if (!found(projectId, sandboxId)) return refused('not-found');
            const result: LizardCommandResult = { exitCode: command.exitCode, stdout: command.stdout ?? '', stderr: command.stderr ?? '' };
            return { ok: true, value: result };
          },
          { sandboxId, argv },
        ),
    };
    projects.set(created, projectId);
    return created;
  };

  return {
    account,
    calls,
    service,
    /** Moves account time. */
    advance(seconds: number) {
      account.clock.now += seconds * 1000;
    },
    /** Applies what account time has made happen (a Sandbox started or deleted at its limit, a snapshot saved). */
    settle,
    /** Puts a Sandbox in the service's project, as one more Sandbox of the account (a build Sandbox, say). */
    sandbox(lizard: LizardService, { state = 'running' }: { state?: string } = {}) {
      const projectId = projects.get(lizard) ?? 'proj_acme';
      const id = `sbx_${++sequence}`;
      account.sandboxes.push({
        id,
        state,
        metadata: {},
        template: 'base',
        region: 'us-east-1',
        projectId,
        deleteAt: account.clock.now + 3600 * 1000,
        changedAt: account.clock.now,
      });
      return id;
    },
    /** Puts a snapshot already saved in the service's project, ready to restore from. */
    readySnapshot(lizard: LizardService, name: string) {
      const projectId = projects.get(lizard) ?? 'proj_acme';
      const id = `snap_${++sequence}`;
      account.snapshots.push({ id, name, status: 'ready', region: 'us-east-1', projectId, sandboxId: 'sbx_build', readyAt: account.clock.now });
      return id;
    },
    /**
     * A file the software of a Sandbox wrote into its filesystem: the progress of a build, its log, the id of the image it built. It is
     * what the Factory reads while it polls.
     */
    write(sandboxId: string, path: string, content: string) {
      account.files.push({ sandboxId, path, content: new Uint8Array(Buffer.from(content, 'utf8')) });
    },
    /** What a Sandbox's filesystem holds at `path`, as the last write left it; `null` when nothing wrote it. */
    fileOf(sandboxId: string, path: string): string | null {
      const file = account.files.findLast(item => item.sandboxId === sandboxId && item.path === path);
      return file ? Buffer.from(file.content).toString('utf8') : null;
    },
    /** Deletes a Sandbox from outside the Factory (the Operator, or Lizard itself). */
    deleteFromOutside(id: string) {
      const sandbox = account.sandboxes.find(item => item.id === id);
      if (sandbox) sandbox.state = 'deleted';
    },
  };
}
