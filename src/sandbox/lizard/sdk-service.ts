import type { SandboxInfo, SandboxSnapshot } from '@lizard-build/sdk';
import type {
  LizardCommandResult,
  LizardExposedPort,
  LizardProject,
  LizardRegion,
  LizardSandbox,
  LizardServiceFailure,
  LizardServiceFactory,
  LizardServiceResult,
  LizardSnapshot,
} from './service.js';

type Sdk = typeof import('@lizard-build/sdk');
type LizardClient = InstanceType<Sdk['Lizard']>;

/**
 * The refusals of the account's plan. Lizard answers them with the key's own status, so they are told apart from a key that is refused and
 * from a resource that is missing by the code the API sends.
 */
const planCodes = new Set([
  'SANDBOX_LIMIT_REACHED',
  'SANDBOX_RATE_LIMITED',
  'WORKSPACE_SANDBOX_LIMIT',
  'WORKSPACE_USAGE_LIMIT',
  'TRIAL_SANDBOX_LIFETIME',
  'TRIAL_SANDBOX_REGION',
  'TRIAL_SANDBOX_SIZE',
  'TRIAL_SIZE_RUNNING',
  'TRIAL_STARTS_USED',
  'TRIAL_ON_TIMEOUT_PAUSE',
  'SANDBOX_SIZE_NOT_ALLOWED',
  'ACCOUNT_SNAPSHOTS_NOT_ALLOWED',
]);
/** The codes that say the key does not reach the resource, which is not a refusal of the key itself. */
const scopeCodes = new Set(['PROJECT_OUT_OF_SCOPE', 'SNAPSHOT_SCOPE']);

/** What one HTTP status says, once the code the API sent has been read; `null` when the error came without one. */
const kindsByStatus: Partial<Record<number, LizardServiceFailure['kind']>> = {
  401: 'unauthorized',
  402: 'limit',
  429: 'limit',
  404: 'not-found',
  409: 'conflict',
  408: 'unreachable',
  503: 'unreachable',
  504: 'unreachable',
};
function kindOfStatus(status: number | undefined, code: string | undefined): LizardServiceFailure['kind'] | null {
  if (status === 403) return code !== undefined && planCodes.has(code) ? 'limit' : 'forbidden';
  return status === undefined ? null : (kindsByStatus[status] ?? 'unknown');
}

/** What the error says when it carried no status: the resource is out of the key's reach, the API could not be reached, or nothing is known. */
function kindWithoutStatus(code: string | undefined, name: string, detail: string): LizardServiceFailure['kind'] {
  if (scopeCodes.has(code ?? '')) return 'forbidden';
  return /Connection|Timeout|fetch|ECONN/i.test(`${name} ${detail}`) ? 'unreachable' : 'unknown';
}

/** Lizard's answer, classified once; the detail is one bounded line and never carries the key. */
function failure(error: unknown, apiKey: string): LizardServiceFailure {
  const answered = error as { status?: unknown; code?: unknown } | null;
  const status = typeof answered?.status === 'number' ? answered.status : undefined;
  const reported = typeof answered?.code === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(answered.code) ? answered.code : undefined;
  const name = error instanceof Error ? error.name : '';
  const detail = (error instanceof Error ? error.message : String(error)).split('\n')[0]!.replaceAll(apiKey, '[key]').slice(0, 200);
  const kind = kindOfStatus(status, reported) ?? kindWithoutStatus(reported, name, detail);
  return { kind, ...(reported === undefined ? {} : { code: reported }), detail };
}

const sandboxOf = (info: SandboxInfo): LizardSandbox => ({
  id: info.sandboxId,
  state: info.status ?? 'unknown',
  metadata: { ...info.metadata },
  ...(info.size === undefined || info.size === null ? {} : { size: info.size }),
  ...(info.region === undefined ? {} : { region: info.region }),
  ...(info.startedAt === undefined ? {} : { startedAt: info.startedAt }),
  ...(info.endAt === undefined ? {} : { endAt: info.endAt }),
});
const snapshotOf = ({ id, name, status, region, error }: SandboxSnapshot): LizardSnapshot => ({
  id,
  name,
  status,
  region,
  ...(error === null ? {} : { error }),
});

/**
 * The `LizardService` of production: the Lizard SDK with the Operator's API key, inside the project the profile names. The SDK is loaded
 * on the first call, so an installation without a Lizard entry never loads it; every call answers in the port's own terms and never
 * carries the key out of the adapter.
 */
