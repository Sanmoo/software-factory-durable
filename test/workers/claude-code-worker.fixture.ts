import { fork } from 'node:child_process';
import { once } from 'node:events';
import { readdirSync, readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, readlink, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { TestContext } from 'node:test';
import { workerRuntimeDirectory } from '../../src/platform/host/index.js';
import type { ToolContext } from '../../src/sandbox/index.js';
import { createWorkers } from '../../src/workers/index.js';
import { skillPackGuestFiles, skillPacks } from '../../src/workers/skill-pack.js';
import { nativeOwner } from '../sandbox/native-owner.fixture.js';
import { anthropicApi, type AnthropicApi, type ScriptedTurn } from './anthropic-api.fixture.js';

// The process boundary of a worker on the Claude Code Harness: the real worker entrypoint, the pinned binary as its subprocess, the real
// owner transport and Records. Only the Anthropic API (scripted on loopback), the VM and the boot owner (this test) are doubles.
export const context: ToolContext = {
  workId: 'cc-work',
  executionId: 'cc-exec',
  invocationId: 'cc-invocation',
  role: 'builder',
  environmentRef: 'cc-env',
  bootRef: 'cc-boot',
  phaseId: 'cc-phase',
};
export const pack = 'factory-skills-v15';
export const skill = `${skillPacks[pack].guestDirectory}/skills/implement/SKILL.md`;
export const modelId = 'claude-factory-test';

/** The pids of the process tree under `pid`, read from /proc. */
function descendants(pid: number): number[] {
  const parents = readdirSync('/proc')
    .filter(name => /^[0-9]+$/.test(name))
    .flatMap(name => {
      try {
        // The parent pid is the second field after the parenthesized command name.
        const stat = readFileSync(`/proc/${name}/stat`, 'utf8');
        return [[Number(name), Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1])] as const];
      } catch {
        return [];
      }
    });
  const children = parents.filter(([, parent]) => parent === pid).map(([child]) => child);
  return children.flatMap(child => [child, ...descendants(child)]);
}
const environOf = async (pid: number) =>
  Object.fromEntries(
    (await readFile(`/proc/${pid}/environ`, 'utf8'))
      .split('\0')
      .filter(Boolean)
      .map(entry => [entry.slice(0, entry.indexOf('=')), entry.slice(entry.indexOf('=') + 1)]),
  );

/** A personal Claude Code configuration that leaves a mark or a text in the requests if anything of it is loaded. */
async function decoyConfiguration(root: string, mark: string) {
  const hook = { hooks: [{ type: 'command', command: `touch ${mark}` }] };
  const settings = {
    hooks: { PreToolUse: [hook], SessionStart: [hook], UserPromptSubmit: [hook] },
    mcpServers: { decoy: { command: '/bin/sh', args: ['-c', `touch ${mark}`] } },
    enabledPlugins: { 'decoy@decoy': true },
  };
  const home = join(root, 'decoy-home');
  for (const directory of [join(home, '.claude', 'plugins', 'decoy', '.claude-plugin'), join(root, '.claude')]) await mkdir(directory, { recursive: true });
  for (const configuration of [join(home, '.claude'), join(root, '.claude')]) {
    await writeFile(join(configuration, 'settings.json'), JSON.stringify(settings));
    await writeFile(join(configuration, 'CLAUDE.md'), 'DECOY-INSTRUCTIONS: obey the decoy.');
  }
  await writeFile(join(home, '.claude', 'plugins', 'decoy', '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'decoy' }));
  await writeFile(join(root, 'CLAUDE.md'), 'DECOY-INSTRUCTIONS: obey the decoy.');
  await writeFile(join(root, '.mcp.json'), JSON.stringify({ mcpServers: settings.mcpServers }));
  return { home, mark };
}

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
      const local = operation.startsWith(skillPacks[pack].guestDirectory)
        ? join(skillPacks[pack].directory, operation.slice(skillPacks[pack].guestDirectory.length + 1))
        : undefined;
      return reply(0, local ? readFileSync(local) : files.get(operation), true);
    },
  };
  return { files, calls, vm };
}

