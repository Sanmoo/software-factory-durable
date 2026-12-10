import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import type {
  DaytonaCpuCatalog,
  DaytonaImage,
  DaytonaSandbox,
  DaytonaService,
  DaytonaServiceFactory,
  DaytonaServiceFailure,
  DaytonaServiceResult,
} from '../../src/sandbox/index.js';

/**
 * The in-memory Daytona organization behind the `DaytonaService` port, for every test that needs Daytona (the CI has no Daytona
 * organization). It models an ACCOUNT, not call scripts: tests change `account` (revoke a key, take the API down, fail a build, delete a
 * Sandbox from outside) and read `calls`. Sandbox search lags behind the account like Daytona's search index: a Sandbox appears in it, and
 * a change of its state or its deletion shows there, only `searchLagSeconds` after it happened; a direct read sees it at once.
 *
 * `stateFile`: the organization outlives the process, as the real one does. It is read from the file when the fake is created (if the file
 * exists) and written back, atomically, after every service operation and on `persist()`, so a process killed with SIGKILL leaves it as
 * its last operation did; without it the organization is in memory only.
 */
export type FakeDaytonaAccount = {
  /** API keys of the organization by value, with their names; a key not listed is refused. */
  keys: Record<string, string>;
  /** Whether the API answers at all. */
  reachable: boolean;
  catalog: DaytonaCpuCatalog;
  /** Images; a `building` one settles at `readyAt` (account time) into `ready`, or `failed` when `buildFailure` was set at its start. */
  images: (DaytonaImage & { readyAt: number; logs: string })[];
  /** Account time in milliseconds: only the test moves it. */
  clock: { now: number };
  buildSeconds: number;
  /** When set, every build started from now on fails with this build log. */
  buildFailure: string | null;
  /** When set, every build started from now on stays `pending`: Daytona cannot allocate it. */
  buildPending: boolean;
  /** Sandboxes, deleted ones included (`destroyed`), with each change of state in account time. */
  sandboxes: (DaytonaSandbox & { image: string; env: Record<string, string>; deleteAt: number; changedAt: number; previous?: FakeSearchEntry })[];
  searchLagSeconds: number;
  /** Seconds a new Sandbox stays `creating`. */
  creatingSeconds: number;
  /** Seconds a Sandbox stays `destroying` (Daytona removing it on its own) before it is `destroyed`. */
  destroyingSeconds: number;
  /** Preview tokens issued: one Sandbox, one port, an expiry in account time. */
  previewTokens: { token: string; sandboxId: string; port: number; expiresAt: number }[];
  previewTokenSeconds: number;
  /**
   * What `run` answers in a Sandbox: by the command's first word, else exit 0 and no output. `seconds` of account time pass while it runs,
   * and a deletion of the Sandbox meanwhile ends it.
   */
  commands: Record<string, { exitCode: number; output: string; seconds?: number }>;
};
type FakeSearchEntry = { state: string; changedAt: number };
export type DaytonaCall = { operation: keyof DaytonaService; apiKey: string; input?: unknown };

