// A Control that investigates the Retros of an installation, for the Retro integration tests. Real Control, SQLite, Retrospector session
// (the worker's own code, hosted in this process because the in-process environment only gives the shell here), real git for the clone.
// Doubled at the third-party boundary only: the model provider (a scripted `fetch`), the tracker and the repository upstream (a local
// file:// repository with a credential double).
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openControl, openStore } from './flow-storage.js';
import type {
  Control,
  ControlStatus,
  JiraOriginTracker,
  RetroOptions,
  RetroPorts,
  RetroSettings,
  RetroSummaryView,
  RetrosView,
} from '../../src/control/types.js';
import { works, type WorkRecord } from '../../src/control/durable/work-record.js';
import type { RetroReports } from '../../src/control/durable/retro-report.js';
import { createInvestigationClones, investigationEnvironmentRoot, retroOccupantKind, type InvestigationAgent } from '../../src/sandbox/index.js';
import {
  createRetrospector,
  createRetrospectorDetails,
  createRetroSessions,
  runRetrospectorAgent,
  type RetrospectorConfiguration,
  productionSkillPack,
} from '../../src/workers/index.js';
import { readRetroDocument, type RetroDocument } from '../../src/control/durable/retro.js';
import { createInProcessInvestigationEnvironment } from '../sandbox/investigation-in-process.js';
import { until } from '../runner/budget.js';
import { githubDoubles, manualClock, remoteIssue, scope, type Remote, type RemoteIssue } from './doubles.js';
import { seedRetroWorks, type SeededWork } from './retro-fixture.js';
import { hang, investigationClock, platformFetch, unavailable, type ModelTurn } from './triage-investigation-fixture.js';

const usage = { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 };
const sse = (choices: unknown[]) =>
  choices.map(choice => `data: ${JSON.stringify({ id: 'r', object: 'chat.completion.chunk', created: 1, model: 'm', choices: [choice] })}\n\n`).join('') +
  `data: ${JSON.stringify({ id: 'r', object: 'chat.completion.chunk', created: 1, model: 'm', choices: [], usage })}\n\n` +
  'data: [DONE]\n\n';
/** The response of one scripted turn: its tool calls, or its final text. */
function answer(turn: Exclude<Awaited<ReturnType<ModelTurn>>, typeof hang | typeof unavailable>, request: number): Response {
  const choices =
    typeof turn === 'string'
      ? [
          { index: 0, delta: { role: 'assistant', content: turn }, finish_reason: null },
          { index: 0, delta: {}, finish_reason: 'stop' },
        ]
      : [
          {
            index: 0,
            delta: {
              role: 'assistant',
              tool_calls: turn.map((item, index) => ({
                index,
                id: `call-${request}-${index}`,
                type: 'function',
                function: { name: item.name, arguments: JSON.stringify(item.arguments) },
              })),
            },
            finish_reason: null,
          },
          { index: 0, delta: {}, finish_reason: 'tool_calls' },
        ];
  return new Response(sse(choices), { headers: { 'Content-Type': 'text/event-stream' } });
}

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      PATH: '/usr/bin:/bin',
      HOME: cwd,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_AUTHOR_NAME: 'f',
      GIT_AUTHOR_EMAIL: 'f@x',
      GIT_COMMITTER_NAME: 'f',
      GIT_COMMITTER_EMAIL: 'f@x',
    },
  }).trim();

