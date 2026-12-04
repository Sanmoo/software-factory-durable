import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { lstat, open, readdir, readlink, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { arch, platform } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { privateSetupDirectory, privateSetupFile } from './factory-oauth.js';
import { claudeCodeCredentialFile, type Diagnostic } from '../contracts/index.js';

/**
 * The Claude Code binary the release ships: the native package the pinned Agent SDK brings for this platform, resolved from the
 * installation's own node_modules. The `claude` on the operator's PATH is never used. The release build ships the same package by
 * npm's `libc` gate, decided the same way.
 */
export function claudeCodeExecutable(): string {
  const report = process.report.getReport() as { header: { glibcVersionRuntime?: string } };
  const musl = platform() === 'linux' && !report.header.glibcVersionRuntime;
  const name = `@anthropic-ai/claude-agent-sdk-${platform()}-${arch()}${musl ? '-musl' : ''}`;
  return join(dirname(fileURLToPath(import.meta.resolve(`${name}/package.json`))), 'claude');
}

/**
 * Variables every Claude Code process gets: the binary never updates itself and sends nothing besides the requests to the model API.
 * Tool search stays off because, for a model id the binary does not know, it announces a native placeholder tool to the model. The
 * skills it bundles, its memory and the instruction files it would look for are off: a Factory session reads only the Factory's.
 */
export const claudeCodeEnvironment: Readonly<Record<string, string>> = {
  DISABLE_AUTOUPDATER: '1',
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
  ENABLE_TOOL_SEARCH: 'false',
  CLAUDE_CODE_DISABLE_BUNDLED_SKILLS: '1',
  CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
  CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1',
};

/**
 * Starts the Claude Code binary for the Agent SDK so that it never outlives the session: it is terminated at once when the session is aborted,
 * with no graceful window for one more request, and the kernel kills it when its worker dies, even by SIGKILL.
 */
export function spawnClaudeCode(options: { command: string; args: string[]; cwd?: string; env: NodeJS.ProcessEnv; signal: AbortSignal }, session: AbortSignal) {
  // A boot with no cgroup of its own (the Lambda's), or a worker that dies while its unit lives on, has nothing else to end the binary.
  const child = spawn('/usr/bin/setpriv', ['--pdeathsig', 'KILL', '--', options.command, ...options.args], {
    cwd: options.cwd,
    env: options.env,
    signal: options.signal,
    stdio: ['pipe', 'pipe', 'ignore'], // nothing would read a stderr pipe, which would block the binary once full
  });
  const end = () => child.kill('SIGTERM');
  session.addEventListener('abort', end, { once: true });
  child.once('exit', () => session.removeEventListener('abort', end));
  if (session.aborted) end();
  return child;
}

/** The live processes whose working directory is the Claude Code one of a worker of the installation at `root`: only the binary runs there. */
async function claudeCodeProcesses(root: string) {
  const runtime = `${await realpath(root)}/r/`;
  const found: number[] = [];
  for (const pid of (await readdir('/proc')).filter(name => /^[0-9]+$/.test(name))) {
    const cwd = await readlink(`/proc/${pid}/cwd`).catch(() => '');
    if (cwd.startsWith(runtime) && /^[^/]+\/w-[^/]+\/profile\/claude-code-work$/.test(cwd.slice(runtime.length))) found.push(Number(pid));
  }
  return found;
}

/**
 * The boot reconciliation's part for Claude Code: kills every binary the workers of an earlier controller left alive, and returns the
 * pids still alive a few seconds later. Each one keeps dispatch closed, so no new Execution is admitted beside it.
 */
export async function endSurvivingClaudeCode(root: string): Promise<number[]> {
  for (const pid of await claudeCodeProcesses(root)) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      /* already gone, or not ours: the next listing says which */
    }
  }
  for (let tries = 0; tries < 50; tries++) {
    const alive = await claudeCodeProcesses(root);
    if (alive.length === 0) return alive;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  return claudeCodeProcesses(root);
}

/** The variable that carries each kind of Claude Code credential: the subscription token `claude setup-token` makes, or an API key. */
export const claudeCodeCredentialVariables = { 'subscription-token': 'CLAUDE_CODE_OAUTH_TOKEN', 'api-key': 'ANTHROPIC_API_KEY' } as const;
const credentialSchema = z.strictObject({
  type: z.enum(['subscription-token', 'api-key']),
  value: z.string().regex(/^\S{1,4096}$/),
  createdAt: z.iso.datetime(),
});
export type ClaudeCodeCredential = z.infer<typeof credentialSchema>;

