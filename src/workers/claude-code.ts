import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { arch, platform } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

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
