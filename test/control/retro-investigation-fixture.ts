// A Control that investigates the Retros of an installation, for the Retro integration tests. Real Control, SQLite, Retrospector session
// (the worker's own code, hosted in this process because the in-process environment only gives the shell here), real git for the clone.
// Doubled at the third-party boundary only: the model provider (a scripted `fetch`), the tracker and the repository upstream (a local
// file:// repository with a credential double).
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openControl } from '../../src/control/index.js';
import type { Control, RetroPorts, RetroSettings, RetroSummaryView } from '../../src/control/types.js';
import { createInvestigationClones, type InvestigationAgent } from '../../src/sandbox/index.js';
import { createRetrospector, createRetrospectorDetails, runRetrospectorAgent, type RetrospectorConfiguration } from '../../src/workers/index.js';
import { createInProcessInvestigationEnvironment } from '../sandbox/investigation-in-process.js';
import { githubDoubles, manualClock, scope } from './doubles.js';
import { seedRetroWorks, type SeededWork } from './retro-fixture.js';
import { hang, investigationClock, unavailable, type ModelTurn } from './triage-investigation-fixture.js';

/** The Ticket source of the world: the repository is served, and nothing is discovered (no issue is listed). */
const githubSource = { tracker: 'github' as const, repository: 'acme/project', discover: false };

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
    script: ModelTurn[];
    settings?: Partial<RetroSettings>;
    profile?: (root: string) => RetrospectorConfiguration['profile'];
    ports?: Partial<RetroPorts>;
  },
) {
  const dir = await mkdtemp(join(tmpdir(), 'factory-retro-inv-'));
  const root = join(dir, 'root');
  await mkdir(root, { mode: 0o700 });
  await mkdir(join(root, 'credentials'), { recursive: true, mode: 0o700 });
  // The Host root of the in-process Investigation Environment (one directory per attempt lives inside it).
  await mkdir(join(dir, 'e'), { mode: 0o700 });
  const ids = await seedRetroWorks(root, options.works);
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
  const originalFetch = globalThis.fetch;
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
  t.after(() => void (globalThis.fetch = originalFetch));

  const agents: InvestigationAgent[] = [];
  const environment = createInProcessInvestigationEnvironment({
    occupantKind: 'retro',
    root: join(dir, 'e'),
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
    skillPack: 'factory-skills-v29',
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
    investigationMinutes: retroSettings.investigationMinutes,
    clock: clock.clock,
    repositories: [{ repository: 'acme/project', base: 'main', installationId: 2 }],
    retrospector: { start: request => retrospector.start(request), activate: request => retrospector.activate(request) },
    clones,
    usage: attempt => details.usage(attempt),
    ...options.ports,
  };
  const github = githubDoubles({ issues: [], pulls: {} });
  const polling = manualClock();
  // The seeded Works live in the installation's own storage (`<root>/data/control.sqlite`), as `seedRetroWorks` left them.
  const storagePath = join(root, 'data', 'control.sqlite');
  const control: Control = await openControl({
    storagePath,
    runtimeInventory: 'empty',
    // The repository is served by a Ticket source: a Work whose source disappeared is swept, and this world wants the Works to stay.
    access: { tracker: github.tracker, repository: github.repository, repositories: [scope], sources: [githubSource] },
    polling: { intervalSeconds: 60, clock: polling.clock },
    retro: { settings: { ...retroSettings, ...options.settings }, repositories: ['acme/project'] },
    retrospection: ports,
  });
  const stop = new AbortController();
  const running = polling.watch(control.run(stop.signal));
  t.after(async () => {
    if (!stop.signal.aborted) {
      stop.abort();
      await running;
    }
    await rm(dir, { recursive: true, force: true });
  });
  await polling.sleeping();

  /** One full polling cycle: the Retro's pass included. */
  // One cycle, then a turn of the event loop: a cycle is driven by microtasks, and the attempt the pass starts runs on a macrotask.
  const poll = async () => {
    if (polling.isSleeping()) polling.advance();
    await polling.sleeping();
    // A turn of the event loop: the attempt the pass started runs on a macrotask, and its session needs real time between cycles.
    await new Promise(resolve => setTimeout(resolve, 25));
  };
  const retro = async (retro_id: string) => {
    const view = (await control.inspect({ kind: 'retro', retro_id })) as { retro?: RetroSummaryView };
    return view.retro;
  };
  /** The Retro `retro run` registered, once it reached `state`: the controller runs a cycle whenever its poller is sleeping. */
  const settled = async (retro_id: string, state: RetroSummaryView['state']) => {
    const deadline = Date.now() + 30_000;
    let seen = 'nothing';
    for (;;) {
      const current = await retro(retro_id);
      seen = current ? `${current.state} ${current.code ?? ''}` : 'no Retro';
      if (current?.state === state) return current;
      if (Date.now() > deadline) throw new Error(`the Retro did not reach ${state} (last seen: ${seen}; ${bodies.length} model requests)`);
      if (polling.isSleeping()) await poll();
      else await new Promise(resolve => setTimeout(resolve, 10));
    }
  };

  return {
    dir,
    root,
    storagePath,
    upstream,
    bodies,
    agents,
    environment,
    ports,
    control,
    running,
    ids,
    poll,
    retro,
    settled,
    /** `factory retro run acme/project`, as the CLI asks the controller. */
    async runRetro(repository = 'acme/project') {
      const receipt = (await control.accept({ request_id: `req-${Date.now()}`, operation: 'retro-run', repository, origin: 'local-cli' })) as {
        retro_id?: string;
        state?: string;
        works?: { work_id: string }[];
      };
      assert.ok(receipt.retro_id, JSON.stringify(receipt));
      return receipt as { retro_id: string; state: string; works: { work_id: string }[] };
    },
    /** `factory usage` of the installation. */
    async usage() {
      return (await control.inspect({ kind: 'usage' })) as unknown as {
        retros?: { state: string; usd: number | null; items: { retro_id: string; usd: number | null }[] };
        works: { work_id: string; total: { cost?: { usd: number | null } } }[];
      };
    },
  };
}