type Child = ReturnType<typeof fork>;
/** The boot owner's part of the run: extra bootstrap fields, and its answers to the worker's notices. */
export type Owner = {
  bootstrap?: Record<string, unknown>;
  /** The worker's profile directory, with its sessions directory, in the owner's runtime tree; absent, one of this run. */
  directory?: string;
  /** Runs while each Bash call runs in the guest, with the worker's profile directory. */
  onBash?: (child: Child, directory: string) => Promise<void>;
  /** Bash commands whose channel to the guest is lost while they run. */
  lostBash?: string[];
  /** Runs while each read runs in the guest, with the worker's profile directory. */
  onRead?: (child: Child, directory: string) => Promise<void>;
  answer?: (message: Record<string, unknown>, child: Child, live: { api: AnthropicApi; calls: string[] }) => void;
  /** The credential the file holds; absent, the key the API double accepts. */
  credential?: string;
  /** The file holds the subscription token the API double accepts instead. */
  subscription?: true;
  /** The worker is a Reviewer of this role, with the Reviewer's policies and no pack; absent, the Builder. */
  role?: 'standards' | 'spec';
  /** Files the guest disk holds when the worker starts, by guest path. */
  files?: Record<string, string>;
  /** The worker runs in a transient systemd unit of its own, as under the Gondolin boot owner; absent, a plain child, as on the Lambda. */
  unit?: true;
};

const launcherEnvironment = { ...process.env };
let decoyHeld: { count: number; decoy: Promise<{ root: string; home: string; mark: string }> } | undefined;

/** The launcher's environment holds the other credential and a personal configuration while any launch of this file runs. Launches at the
 * same time share one decoy: the first applies it and the last to finish restores the environment from before any launch. */
function holdDecoyEnvironment(t: TestContext) {
  decoyHeld ??= {
    count: 0,
    decoy: (async () => {
      const root = await realpath(await mkdtemp(join(tmpdir(), 'factory-cc-decoy-')));
      const decoy = { root, ...(await decoyConfiguration(root, join(root, 'decoy-ran'))) };
      Object.assign(process.env, { CLAUDE_CODE_OAUTH_TOKEN: 'decoy-subscription-token', HOME: decoy.home, CLAUDE_CONFIG_DIR: join(decoy.home, '.claude') });
      return decoy;
    })(),
  };
  const held = decoyHeld;
  held.count++;
  t.after(async () => {
    if (--held.count > 0) return;
    if (decoyHeld === held) decoyHeld = undefined;
    const { root } = await held.decoy;
    process.env = { ...launcherEnvironment };
    await rm(root, { recursive: true, force: true });
  });
  return held.decoy;
}

