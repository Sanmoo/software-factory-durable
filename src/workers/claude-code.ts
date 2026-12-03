import { arch, platform } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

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
 * Tool search stays off because, for a model id the binary does not know, it announces a native placeholder tool to the model.
 */
export const claudeCodeEnvironment: Readonly<Record<string, string>> = {
  DISABLE_AUTOUPDATER: '1',
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
  ENABLE_TOOL_SEARCH: 'false',
};
