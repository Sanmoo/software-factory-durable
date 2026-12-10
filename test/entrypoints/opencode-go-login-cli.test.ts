import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { spawn } from 'node:child_process';
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setup } from '../../src/entrypoints/setup.js';
import { ended } from '../runner/budget.js';

// `factory login --provider opencode-go` on the operator's terminal (`script` gives the CLI a pseudo-terminal).
const cli = resolve('dist/src/entrypoints/cli.js');
const key = 'oc_' + 'sk_' + 'SYNTHETIC-login-key-0123456789abcdef';
const quote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

async function installation(t: TestContext) {
  const base = await mkdtemp(join(tmpdir(), 'factory-go-login-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const { root } = await setup(join(base, 'root'));
  return { root, file: join(root, 'credentials', 'opencode-go.json') };
}

/** Runs `factory login` on a pseudo-terminal, pastes `paste` once the prompt shows, and returns the exit code and what the terminal showed. */
async function login(args: string[], paste: string): Promise<{ code: number; screen: string }> {
  const command = [process.execPath, cli, 'login', ...args].map(quote).join(' ');
  const child = spawn('script', ['-qec', command, '/dev/null'], { stdio: ['pipe', 'pipe', 'pipe'], detached: true });
  let screen = '';
  let pasted = false;
  const onOutput = (chunk: Buffer) => {
    screen += chunk.toString('utf8');
    if (!pasted && screen.includes('then press Enter')) {
      pasted = true;
      child.stdin.write(paste + '\r');
    }
  };
  child.stdout.on('data', onOutput);
  child.stderr.on('data', onOutput);
  const { code } = await ended(child, () => (pasted ? 'after the paste' : `before the prompt: ${JSON.stringify(screen)}`));
  return { code: code ?? -1, screen };
}

test('the opencode-go login saves the pasted API key without echoing it, in the private file of the Claude Code format', async t => {
  const f = await installation(t);
  const result = await login(['--provider', 'opencode-go', '--root', f.root], key);
  assert.equal(result.code, 0, result.screen);
  assert.ok(!result.screen.includes(key.slice(6)), 'the key is never shown');
  const saved = JSON.parse(await readFile(f.file, 'utf8'));
  assert.deepEqual(Object.keys(saved).sort(), ['createdAt', 'type', 'value']);
  assert.deepEqual([saved.type, saved.value], ['api-key', key]);
  assert.ok(Math.abs(Date.parse(saved.createdAt) - Date.now()) < 60_000);
  assert.equal((await stat(f.file)).mode & 0o777, 0o600);
});

test('a value that is not an OpenCode key, or a credential file others can read, exits 2 with the code only and writes nothing', async t => {
  const f = await installation(t);
  const wrong = 'sk-' + 'not-an-opencode-key-0123456789';
  const refused = await login(['--provider', 'opencode-go', '--root', f.root], wrong);
  assert.equal(refused.code, 2);
  assert.match(refused.screen, /OPENCODE_GO_CREDENTIAL_FORMAT: no credential saved/);
  assert.ok(!refused.screen.includes(wrong.slice(3)), JSON.stringify(refused.screen));
  await assert.rejects(stat(f.file));
  await writeFile(f.file, 'previous', { mode: 0o644 });
  await chmod(f.file, 0o644);
  const open = await login(['--provider', 'opencode-go', '--root', f.root], key);
  assert.equal(open.code, 2);
  assert.match(open.screen, /OPENCODE_GO_CREDENTIAL_PATH/);
  assert.ok(!open.screen.includes(key.slice(6)), JSON.stringify(open.screen));
  assert.equal(await readFile(f.file, 'utf8'), 'previous');
});