/** The Retrospector's profile: the Pi with an API key of a scripted provider, so the session needs no OAuth store. */
const profile = {
  id: 'pi-1.8.0' as const,
  systemPrompt: 'Factory Retrospector policy.',
  providerId: 'fixture',
  modelId: 'm',
  apiKey: 'synthetic-key',
  provider: {
    api: 'openai-completions' as const,
    baseUrl: 'https://offline.invalid',
    models: [
      {
        id: 'm',
        name: 'm',
        reasoning: false,
        input: ['text' as const],
        cost: { input: 3, output: 15, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 200000,
        maxTokens: 1000,
      },
    ],
  },
};

export const retroSettings: RetroSettings = {
  everyDays: 7,
  environment: { memoryGiB: 2, processes: 512, commandSeconds: 120 },
  repository: true,
  factory: true,
  investigatedWorks: 5,
  tickets: 3,
  investigationMinutes: 60,
  attempts: 2,
};

export async function retroWorld(
  t: { after(fn: () => Promise<void> | void): void },
  options: {
    works: readonly SeededWork[];
    /** Issues the GitHub double serves besides the Works' Tickets (the Retro issues of earlier Retros). */
    issues?: readonly RemoteIssue[];
    script: ModelTurn[];
    settings?: Partial<RetroSettings>;
    profile?: (root: string) => RetrospectorConfiguration['profile'];
    ports?: Partial<RetroPorts>;
    /** The executable repositories the Retro serves, in the configured order (default `acme/project`). */
    repositories?: readonly string[];
    /** The installation starts paused (the queue holds; nothing starts until the unpause). */
    paused?: boolean;
    /** The available repository outputs; null: none (the repository output behaves as off). */
    repositoryOutputs?: RetroOptions['repositoryOutputs'] | null;
    /** The store of the Retro reports over the installation data (default: its files); a test gives one whose write fails. */
    retroReports?: (data: string) => RetroReports;
    /** The Retro issue sources of the memory; null: none (the memory has no issues). */
    issueSources?: RetroOptions['issueSources'] | null;
    /** Consumed one per listRetroIssues: the read answers unavailable with this code; absent = the issues carrying the Retro label. */
    retroIssueListings?: Remote['retroIssueListings'];
    /** The Jira tracker composed beside GitHub, for the Jira memory and the publication of Retro Cards. */
    jira?: JiraOriginTracker;
    /** Writes more of the storage under `root` before the Control starts (a Triage request with a Verdict text, for the memory). */
    seed?: (root: string) => Promise<void>;
    /** Whether the Host can run the Retro's Investigation Environment (absent: true). */
    hostAvailable?: boolean;
  },
) {
  const dir = await mkdtemp(join(tmpdir(), 'factory-retro-inv-'));
  const root = join(dir, 'root');
  await mkdir(root, { mode: 0o700 });
  await mkdir(join(root, 'credentials'), { recursive: true, mode: 0o700 });
  // The Host root of the in-process Investigation Environment (one directory per attempt lives inside it).
  const environmentRoot = investigationEnvironmentRoot(retroOccupantKind, dir);
  await mkdir(environmentRoot, { recursive: true, mode: 0o700 });
  const ids = await seedRetroWorks(root, options.works);
  await options.seed?.(root);
  // The upstream the Retro's clone is fetched from: two commits on `main`, so "with history" is observable.
  const upstream = join(dir, 'upstream');
  await mkdir(upstream);
  git(upstream, 'init', '-q', '-b', 'main');
  await writeFile(join(upstream, 'cart.js'), 'export const total = items => items.length;\n');
  git(upstream, 'add', '.');
  git(upstream, 'commit', '-q', '-m', 'cart: first total');
  await writeFile(join(upstream, 'cart.js'), 'export const total = items => items.reduce((sum, item) => sum + item.price, 0);\n');
  git(upstream, 'commit', '-q', '-am', 'cart: sum the prices');

  const bodies: string[] = [];
  const script = [...options.script];
  globalThis.fetch = async (input: string | URL | Request, init?: RequestInit) => {
    const body = input instanceof Request ? await input.text() : String(init?.body);
    bodies[bodies.length] = body;
    const turn = (await script.shift()?.(body)) ?? 'The scripted provider has no further turn.';
    if (turn === unavailable) return new Response('{"error":{"message":"overloaded"}}', { status: 503, headers: { 'Content-Type': 'application/json' } });
    if (turn !== hang) return answer(turn, bodies.length);
    const signal = input instanceof Request ? input.signal : init?.signal;
    return new Promise<Response>((_resolve, reject) => {
      const aborted = () => reject(new DOMException('aborted', 'AbortError'));
      if (signal?.aborted) aborted();
      else signal?.addEventListener('abort', aborted, { once: true });
    });
  };
  t.after(() => void (globalThis.fetch = platformFetch));

  const agents: InvestigationAgent[] = [];
  const environment = createInProcessInvestigationEnvironment({
    occupantKind: retroOccupantKind,
    root: environmentRoot,
    // The agent of the attempt, run here: the real Retrospector agent and session over the shell this environment gives.
    launch(agent) {
      agents[agents.length] = agent;
      const lifetime = new AbortController();
      const done = runRetrospectorAgent(agent.argv.at(-1)!, { signal: lifetime.signal, shell: attempt => environment.shell(attempt) }).catch(() => {});
      return {
        async stop() {
          lifetime.abort();
          await done;
        },
      };
    },
  });
  const retrospector = createRetrospector({
    root,
    profile: options.profile?.(root) ?? profile,
    skillPack: productionSkillPack().id,
    agent: bootstrap => ({ executable: process.execPath, argv: [bootstrap], env: { PATH: '/usr/bin:/bin' } }),
  });
  const clones = createInvestigationClones({
    root,
    fetch: {
      async fetch() {
        return { token: 'retro-repository-canary', expiresAt: new Date(Date.now() + 60_000).toISOString() };
      },
      async revoke() {
        return { kind: 'revoked' };
      },
    } as unknown as Parameters<typeof createInvestigationClones>[0]['fetch'],
    remoteUrl: () => `file://${upstream}`,
  });
  const details = createRetrospectorDetails(root);
  const clock = investigationClock();
  const ports: RetroPorts = {
    release: 'release-under-test',
    environment,
    limits: { memoryGiB: 2, processes: 512, commandSeconds: 120 },
    clock: clock.clock,
    repositories: (options.repositories ?? ['acme/project']).map(repository => ({ repository, base: 'main', installationId: 2 })),
    retrospector: { start: request => retrospector.start(request), activate: request => retrospector.activate(request) },
    clones,
    sessions: createRetroSessions(root),
    usage: attempt => details.usage(attempt),
    ...options.ports,
  };
  const remote: Remote = {
    issues: [...options.works.map(work => remoteIssue(work.number)), ...(options.issues ?? [])],
    pulls: {},
    ...(options.retroIssueListings ? { retroIssueListings: options.retroIssueListings } : {}),
  };
  const github = githubDoubles(remote);
  const storagePath = join(root, 'data', 'control.sqlite');
  const retroReports = options.retroReports?.(join(root, 'data'));
  const repositories = options.repositories ?? ['acme/project'];
  const calendar = { now: Date.UTC(2026, 0, 1) };
  let requestSequence = 0;
  let current: { control: Control; stop: AbortController; running: Promise<{ kind: string }>; polling: ReturnType<typeof manualClock> } | undefined;

  /** Starts a Control over the storage of this world and waits for its first complete polling iteration. */
  async function start() {
    const polling = manualClock();
    const control = await openControl({
      storagePath,
      retroReports,
      runtimeInventory: 'empty',
      calendar: { now: () => calendar.now },
      // The repository is served by a Ticket source: a Work whose source disappeared is swept, and this world wants the Works to stay.
      access: {
        tracker: github.tracker,
        repository: github.repository,
        repositories: repositories.map(name => ({ ...scope, repository: name })),
        sources: [{ tracker: 'github', repository: repositories[0]!, discover: false }],
        ...(options.jira ? { trackers: { jira: options.jira } } : {}),
      },
      polling: { intervalSeconds: 60, clock: polling.clock },
      retro: {
        settings: { ...retroSettings, ...options.settings },
        repositories,
        repositoryOutputs:
          options.repositoryOutputs === null
            ? []
            : (options.repositoryOutputs ??
              repositories.map(repository => ({ tracker: 'github' as const, repository, retroLabel: 'factory:retro', triageRequestLabel: 'needs-triage' }))),
        issueSources:
          options.issueSources === null
            ? []
            : (options.issueSources ?? repositories.map(repository => ({ tracker: 'github' as const, repository, retroLabel: 'factory:retro' }))),
        ...(options.hostAvailable === undefined ? {} : { hostAvailable: options.hostAvailable }),
      },
      retroInvestigation: ports,
    });
    if (options.paused) await control.accept({ request_id: `pause-${++requestSequence}`, operation: 'pause', origin: 'local-cli' });
    const stop = new AbortController();
    current = { control, stop, running: polling.watch(control.run(stop.signal)), polling };
    await polling.sleeping();
  }
  async function stop() {
    if (!current || current.stop.signal.aborted) return;
    current.stop.abort();
    assert.deepEqual(await current.running, { kind: 'clean' });
  }
  t.after(async () => {
    await stop();
    await rm(dir, { recursive: true, force: true });
  });
  await start();

  /** One full polling cycle: the Retro's pass included. */
  // A cycle is driven by microtasks; the attempt the pass starts runs on a macrotask, so the wait between cycles is the runner's own.
  const poll = async () => {
    if (current!.polling.isSleeping()) current!.polling.advance();
    await current!.polling.sleeping();
  };
  const controlNow = () => current!.control;
  const retro = async (retro_id: string) => {
    const view = (await controlNow().inspect({ kind: 'retro', retro_id })) as { retro?: RetroSummaryView };
    return view.retro;
  };
  const retros = async () => ((await controlNow().inspect({ kind: 'retros' })) as RetrosView).retros;
  const status = async () => (await controlNow().inspect({ kind: 'status' })) as ControlStatus;
  const setPaused = async (operation: 'pause' | 'unpause') => {
    const receipt = await controlNow().accept({ request_id: `${operation}-${++requestSequence}`, operation, origin: 'local-cli' });
    assert.equal(receipt.kind, 'durable');
  };
  /** Advances the installation's calendar by `ms`: the schedule and the retention see the new instant on the next cycle. */
  const advance = (ms: number) => {
    calendar.now += ms;
  };
  /** Replaces fields of a Work in the stopped storage (the outcome a retention sweep leaves, a direct observation). */
  const updateWork = async (work_id: string, patch: Partial<WorkRecord>) => {
    const store = await openStore(storagePath);
    try {
      await store.session.commit(async tx => {
        const work = (await tx.doc(works, work_id, null)).work;
        if (!work) throw new Error('WORK_NOT_FOUND');
        Object.assign(work, patch);
      }, BACKGROUND_CONTEXT);
    } finally {
      await store.close();
    }
  };
  /** The first Retro the schedule registered for the repository (the world starts with eligible Works: the first one runs by itself). */
  const firstRetro = () => until('the scheduled Retro to be registered', async () => (await retros())[0]);
  /** What the probe waits for, one polling cycle at a time while it finds nothing (a cycle is driven by microtasks). */
  const waitFor = <T>(missing: string | (() => string), probe: () => Promise<T | undefined> | T | undefined): Promise<T> =>
    until(missing, async () => {
      const found = await probe();
      if (found !== undefined) return found;
      if (current!.polling.isSleeping()) await poll();
      return undefined;
    });
  /** The Retro `retro run` queued, once it reached `state`: the controller runs a cycle whenever its poller is sleeping. */
  const settled = async (retro_id: string, state: RetroSummaryView['state']) => {
    let seen = 'nothing';
    return waitFor(
      () => `the Retro to reach ${state} (last seen: ${seen}; ${bodies.length} model requests)`,
      async () => {
        const found = await retro(retro_id);
        seen = found ? `${found.state} ${found.code ?? ''}` : 'no Retro';
        return found?.state === state ? found : undefined;
      },
    );
  };

  /** The Retro once its report is stored: the completion commit leaves it pending, and the store follows that commit. */
  const reported = (retro_id: string) =>
    until('the report of the Retro to be stored', async () => {
      const found = await retro(retro_id);
      if (found?.report) return found;
      if (current!.polling.isSleeping()) await poll();
      return undefined;
    });

  return {
    dir,
    root,
    storagePath,
    upstream,
    bodies,
    agents,
    environment,
    ports,
    time: clock,
    ids,
    remote,
    github,
    start,
    stop,
    /** Starts a new Control over the same storage once the current one stopped cleanly. */
    async restart() {
      await stop();
      await start();
    },
    poll,
    retro,
    retros,
    firstRetro,
    status,
    setPaused,
    advance,
    updateWork,
    settled,
    reported,
    control: controlNow,
    waitFor,
    /** One recorded Retro document as the storage holds it (the attempts and their ends are not part of the CLI view). */
    async retroDocument(retro_id: string): Promise<RetroDocument | undefined> {
      const store = await openStore(storagePath);
      try {
        return await readRetroDocument(store.session, retro_id);
      } finally {
        await store.close();
      }
    },
    /** `factory retro run acme/project`, as the CLI asks the controller. */
    async runRetro(repository = 'acme/project') {
      const receipt = (await controlNow().accept({
        request_id: `req-${++requestSequence}`,
        operation: 'retro-run',
        repository,
        origin: 'local-cli',
      })) as {
        retro_id?: string;
        state?: string;
        works?: { work_id: string }[];
      };
      assert.ok(receipt.retro_id, JSON.stringify(receipt));
      return receipt as { retro_id: string; state: string; works: { work_id: string }[] };
    },
    /** `factory retro cancel <id>`, as the CLI asks the controller. */
    async cancelRetro(retro_id: string, requestId = `retro-cancel-${++requestSequence}`) {
      return (await controlNow().accept({ request_id: requestId, operation: 'retro-cancel', retro_id, origin: 'local-cli' })) as {
        outcome?: string;
        reason?: string | null;
        state?: string;
        code?: string | null;
        attempt?: string | null;
      };
    },
    /** `factory usage` of the installation. */
    async usage() {
      return (await controlNow().inspect({ kind: 'usage' })) as unknown as {
        retros?: { state: string; usd: number | null; items: { retro_id: string; usd: number | null }[] };
        works: { work_id: string; total: { cost?: { usd: number | null } } }[];
      };
    },
  };
}
