import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readdir, readlink, realpath } from 'node:fs/promises';
import { arch, platform } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { readCredentialFile, saveCredentialFile } from './credential-file.js';
import { claudeCodeCredentialFile, claudeCodeCredentialFormats } from '../contracts/index.js';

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
 * The most tokens of one tool result the binary hands to the model, set in `MAX_MCP_OUTPUT_TOKENS`. The rule: no less than the byte
 * limit of the Factory `read` (`reviewerReadLineBytes`) counted at the worst case of one token per byte, with a margin. The binary counts
 * a result in tokens, and a window of JSON full of hashes and ids costs far more of them than prose of the same size.
 */
export const mcpOutputTokens = 100_000;

/**
 * The most characters of one Factory tool result the binary relays to the model, declared on each tool (`anthropic/maxResultSizeChars`).
 * Without the declaration the binary keeps any MCP result over 50,000 characters from the model and relays a pointer to a file with a
 * preview of 2 KB, which is less than the 51,200 bytes a `read` window can hold. The rule is the one of `mcpOutputTokens`: no less than
 * the byte limit of the `read`, with a margin (a character is never more than a byte).
 *
 * The guarantee that a window arrives whole comes from these two limits. The binary also tells the session when it withheld a result
 * (the pointer is the text of the result), and the session then counts that read as failed instead of covered.
 */
export const mcpResultChars = 100_000;

/**
 * Variables every Claude Code process gets: the binary never updates itself and sends nothing besides the requests to the model API.
 * Tool search stays off because, for a model id the binary does not know, it announces a native placeholder tool to the model. The
 * skills it bundles, its memory and the instruction files it would look for are off: a Factory session reads only the Factory's. The
 * ceiling on a tool result is the one a whole window of the Factory `read` needs.
 */
export const claudeCodeEnvironment: Readonly<Record<string, string>> = {
  DISABLE_AUTOUPDATER: '1',
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
  ENABLE_TOOL_SEARCH: 'false',
  CLAUDE_CODE_DISABLE_BUNDLED_SKILLS: '1',
  CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
  CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1',
  MAX_MCP_OUTPUT_TOKENS: String(mcpOutputTokens),
};

/**
 * Starts the Claude Code binary for the Agent SDK so that it never outlives the session: it is terminated at once when the session is aborted,
 * with no graceful window for one more request, and the kernel kills it when its worker dies, even by SIGKILL.
 */
export function spawnClaudeCode(options: { command: string; args: string[]; cwd?: string; env: NodeJS.ProcessEnv; signal: AbortSignal }, session: AbortSignal) {
  // A boot with no cgroup of its own (the Lambda's), or a worker that dies while its unit lives on, has nothing else to end the binary.
  // util-linux installs it in /usr/bin on Debian-like hosts and in /bin on Alpine.
  const child = spawn(existsSync('/usr/bin/setpriv') ? '/usr/bin/setpriv' : '/bin/setpriv', ['--pdeathsig', 'KILL', '--', options.command, ...options.args], {
    cwd: options.cwd,
    env: options.env,
    signal: options.signal,
    stdio: ['pipe', 'pipe', 'ignore'], // nothing would read a stderr pipe, which would block the binary once full
  });
  // SIGKILL: on SIGTERM the binary cancels the running tool call and may still send its rejection to the model before it exits.
  const end = () => child.kill('SIGKILL');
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
export const readClaudeCodeCredential = (path: string): Promise<ClaudeCodeCredential> => readCredentialFile(path, credentialSchema);

/**
 * Writes the installation's Claude Code credential file (0600) with the type, the value and the creation date. The root and its
 * `credentials` directory must be private (0700) directories of this user, with no link on the way; an existing file must be a private
 * file of this user, which the new one replaces. Throws CLAUDE_CODE_CREDENTIAL_FORMAT or CLAUDE_CODE_CREDENTIAL_PATH, never the value.
 */
export async function saveClaudeCodeCredential(root: string, type: ClaudeCodeCredential['type'], value: string): Promise<void> {
  if (!claudeCodeCredentialFormats[type].test(value)) throw new Error('CLAUDE_CODE_CREDENTIAL_FORMAT');
  const credential: ClaudeCodeCredential = { type, value, createdAt: new Date().toISOString() };
  await saveCredentialFile(root, claudeCodeCredentialFile, credential, 'CLAUDE_CODE_CREDENTIAL_PATH');
}