export const createLizardSdkService: LizardServiceFactory = ({ apiKey, projectId }) => {
  let pending: Promise<LizardClient> | undefined;
  /** The SDK client, created once: the key goes in and nothing else does. */
  const client = async (): Promise<LizardClient> => {
    const { Lizard } = await import('@lizard-build/sdk');
    return new Lizard({ apiKey, project: projectId });
  };
  const call = async <T>(operation: (lizard: LizardClient) => Promise<T>): Promise<LizardServiceResult<T>> => {
    try {
      return { ok: true, value: await operation(await (pending ??= client())) };
    } catch (error) {
      return { ok: false, failure: failure(error, apiKey) };
    }
  };
  const projects = async (lizard: LizardClient): Promise<LizardProject[]> => (await lizard.projects.list()).map(({ id, name, slug }) => ({ id, name, slug }));
  const regions = async (lizard: LizardClient): Promise<LizardRegion[]> =>
    (await lizard.regions.list()).map(region => ({ id: region.id, available: region.available !== false }));
  /** The project's snapshots, one call for a read by name and for a list by prefix. */
  const snapshotsOf = async (): Promise<LizardSnapshot[]> => {
    const { Sandbox } = await import('@lizard-build/sdk');
    return (await Sandbox.snapshots(projectId, { apiKey })).map(snapshotOf);
  };
  return {
    projects: () => call(projects),
    regions: () => call(regions),
    createSandbox: request =>
      call(async lizard => {
        const size = request.size;
        // The client pins the project of the profile: every Sandbox and snapshot is the Installation's own.
        const sandbox = await lizard.create(request.template, {
          size,
          region: request.region,
          metadata: { ...request.metadata },
          // The Sandbox is deleted when its life ends, and it is never paused for being idle: a Builder may think for a long time.
          timeoutMs: request.deleteAfterSeconds * 1000,
          onTimeout: 'delete',
          ...(request.snapshotId === undefined ? {} : { snapshotId: request.snapshotId }),
        });
        return sandboxOf(await sandbox.getInfo());
      }),
    sandbox: id =>
      call(async lizard => {
        const sandbox = await lizard.connect(id);
        return sandboxOf(await sandbox.getInfo());
      }),
    // The list carries no metadata: only a direct read has it.
    listSandboxes: () => call(async lizard => (await lizard.list()).map(({ sandboxId, status }) => ({ id: sandboxId, state: status ?? 'unknown' }))),
    deleteSandbox: id =>
      call(async lizard => {
        const deleted = await (await lizard.connect(id)).kill();
        if (!deleted) throw Object.assign(new Error('the Sandbox is already gone'), { status: 404 });
        return null;
      }),
    takeSnapshot: ({ sandboxId, name }) => call(async lizard => snapshotOf(await (await lizard.connect(sandboxId)).snapshot(name))),
    snapshot: idOrName =>
      call(async () => {
        const { Sandbox } = await import('@lizard-build/sdk');
        const byId = await Sandbox.getSnapshot(idOrName, { apiKey }).catch(() => null);
        if (byId) return snapshotOf(byId);
        const named = (await snapshotsOf()).find(snapshot => snapshot.name === idOrName);
        if (!named) throw Object.assign(new Error('no snapshot of this project carries that id or name'), { status: 404 });
        return named;
      }),
    snapshots: prefix =>
      call(async () => {
        const listed = await snapshotsOf();
        return listed.filter(snapshot => snapshot.name.startsWith(prefix));
      }),
    deleteSnapshot: id =>
      call(async () => {
        const { Sandbox } = await import('@lizard-build/sdk');
        await Sandbox.deleteSnapshot(id, { apiKey });
        return null;
      }),
    exposePort: (sandboxId, port) =>
      call(async lizard => {
        const { hostname, url, accessToken } = await (await lizard.connect(sandboxId)).exposePort(port);
        return { hostname, url, port, token: accessToken } satisfies LizardExposedPort;
      }),
    writeFile: (sandboxId, path, data) =>
      call(async lizard => {
        // A string would be re-encoded; the bytes of the build context go in exactly as given.
        await (await lizard.connect(sandboxId)).fs.write(path, data);
        return null;
      }),
    readFile: (sandboxId, path) => call(async lizard => ({ content: await (await lizard.connect(sandboxId)).fs.read(path) })),
    run: (sandboxId, argv) =>
      call(async lizard => {
        const { stdout, stderr, exitCode, truncated } = await (
          await lizard.connect(sandboxId)
        ).process.exec([...argv], {
          // Lizard's own ceiling for one command, in milliseconds; the adapter never asks for more.
          timeoutMs: 600_000,
        });
        return { exitCode, stdout, stderr, ...(truncated === undefined ? {} : { truncated }) } satisfies LizardCommandResult;
      }),
  };
};