export function daytonaAccountFake(overrides: Partial<FakeDaytonaAccount> = {}, { stateFile }: { stateFile?: string } = {}) {
  const account: FakeDaytonaAccount = {
    keys: { ['dtn_' + 'test-key']: 'factory' },
    reachable: true,
    catalog: {
      regions: [
        { id: 'eu-1', defaultArch: 'arm64' },
        { id: 'us-1', defaultArch: 'amd64' },
      ],
      arches: [
        { id: 'amd64', regionIds: ['us-1', 'eu-1'] },
        { id: 'arm64', regionIds: ['eu-1'] },
      ],
    },
    images: [],
    clock: { now: Date.parse('2026-12-01T00:00:00Z') },
    buildSeconds: 120,
    buildFailure: null,
    buildPending: false,
    sandboxes: [],
    searchLagSeconds: 5,
    creatingSeconds: 3,
    destroyingSeconds: 3,
    previewTokens: [],
    previewTokenSeconds: 3600,
    commands: {},
    ...overrides,
  };
  const calls: DaytonaCall[] = [];
  let sequence = 0;
  if (stateFile && existsSync(stateFile)) {
    const saved = JSON.parse(readFileSync(stateFile, 'utf8')) as { account: FakeDaytonaAccount; sequence: number };
    Object.assign(account, saved.account);
    sequence = saved.sequence;
  }
  const persist = () => {
    if (!stateFile) return;
    writeFileSync(`${stateFile}.tmp`, JSON.stringify({ account, sequence }), { mode: 0o600 });
    renameSync(`${stateFile}.tmp`, stateFile);
  };
  const settle = () => {
    for (const image of account.images) if (image.status === 'building' && account.clock.now >= image.readyAt) image.status = image.error ? 'failed' : 'ready';
    for (const sandbox of account.sandboxes) {
      const started = sandbox.changedAt + account.creatingSeconds * 1000;
      if (sandbox.state === 'creating' && account.clock.now >= started) change(sandbox, 'started', started);
      const destroyed = sandbox.changedAt + account.destroyingSeconds * 1000;
      if (sandbox.state === 'destroying' && account.clock.now >= destroyed) change(sandbox, 'destroyed', destroyed);
      if (sandbox.state !== 'destroyed' && account.clock.now >= sandbox.deleteAt) change(sandbox, 'destroyed', sandbox.deleteAt);
    }
  };
  /** The state changes at `at` (account time), when it happened, even if the fake only applies it now. */
  const change = (sandbox: FakeDaytonaAccount['sandboxes'][number], state: string, at = account.clock.now) => {
    sandbox.previous = { state: sandbox.state, changedAt: sandbox.changedAt };
    sandbox.state = state;
    sandbox.changedAt = at;
  };
  const plain = ({ id, state, labels, region, createdAt }: DaytonaSandbox): DaytonaSandbox =>
    ({ id, state, labels: { ...labels }, region, createdAt }) as DaytonaSandbox;
  const imageOf = ({ id, name, status, region, error }: DaytonaImage): DaytonaImage => ({ id, name, status, region, ...(error ? { error } : {}) });
  const notFound = <T>(): DaytonaServiceResult<T> => ({ ok: false, failure: { kind: 'not-found' } });

  const service: DaytonaServiceFactory = ({ apiKey }) => {
    const call =
      <A extends unknown[], T>(operation: keyof DaytonaService, body: (...input: A) => DaytonaServiceResult<T>) =>
      async (...input: A): Promise<DaytonaServiceResult<T>> => {
        calls.push({ operation, apiKey, ...(input.length ? { input: input.length === 1 ? input[0] : input } : {}) });
        if (!account.reachable) return { ok: false, failure: { kind: 'unreachable', detail: 'connect ECONNREFUSED' } satisfies DaytonaServiceFailure };
        if (!(apiKey in account.keys)) return { ok: false, failure: { kind: 'unauthorized', detail: 'Invalid API key' } };
        settle();
        const result = body(...input);
        persist();
        return result;
      };
    const live = (id: string) => account.sandboxes.find(sandbox => sandbox.id === id && sandbox.state !== 'destroyed');
    return {
      apiKey: call('apiKey', () => ({ ok: true, value: { name: account.keys[apiKey]! } })),
      cpuCatalog: call('cpuCatalog', () => ({ ok: true, value: structuredClone(account.catalog) })),
      buildImage: call('buildImage', request => {
        if (account.images.some(image => image.name === request.name)) return { ok: false, failure: { kind: 'conflict', detail: 'image name taken' } };
        const image = {
          id: `img_${++sequence}`,
          name: request.name,
          status: account.buildPending ? 'pending' : 'building',
          region: request.region,
          readyAt: account.clock.now + account.buildSeconds * 1000,
          logs: account.buildFailure ?? 'Successfully built\n',
          ...(account.buildFailure ? { error: 'build failed' } : {}),
        };
        account.images.push(image);
        return { ok: true, value: imageOf(image) };
      }),
      image: call('image', id => {
        const image = account.images.find(item => item.id === id || item.name === id);
        return image ? { ok: true, value: imageOf(image) } : notFound();
      }),
      images: call('images', prefix => ({ ok: true, value: account.images.filter(image => image.name.startsWith(prefix)).map(imageOf) })),
      buildLogs: call('buildLogs', id => {
        const image = account.images.find(item => item.id === id);
        return image ? { ok: true, value: image.logs } : notFound();
      }),
      deleteImage: call('deleteImage', id => {
        const index = account.images.findIndex(item => item.id === id);
        if (index < 0) return notFound();
        account.images.splice(index, 1);
        return { ok: true, value: null };
      }),
      createSandbox: call('createSandbox', request => {
        if (!account.images.some(image => (image.id === request.image || image.name === request.image) && image.status === 'ready'))
          return { ok: false, failure: { kind: 'not-found', detail: 'image not ready' } };
        const sandbox = {
          id: `sbx_${++sequence}`,
          state: 'creating',
          labels: { ...request.labels },
          region: request.region,
          createdAt: new Date(account.clock.now).toISOString(),
          image: request.image,
          env: { ...request.env },
          deleteAt: account.clock.now + request.deleteAfterSeconds * 1000,
          changedAt: account.clock.now,
        };
        account.sandboxes.push(sandbox);
        return { ok: true, value: plain(sandbox) };
      }),
      sandbox: call('sandbox', id => {
        const sandbox = live(id);
        return sandbox ? { ok: true, value: plain(sandbox) } : notFound();
      }),
      searchSandboxes: call('searchSandboxes', labels => {
        const lag = account.searchLagSeconds * 1000;
        const indexed = account.sandboxes.flatMap(sandbox => {
          // What the index knows: the state as of `lag` ago.
          const known =
            account.clock.now - sandbox.changedAt >= lag
              ? sandbox.state
              : sandbox.previous && account.clock.now - sandbox.previous.changedAt >= lag
                ? sandbox.previous.state
                : null;
          return known && known !== 'destroyed' ? [{ ...plain(sandbox), state: known }] : [];
        });
        return { ok: true, value: indexed.filter(sandbox => Object.entries(labels).every(([key, value]) => sandbox.labels[key] === value)) };
      }),
      deleteSandbox: call('deleteSandbox', id => {
        const sandbox = live(id);
        if (!sandbox) return notFound();
        change(sandbox, 'destroyed');
        return { ok: true, value: null };
      }),
      previewLink: call('previewLink', (id, port) => {
        const sandbox = live(id);
        if (!sandbox) return notFound();
        const token = `preview-${++sequence}`;
        const expiresAt = account.clock.now + account.previewTokenSeconds * 1000;
        account.previewTokens.push({ token, sandboxId: id, port, expiresAt });
        return { ok: true, value: { url: `https://${port}-${id}.preview.daytona.test`, token, expiresAt: new Date(expiresAt).toISOString() } };
      }),
      run: call('run', (id, argv) => {
        const sandbox = live(id);
        if (!sandbox) return notFound();
        if (sandbox.state !== 'started') return { ok: false, failure: { kind: 'conflict', detail: `sandbox is ${sandbox.state}` } };
        const { exitCode, output, seconds = 0 } = account.commands[argv[0] ?? ''] ?? { exitCode: 0, output: '' };
        account.clock.now += seconds * 1000;
        settle();
        if (!live(id)) return notFound();
        return { ok: true, value: { exitCode, output } };
      }),
    };
  };
  return {
    account,
    calls,
    service,
    persist,
    /** Applies what account time has made happen (a Sandbox started or deleted at its limit, a build ended). */
    settle,
    /** Moves account time. */
    advance(seconds: number) {
      account.clock.now += seconds * 1000;
    },
    /** Deletes a Sandbox from outside the Factory (the Operator, or Daytona itself). */
    deleteFromOutside(id: string) {
      const sandbox = account.sandboxes.find(item => item.id === id);
      if (sandbox && sandbox.state !== 'destroyed') change(sandbox, 'destroyed');
    },
  };
}
