import { chmod, mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { copyPreservedSession } from '../../src/platform/host/index.js';
import { createRecords } from '../../src/records/index.js';
import type { ToolContext } from '../../src/sandbox/index.js';
import { createSandbox } from '../../src/sandbox/index.js';
import { piProfileId } from '../../src/contracts/index.js';
import { createWorkerSession } from './pi-session.fixture.js';
import type { TicketCapture } from '../../src/workers/read-ticket.js';
import { productionSkillPack } from '../../src/workers/index.js';
import { nativeOwner } from '../sandbox/native-owner.fixture.js';
import { offlineProvider } from './offline-session.fixture.js';

// The pack the Workers load: the one pack of the release.
const productionPack = productionSkillPack().id;

// A Builder's planned boot swap: the offline provider, the installation's worker trees and the Builder session by import, shared by the
// worker process test (session-boot-swap.test.ts) and the session test (session-boot-swap-session.test.ts).
export const provider = {
  providerId: 'offline-fixture',
  modelId: 'reader',
  apiKey: 'synthetic-key',
  provider: {
    api: 'openai-completions' as const,
    baseUrl: 'https://offline.invalid',
    models: [
      {
        id: 'reader',
        name: 'Reader',
        reasoning: false,
        input: ['text' as const],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 100000,
        maxTokens: 1000,
      },
    ],
  },
};
export const context = (n: number): ToolContext => ({
  workId: 'swap-work',
  executionId: 'exec-1',
  invocationId: `builder-${n}`,
  role: 'builder',
  environmentRef: 'env-c',
  bootRef: `boot-${n}`,
  phaseId: 'p',
});

export async function installation(t: { after(fn: () => Promise<void>): void }) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'factory-swap-session-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  await chmod(root, 0o700);
  const worker = async (boot: string, id: string) => {
    const directory = join(root, 'r', boot, `w-${id}`);
    for (const path of [
      join(root, 'r'),
      join(root, 'r', boot),
      directory,
      join(directory, 'profile'),
      join(directory, 'profile', 'sessions'),
      join(directory, 't'),
      join(directory, 'c'),
      join(directory, 'records'),
    ]) {
      await mkdir(path, { recursive: true, mode: 0o700 });
      await chmod(path, 0o700);
    }
    return { directory, profile: join(directory, 'profile'), sessions: join(directory, 'profile', 'sessions') };
  };
  return { root, worker };
}

/** The same Builder session by import, never told of a swap: the boot-swap notice only crosses the worker's IPC. */
export async function runSession(
  t: TestContext,
  paths: { directory: string; profile: string },
  toolContext: ToolContext,
  prompt: string,
  continuedSession?: Awaited<ReturnType<typeof copyPreservedSession>>,
  served: { ticket?: TicketCapture } = {},
) {
  const executed: string[] = [];
  const f = await nativeOwner(toolContext, {
    exec(argv: readonly string[]) {
      executed.push(argv.join(' '));
      return { async *output() {}, result: Promise.resolve({ exitCode: 0 }) };
    },
  });
  t.after(() => f.close());
  const requests: { continuing: boolean; earlierCommand: boolean; earlierResult: boolean }[] = [];
  offlineProvider(t, body => {
    const continuing = body.includes('Factory continuation of the SAME session after a planned boot swap');
    requests.push({ continuing, earlierCommand: body.includes('make long-build'), earlierResult: body.includes('"role":"tool"') });
    return continuing ? { text: 'Continued after the swap.' } : { toolCalls: [{ id: 'bash-long', name: 'bash', arguments: { command: 'make long-build' } }] };
  });
  const records = await createRecords({ root: join(paths.directory, 'records') });
  for (const secret of ['synthetic-secret', 'synthetic-key']) records.registerSecret(secret);
  const session = createWorkerSession({
    profile: { id: piProfileId, directory: paths.profile, systemPrompt: 'Builder swap fixture.', ...provider },
    records,
    sandbox: createSandbox({ adapter: 'lambda', root: f.root, toolEndpoint: f.owner.endpoint }),
    questions: { send: async () => ({ status: 'recorded' }), containsSecret: () => false },
    bootSwap: new AbortController().signal,
  });
  const result = await session.activate({
    context: toolContext,
    prompt,
    signal: f.authority.signal,
    skillPack: productionPack,
    ...(continuedSession ? { continuedSession } : {}),
    ...served,
  });
  return { executed, requests, result };
}
