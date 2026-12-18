import { chmod, mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { nativeOwner } from '../sandbox/native-owner.fixture.js';
import { piProfileId } from '../../src/contracts/index.js';
import type { ToolContext } from '../../src/sandbox/index.js';
import { createRecords } from '../../src/records/index.js';
import { createSandbox } from '../../src/sandbox/index.js';
import { createWorkerSession } from './pi-session.fixture.js';
import { containsSecret } from '../../src/workers/secret-scan.js';
import { productionSkillPack } from '../../src/workers/index.js';
import { offlineProvider } from './offline-session.fixture.js';

// The pack the Workers load: the one pack of the release.
const productionPack = productionSkillPack().id;

// A Builder's preserved session continued: the offline provider, the installation's worker trees and the first activation by import,
// shared by the worker process test (session-continuation.test.ts) and the session test (session-continuation-session.test.ts).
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

export async function installation(t: { after(fn: () => Promise<void>): void }) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'factory-session-')));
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
/** The first activation by import: the Builder asks, Control records the answer, and its session is preserved. */
export async function askBuilder(t: TestContext, paths: { directory: string; profile: string }, context: ToolContext) {
  const f = await nativeOwner(context, {
    exec() {
      return { async *output() {}, result: Promise.resolve({ exitCode: 0 }) };
    },
  });
  t.after(() => f.close());
  offlineProvider(t, () => ({
    toolCalls: [{ id: 'ask-1', name: 'ask_user', arguments: { question: 'Which file name should the smoke doc use?', context: 'The Ticket names no file.' } }],
  }));
  const recordsRoot = join(paths.directory, 'records');
  const records = await createRecords({ root: recordsRoot });
  for (const secret of ['synthetic-secret', 'synthetic-key']) records.registerSecret(secret);
  const session = createWorkerSession({
    profile: { id: piProfileId, directory: paths.profile, systemPrompt: 'Builder continuation fixture.', ...provider },
    records,
    sandbox: createSandbox({ adapter: 'lambda', root: f.root, toolEndpoint: f.owner.endpoint }),
    questions: { send: async () => ({ status: 'recorded' }), containsSecret: text => containsSecret(text, ['synthetic-secret', 'synthetic-key']) },
  });
  const result = await session.activate({ context, prompt: 'Implement the Ticket.', signal: f.authority.signal, skillPack: productionPack });
  return { recordsRoot, result };
}
export const context = (n: number): ToolContext => ({
  workId: 'continue-work',
  executionId: `exec-${n}`,
  invocationId: `builder-${n}`,
  role: 'builder',
  environmentRef: 'env-c',
  bootRef: `boot-${n}`,
  phaseId: 'p',
});