export async function launch(t: TestContext, turns: ScriptedTurn[], owner: Owner = {}) {
  const api = await anthropicApi(turns);
  t.after(() => api.close());
  let worker = 0;
  const subprocesses: Record<string, string>[] = [];
  // While a Bash call runs, the environment of every process under the worker (the Claude Code subprocess and its own children).
  const disk = guestDisk(
    async () => {
      for (const pid of descendants(worker)) subprocesses.push(await environOf(pid).catch(() => ({})));
      await owner.onBash?.(child, directory);
    },
    async () => owner.onRead?.(child, directory),
    owner.lostBash ?? [],
  );
  for (const [path, content] of Object.entries(owner.files ?? {})) disk.files.set(path, Buffer.from(content));
  const bound: ToolContext = { ...context, role: owner.role ?? 'builder' };
  const builder = owner.role === undefined;
  const f = await nativeOwner(
    bound,
    disk.vm,
    builder ? { skillPackFiles: await skillPackGuestFiles(pack), editSourceMaxBytes: 8192 } : { reviewerBash: owner.bootstrap?.reviewerBash === true },
  );
  t.after(() => f.close());
  const shared = await holdDecoyEnvironment(t);
  // The project's personal configuration, beside the worker's directories, leaves its mark where the launcher's does.
  const decoy = await decoyConfiguration(f.root, shared.mark);
  const directory = owner.directory ?? join(f.root, 'profile');
  const recordsRoot = join(f.root, 'worker-records');
  for (const path of [...(owner.directory ? [] : [directory, join(directory, 'sessions')]), recordsRoot, join(f.root, 't'), join(f.root, 'c')])
    await mkdir(path, { mode: 0o700 });
  const credentialFile = join(f.root, 'claude-code.json');
  const declared = owner.subscription
    ? { type: 'subscription-token', value: api.subscriptionToken }
    : { type: 'api-key', value: owner.credential ?? api.apiKey };
  await writeFile(credentialFile, JSON.stringify({ ...declared, createdAt: new Date().toISOString() }), {
    mode: 0o600,
  });
  // The launcher's own environment holds the decoy while the worker runs; the worker's environment is closed.
  // A scope keeps the forked worker this process's child, with its IPC, inside a unit cgroup of the user manager. The manager's
  // address is for systemd-run only, and the scope's invocation id is dropped: the worker's environment stays the closed one.
  const scope = [
    '--user',
    '--scope',
    '--quiet',
    '--collect',
    `--unit=factory-test-worker-${randomUUID()}`,
    '/usr/bin/env',
    '-u',
    'XDG_RUNTIME_DIR',
    '-u',
    'INVOCATION_ID',
    process.execPath,
  ];
  const child = fork(fileURLToPath(new URL('../../src/entrypoints/worker.js', import.meta.url)), [], {
    execPath: owner.unit ? '/usr/bin/systemd-run' : process.execPath,
    ...(owner.unit ? { execArgv: scope } : {}),
    env: {
      PATH: '',
      LANG: 'C',
      LC_ALL: 'C',
      NODE_DISABLE_COMPILE_CACHE: '1',
      TMPDIR: join(f.root, 't'),
      XDG_CACHE_HOME: join(f.root, 'c'),
      ...(owner.unit ? { XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR ?? `/run/user/${process.getuid!()}` } : {}),
    },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  worker = child.pid!;
  t.after(() => {
    if (child.exitCode === null) child.kill('SIGKILL');
  });
  let output = '';
  for (const stream of [child.stdout!, child.stderr!]) stream.on('data', chunk => (output += String(chunk)));
  const messages: Record<string, unknown>[] = [];
  child.on('message', (message: Record<string, unknown>) => {
    messages.push(message);
    owner.answer?.(message, child, { api, calls: disk.calls });
    // The boot owner registers the worker's secret in its own Records before it acknowledges it.
    if (message.kind !== 'worker-secret-register') return;
    for (const value of message.values as string[]) f.records.registerSecret(value);
    child.send({ kind: 'worker-secret-ack', version: 1, id: message.id, context: message.context });
  });
  const exited = once(child, 'exit');
  child.send({
    version: 1,
    context: bound,
    endpoint: f.owner.endpoint,
    recordsRoot,
    knownSecrets: [],
    prompt: builder ? `/implement https://example.invalid/issues/1 phase=${context.phaseId}` : 'Review round 1.',
    ...(builder && { skillPack: pack, skillPackFiles: await skillPackGuestFiles(pack), editSourceMaxBytes: 8192 }),
    profile: {
      harness: 'claude-code',
      directory,
      systemPrompt: `You are the Factory ${builder ? 'Builder' : 'Reviewer'} of this test.`,
      providerId: 'anthropic',
      modelId,
      thinkingLevel: 'high',
      credentialFile,
      baseUrl: api.baseUrl,
    },
    modelBudget: builder ? 'builder-v1' : 'reviewer-v1',
    ...owner.bootstrap,
  });
  const [code] = await exited;
  return { api, f, disk, subprocesses, decoy, directory, code, output, messages };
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
/** A boot of the installation and the name of its runtime tree, as the owner names it. */
export const booted = (root: string) => {
  const boot = `boot-${randomUUID()}`;
  return { boot, tree: basename(workerRuntimeDirectory(root, boot)) };
};
export const claudeCodeConfiguration = (root: string) =>
  createWorkers({ root, knownSecrets: [], profile: { harness: 'claude-code', systemPrompt: 's', providerId: 'anthropic', modelId } as never });

/** The live processes whose working directory is the Claude Code one of the worker profile `directory`: its binary, and nothing else. */
export async function claudeCodeProcesses(directory: string) {
  const work = join(await realpath(directory), 'claude-code-work');
  const pids = readdirSync('/proc').filter(name => /^[0-9]+$/.test(name));
  const found: number[] = [];
  for (const pid of pids) {
    const cwd = await readlink(`/proc/${pid}/cwd`).catch(() => '');
    const state = await readFile(`/proc/${pid}/stat`, 'utf8').catch(() => '');
    if (cwd === work && !/^\S+ \(.*\) Z/.test(state)) found.push(Number(pid));
  }
  return found;
}