/** Reads the credential file of a Claude Code role: a private (0600) regular file of this user, never followed through a link. */
export async function readClaudeCodeCredential(path: string): Promise<ClaudeCodeCredential> {
  const invalid = () => new Error('WORKER_CREDENTIAL_INVALID');
  if (!isAbsolute(path)) throw invalid();
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => {
    throw invalid();
  });
  try {
    const info = await file.stat();
    if (!info.isFile() || info.nlink !== 1 || info.uid !== process.getuid?.() || (info.mode & 0o777) !== 0o600 || info.size > 16384) throw invalid();
    const parsed = credentialSchema.safeParse(JSON.parse(await file.readFile('utf8')));
    if (!parsed.success) throw invalid();
    return parsed.data;
  } catch {
    throw invalid();
  } finally {
    await file.close();
  }
}

// Format only, no network: the subscription token `claude setup-token` prints, or an Anthropic API key. Pasting one kind for the other fails.
const credentialFormats = {
  'subscription-token': /^sk-ant-oat\d{2}-[A-Za-z0-9_-]{20,4000}$/,
  'api-key': /^sk-ant-api\d{2}-[A-Za-z0-9_-]{20,4000}$/,
} as const;

// A subscription token from `claude setup-token` lasts one year; the doctor warns a month before.
const subscriptionWarningDays = 335;
/**
 * What `doctor` says of the Claude Code credential file, offline: present, private, of this user and in the format of its type, and for a
 * subscription token, whether it nears one year from the date the file records. The value never leaves the file.
 */
export async function claudeCodeCredentialDiagnostic(path: string, now = Date.now()): Promise<Diagnostic> {
  const login = 'Operator runs `factory login --harness claude-code --root <root>` on this host; doctor never calls the network.';
  const credential = await readClaudeCodeCredential(path).catch(() => null);
  if (!credential || !credentialFormats[credential.type].test(credential.value))
    return {
      id: 'claude-code-credential',
      status: 'blocked',
      message: 'The Claude Code credential file is missing, not a private file of this user, or not in the format of its type.',
      nextStep: login,
    };
  const days = Math.floor((now - Date.parse(credential.createdAt)) / 86_400_000);
  const aging = credential.type === 'subscription-token' && days >= subscriptionWarningDays;
  return {
    id: 'claude-code-credential',
    status: aging ? 'unverified' : 'ok',
    message: aging
      ? `The subscription token was saved ${days} days ago and lasts one year: renew it before the Executions fail.`
      : `A ${credential.type} saved ${days} days ago; its acceptance by the Harness is not tested offline.`,
    nextStep: aging ? login : 'None.',
  };
}

/**
 * Writes the installation's Claude Code credential file (0600) with the type, the value and the creation date. The root and its
 * `credentials` directory must be private (0700) directories of this user, with no link on the way; an existing file must be a private
 * file of this user, which the new one replaces. Throws CLAUDE_CODE_CREDENTIAL_FORMAT or CLAUDE_CODE_CREDENTIAL_PATH, never the value.
 */
export async function saveClaudeCodeCredential(root: string, type: ClaudeCodeCredential['type'], value: string): Promise<void> {
  if (!credentialFormats[type].test(value)) throw new Error('CLAUDE_CODE_CREDENTIAL_FORMAT');
  const credential: ClaudeCodeCredential = { type, value, createdAt: new Date().toISOString() };
  const path = join(root, claudeCodeCredentialFile);
  const temporary = join(dirname(path), `.claude-code-${randomUUID()}.json`);
  try {
    privateSetupDirectory(root);
    privateSetupDirectory(dirname(path));
    if (
      await lstat(path).then(
        () => true,
        () => false,
      )
    )
      privateSetupFile(path);
    await writeFile(temporary, JSON.stringify(credential) + '\n', { flag: 'wx', mode: 0o600 });
    privateSetupFile(temporary);
    await rename(temporary, path); // Replaces the file itself, never a link's target.
    privateSetupFile(path);
  } catch {
    await rm(temporary, { force: true });
    throw new Error('CLAUDE_CODE_CREDENTIAL_PATH');
  }
}
