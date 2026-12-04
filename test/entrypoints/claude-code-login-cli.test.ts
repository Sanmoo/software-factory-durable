import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { spawn, spawnSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { ended, remainingMs } from '../runner/budget.js';

// A local executable stands in for the release's Claude Code binary; `script` gives the CLI the operator's terminal.
const cli = resolve('dist/src/entrypoints/cli.js');
const hooks = resolve('dist/test/entrypoints/claude-code-binary-hooks.js');
const token = 'sk-ant-oat01-' + 'a'.repeat(80) + '-bBcC_9AA';
const apiKey = 'sk-ant-api03-' + 'k'.repeat(90) + 'AA';
const quote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

async function installation(t: TestContext) {
  const base = await mkdtemp(join(tmpdir(), 'factory-cc-login-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const root = join(base, 'root');
  assert.equal(spawnSync(process.execPath, [cli, 'setup', '--root', root, '--json'], { timeout: remainingMs() }).status, 0);
  const fake = join(base, 'fake');
  await mkdir(fake);
  const trace = join(base, 'trace');
  await writeFile(trace, '');
  // The fake prints a decoy token: the command must never read the binary's output.
  await writeFile(
    join(fake, 'claude'),
    `#!${process.execPath}\nimport { appendFileSync } from 'node:fs';\nappendFileSync(${JSON.stringify(trace)}, JSON.stringify({ argv: process.argv.slice(2), tty: process.stdin.isTTY === true && process.stdout.isTTY === true }) + '\\n');\nconsole.log('sk-ant-oat01-DECOY');\n`,
    { mode: 0o755 },
  );
  return { root, fake, trace, file: join(root, 'credentials', 'claude-code.json') };
}

/** Runs `factory login` on a pseudo-terminal, pastes `paste` once the prompt shows, and returns the exit code and what the terminal showed. */
async function login(fake: string, args: string[], paste?: string): Promise<{ code: number; screen: string }> {
  const command = [process.execPath, '--import', hooks, cli, 'login', ...args].map(quote).join(' ');
  const child = spawn('script', ['-qec', command, '/dev/null'], {
    env: { ...process.env, FAKE_CLAUDE_CODE_PACKAGE: fake },
    stdio: ['pipe', 'pipe', 'pipe'],
    detached: true,
  });
  let screen = '';
  let pasted = false;
  const onOutput = (chunk: Buffer) => {
    screen += chunk.toString('utf8');
    if (paste !== undefined && !pasted && screen.includes('then press Enter')) {
      pasted = true;
      child.stdin.write(paste + '\r');
    }
  };
  child.stdout.on('data', onOutput);
  child.stderr.on('data', onOutput);
  const { code } = await ended(child, () => (pasted ? 'after the paste' : `before the prompt: ${JSON.stringify(screen)}`));
  return { code: code ?? -1, screen };
}

const traces = async (trace: string) =>
  (await readFile(trace, 'utf8'))
    .split('\n')
    .filter(Boolean)
    .map(line => JSON.parse(line));

test('the subscription login runs setup-token on the terminal, then saves the pasted token without echoing it', async t => {
  const f = await installation(t);
  const result = await login(f.fake, ['--harness', 'claude-code', '--root', f.root], token);
  assert.equal(result.code, 0, result.screen);
  assert.deepEqual(await traces(f.trace), [{ argv: ['setup-token'], tty: true }]);
  assert.ok(!result.screen.includes(token.slice(13)), 'the token is never shown');
  const saved = JSON.parse(await readFile(f.file, 'utf8'));
  assert.deepEqual(Object.keys(saved).sort(), ['createdAt', 'type', 'value']);
  assert.equal(saved.type, 'subscription-token');
  assert.equal(saved.value, token);
  assert.ok(Math.abs(Date.parse(saved.createdAt) - Date.now()) < 60_000);
  assert.equal((await stat(f.file)).mode & 0o777, 0o600);
});

test('the API key login saves the pasted key without running setup-token, and a second login replaces a private file', async t => {
  const f = await installation(t);
  assert.equal((await login(f.fake, ['--harness', 'claude-code', '--root', f.root], token)).code, 0);
  const result = await login(f.fake, ['--harness', 'claude-code', '--root', f.root, '--api-key'], apiKey);
  assert.equal(result.code, 0, result.screen);
  assert.equal((await traces(f.trace)).length, 1, 'setup-token ran only for the subscription');
  assert.ok(!result.screen.includes(apiKey.slice(13)));
  const saved = JSON.parse(await readFile(f.file, 'utf8'));
  assert.equal(saved.type, 'api-key');
  assert.equal(saved.value, apiKey);
  assert.equal((await stat(f.file)).mode & 0o777, 0o600);
});

test('a value of the wrong format, an open existing file, an open credentials directory or a link is refused without writing', async t => {
  const f = await installation(t);
  for (const paste of ['not-a-token', apiKey]) {
    const result = await login(f.fake, ['--harness', 'claude-code', '--root', f.root], paste);
    assert.equal(result.code, 2);
    assert.match(result.screen, /CLAUDE_CODE_CREDENTIAL_FORMAT/);
    assert.ok(!result.screen.includes(paste.slice(13) || paste), JSON.stringify(result.screen));
    await assert.rejects(stat(f.file));
  }
  await writeFile(f.file, 'previous', { mode: 0o644 });
  await chmod(f.file, 0o644);
  assert.match((await login(f.fake, ['--harness', 'claude-code', '--root', f.root, '--api-key'], apiKey)).screen, /CLAUDE_CODE_CREDENTIAL_PATH/);
  assert.equal(await readFile(f.file, 'utf8'), 'previous');
  await rm(f.file);
  await chmod(join(f.root, 'credentials'), 0o755);
  const open = await login(f.fake, ['--harness', 'claude-code', '--root', f.root, '--api-key'], apiKey);
  assert.equal(open.code, 2);
  assert.match(open.screen, /CLAUDE_CODE_CREDENTIAL_PATH/);
  await assert.rejects(stat(f.file));
  const elsewhere = join(f.root, '..', 'elsewhere');
  await mkdir(elsewhere, { mode: 0o700 });
  await symlink(join(elsewhere, 'claude-code.json'), f.file);
  const linked = await login(f.fake, ['--harness', 'claude-code', '--root', f.root, '--api-key'], apiKey);
  assert.match(linked.screen, /CLAUDE_CODE_CREDENTIAL_PATH/);
  await assert.rejects(stat(join(elsewhere, 'claude-code.json')));
});

test('login arguments: the Pi login is unchanged, and the Claude Code login takes only a canonical root and --api-key', async t => {
  const f = await installation(t);
  for (const args of [
    ['--harness', 'pi', '--root', f.root],
    ['--harness', 'claude-code'],
    ['--harness', 'claude-code', '--root', '.'],
    ['--harness', 'claude-code', '--root', f.root, '--json'],
    ['--root', f.root, '--harness', 'claude-code'],
  ]) {
    const result = await login(f.fake, args);
    assert.equal(result.code, 2);
    assert.match(result.screen, /INVALID_ARGUMENTS/);
  }
  assert.deepEqual(await traces(f.trace), []);
});
