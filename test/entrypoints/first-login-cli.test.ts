import assert from 'node:assert/strict';
import { test, mock } from 'node:test';
import fs from 'node:fs';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
import { main } from '../../src/entrypoints/cli.js';
// The CLI loads the login on demand; loaded here, the module read is not counted as the login opening a file.
import '../../src/entrypoints/setup.js';

// Command-parser/TTY gate unit test ONLY, not a real CLI/login invocation.
test('login CLI accepts only explicit canonical root and refuses non-TTY before opening anything', async () => {
  const output: string[] = [];
  const error = mock.method(console, 'error', (...args: unknown[]) => {
    output.push(args.join(' '));
  });
  const log = mock.method(console, 'log', (...args: unknown[]) => {
    output.push(args.join(' '));
  });
  let opens = 0;
  const open = mock.method(fs, 'openSync', () => {
    opens++;
    throw new Error('CLOSED');
  });
  syncBuiltinESMExports();
  const descriptor = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');
  Object.defineProperty(process.stdin, 'isTTY', { configurable: true, value: false });
  try {
    for (const args of [
      [],
      ['--json'],
      ['--root', '.'],
      ['--root', '/tmp/../tmp'],
      ['--root', '/tmp', '--json'],
      ['--root', '/tmp', '--auth-file', 'secret'],
      ['--root', '/tmp', '--root', '/tmp'],
      ['--provider', 'openai'],
      ['--root', '/tmp'],
    ]) {
      assert.equal(await main(['login', ...args]), 2);
    }
    assert.equal(opens, 0);
    assert.ok(output.every(value => value === '{"code":"INVALID_ARGUMENTS"}'));
  } finally {
    if (descriptor) Object.defineProperty(process.stdin, 'isTTY', descriptor);
    else Reflect.deleteProperty(process.stdin, 'isTTY');
    open.mock.restore();
    error.mock.restore();
    log.mock.restore();
    syncBuiltinESMExports();
  }
});

test('the Claude Code login takes only a canonical root and a trailing --api-key, and a harness other than claude-code is not the Pi login', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'factory-login-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const output: string[] = [];
  const error = mock.method(console, 'error', (...args: unknown[]) => {
    output.push(args.join(' '));
  });
  // Every case is refused while parsing: an accepted one would stop at the terminal gate (TTY_REQUIRED), before setup-token.
  const descriptor = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');
  Object.defineProperty(process.stdin, 'isTTY', { configurable: true, value: false });
  try {
    for (const args of [
      ['--harness', 'pi', '--root', root],
      ['--harness', 'claude-code'],
      ['--harness', 'claude-code', '--root', '.'],
      ['--harness', 'claude-code', '--root', root, '--json'],
      ['--provider', 'opencode-go'],
      ['--provider', 'opencode-go', '--root', '.'],
      ['--provider', 'opencode-go', '--root', root, '--api-key'],
      ['--root', root, '--harness', 'claude-code'],
    ]) {
      assert.equal(await main(['login', ...args]), 2, JSON.stringify(args));
    }
    assert.deepEqual(output, Array(8).fill('{"code":"INVALID_ARGUMENTS"}'));
    output.length = 0;
    assert.equal(await main(['login', '--harness', 'claude-code', '--root', root, '--api-key']), 2);
    assert.equal(await main(['login', '--provider', 'opencode-go', '--root', root]), 2);
    assert.deepEqual(output, ['{"code":"TTY_REQUIRED"}', '{"code":"TTY_REQUIRED"}'], 'the accepted shapes reach the terminal gate');
  } finally {
    if (descriptor) Object.defineProperty(process.stdin, 'isTTY', descriptor);
    else Reflect.deleteProperty(process.stdin, 'isTTY');
    error.mock.restore();
  }
});
