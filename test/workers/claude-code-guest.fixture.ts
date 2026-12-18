import { readFileSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import type { ToolContext } from '../../src/sandbox/index.js';
import { productionSkillPack } from '../../src/workers/skill-pack.js';
import { nativeOwner } from '../sandbox/native-owner.fixture.js';

// What a worker on the Claude Code Harness sees of its guest and installation, shared by the process tests (claude-code-worker.fixture)
// and the Harness doubled in process (claude-code-harness.fixture). It runs no root: a test that imports only this is selected by import.
export const context: ToolContext = {
  workId: 'cc-work',
  executionId: 'cc-exec',
  invocationId: 'cc-invocation',
  role: 'builder',
  environmentRef: 'cc-env',
  bootRef: 'cc-boot',
  phaseId: 'cc-phase',
};
const production = productionSkillPack();
export const pack = production.id;
export const skill = `${production.guestDirectory}/skills/implement/SKILL.md`;
export const modelId = 'claude-factory-test';

export const baseCommit = 'a'.repeat(40);
/** What the Host's capture of the proposal prints for a round. */
export const summaryOf = (round: number) => ({
  version: 1,
  round,
  index: `/artifacts/review/r${round}/index.json`,
  indexSha256: 'e'.repeat(64),
  head: 'b'.repeat(40),
  branch: 'factory/1-x',
  base: baseCommit,
  mergeBase: baseCommit,
  counts: { entries: 0, committed: 0, staged: 0, unstaged: 0, untracked: 0, removed: 0 },
  patches: Object.fromEntries(
    ['committed', 'staged', 'unstaged'].map(name => [name, { path: `/artifacts/review/r${round}/${name}.patch`, bytes: 0, sha256: 'd'.repeat(64) }]),
  ),
  spec: null,
  instructions: null,
  changed: [],
  changedTruncated: false,
});

/** A guest disk for the fixed programs of write, edit, the pack read, Bash and the Host's capture of the proposal. */
export function guestDisk(onBash: (command: string) => Promise<void>, onRead: () => Promise<void>, lost: readonly string[]) {
  const files = new Map<string, Buffer>();
  const calls: string[] = [];
  const vm: Parameters<typeof nativeOwner>[1] = {
    exec(argv, options) {
      const reply = (exitCode: number, data?: Buffer, read = false) => ({
        async *output() {
          if (argv[0] === '/usr/bin/env') await onBash(String(argv.at(-1)));
          if (read) await onRead();
          if (data) yield { stream: 'stdout' as const, data };
        },
        result: argv[0] === '/usr/bin/env' && lost.includes(String(argv.at(-1))) ? Promise.reject(new Error('channel lost')) : Promise.resolve({ exitCode }),
      });
      const capture = /^exec \/usr\/bin\/python3 -I -S - \/workspace\/checkout \/artifacts ([0-9]+) /.exec(String(argv.at(-1)));
      if (argv[0] === '/usr/bin/env' && capture)
        return (calls.push(`capture ${capture[1]}`), reply(0, Buffer.from(JSON.stringify(summaryOf(Number(capture[1]))))));
      if (argv[0] === '/usr/bin/env') return (calls.push(`bash ${argv.at(-1)}`), reply(0, Buffer.from('bash-ran\n')));
      const [operation, path] = [argv[5]!, argv.at(-1)!];
      if (argv.length === 7) {
        calls.push(`${operation} ${path}`);
        if (operation === 'create') files.set(path, Buffer.from(String(options.stdin)));
        return reply(0);
      }
      if (operation === 'commit') {
        calls.push(`commit ${argv[6]}`);
        files.set(argv[6]!, Buffer.from(String(options.stdin)));
        return reply(0);
      }
      calls.push(`read ${operation}`);
      const local = operation.startsWith(production.guestDirectory)
        ? join(production.directory, operation.slice(production.guestDirectory.length + 1))
        : undefined;
      return reply(0, local ? readFileSync(local) : files.get(operation), true);
    },
  };
  return { files, calls, vm };
}

/** An installation root and the owner's runtime tree of each worker, `r/<boot>/w-<id>/profile/sessions`, every directory private. */
export async function installation(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'factory-cc-session-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  await chmod(root, 0o700);
  const worker = async (boot: string, id: string) => {
    const profile = join(root, 'r', boot, `w-${id}`, 'profile');
    await mkdir(join(profile, 'sessions'), { recursive: true, mode: 0o700 });
    return { profile, sessions: join(profile, 'sessions') };
  };
  return { root, worker };
}
