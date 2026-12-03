import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { readdirSync, readFileSync } from 'node:fs';
import { access, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, type TestContext } from 'node:test';
import type { ToolContext } from '../../src/sandbox/index.js';
import { skillPackGuestFiles, skillPacks } from '../../src/workers/skill-pack.js';
import { nativeOwner } from '../sandbox/native-owner.fixture.js';
import { remainingMs } from '../runner/budget.js';
import { anthropicApi, type ScriptedTurn } from './anthropic-api.fixture.js';

// The process boundary of a Builder on the Claude Code Harness: the real worker entrypoint, the pinned binary as its subprocess, the real
// owner transport and Records. Only the Anthropic API (scripted on loopback), the VM and the boot owner (this test) are doubles.
const context: ToolContext = {
  workId: 'cc-work',
  executionId: 'cc-exec',
  invocationId: 'cc-invocation',
  role: 'builder',
  environmentRef: 'cc-env',
  bootRef: 'cc-boot',
  phaseId: 'cc-phase',
};
const pack = 'factory-skills-v15';
const skill = `${skillPacks[pack].guestDirectory}/skills/implement/SKILL.md`;
const modelId = 'claude-factory-test';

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
async function decoyConfiguration(root: string) {
  const mark = join(root, 'decoy-ran');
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

/** A guest disk for the fixed programs of write, edit, the pack read and Bash. */
function guestDisk(onBash: () => Promise<void>) {
  const files = new Map<string, Buffer>();
  const calls: string[] = [];
  const vm: Parameters<typeof nativeOwner>[1] = {
    exec(argv, options) {
      const reply = (exitCode: number, data?: Buffer) => ({
        async *output() {
          if (argv[0] === '/usr/bin/env') await onBash();
          if (data) yield { stream: 'stdout' as const, data };
        },
        result: Promise.resolve({ exitCode }),
      });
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
      return reply(0, local ? readFileSync(local) : files.get(operation));
    },
  };
  return { files, calls, vm };
}

async function launch(t: TestContext, turns: ScriptedTurn[]) {
  const api = await anthropicApi(turns);
  t.after(() => api.close());
  let worker = 0;
  const subprocesses: Record<string, string>[] = [];
  // While a Bash call runs, the environment of every process under the worker (the Claude Code subprocess and its own children).
  const disk = guestDisk(async () => {
    for (const pid of descendants(worker)) subprocesses.push(await environOf(pid).catch(() => ({})));
  });
  const f = await nativeOwner(context, disk.vm, { skillPackFiles: await skillPackGuestFiles(pack), editSourceMaxBytes: 8192 });
  t.after(() => f.close());
  const decoy = await decoyConfiguration(f.root);
  const directory = join(f.root, 'profile');
  const recordsRoot = join(f.root, 'worker-records');
  for (const path of [directory, join(directory, 'sessions'), recordsRoot, join(f.root, 't'), join(f.root, 'c')]) await mkdir(path, { mode: 0o700 });
  const credentialFile = join(f.root, 'claude-code.json');
  await writeFile(credentialFile, JSON.stringify({ type: 'api-key', value: api.apiKey, createdAt: new Date().toISOString() }), { mode: 0o600 });
  // The launcher's own environment holds the other credential and a personal configuration; the worker's environment is closed.
  const saved = { ...process.env };
  t.after(() => {
    process.env = saved;
  });
  Object.assign(process.env, { CLAUDE_CODE_OAUTH_TOKEN: 'decoy-subscription-token', HOME: decoy.home, CLAUDE_CONFIG_DIR: join(decoy.home, '.claude') });
  const child = fork(fileURLToPath(new URL('../../src/entrypoints/worker.js', import.meta.url)), [], {
    execPath: process.execPath,
    env: { PATH: '', LANG: 'C', LC_ALL: 'C', NODE_DISABLE_COMPILE_CACHE: '1', TMPDIR: join(f.root, 't'), XDG_CACHE_HOME: join(f.root, 'c') },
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
    // The boot owner registers the worker's secret in its own Records before it acknowledges it.
    if (message.kind !== 'worker-secret-register') return;
    for (const value of message.values as string[]) f.records.registerSecret(value);
    child.send({ kind: 'worker-secret-ack', version: 1, id: message.id, context: message.context });
  });
  const exited = once(child, 'exit');
  child.send({
    version: 1,
    context,
    endpoint: f.owner.endpoint,
    recordsRoot,
    knownSecrets: [],
    prompt: `/implement https://example.invalid/issues/1 phase=${context.phaseId}`,
    skillPack: pack,
    skillPackFiles: await skillPackGuestFiles(pack),
    editSourceMaxBytes: 8192,
    profile: {
      harness: 'claude-code',
      directory,
      systemPrompt: 'You are the Factory Builder of this test.',
      providerId: 'anthropic',
      modelId,
      thinkingLevel: 'high',
      credentialFile,
      baseUrl: api.baseUrl,
    },
  });
  const [code] = await exited;
  return { api, f, disk, subprocesses, decoy, directory, code, output, messages };
}

/** Every file under `root` holding `value`. */
async function filesHolding(root: string, value: string) {
  const found: string[] = [];
  for (const entry of await readdir(root, { recursive: true, withFileTypes: true }))
    if (entry.isFile() && (await readFile(join(entry.parentPath, entry.name))).includes(value)) found.push(join(entry.parentPath, entry.name));
  return found;
}

test(
  'a Builder on Claude Code runs a turn whose Factory tools reach the Sandbox, with no native tool and nothing personal',
  { timeout: remainingMs() },
  async t => {
    const run = await launch(t, [
      { toolUse: { name: 'mcp__factory__write', input: { path: 'a.txt', content: 'old' } } },
      { toolUse: { name: 'mcp__factory__edit', input: { path: 'a.txt', edits: [{ oldText: 'old', newText: 'new' }] } } },
      { toolUse: { name: 'mcp__factory__read', input: { path: skill } } },
      { toolUse: { name: 'mcp__factory__bash', input: { command: 'echo bash-ran' } } },
      { toolUse: { name: 'Bash', input: { command: 'touch /tmp/native-ran' } } },
      { text: 'done' },
    ]);
    assert.equal(run.output, '');
    assert.equal(run.code, 0);
    const result = run.messages.find(message => message.kind === 'worker-result');
    assert.ok(result, JSON.stringify(run.messages));
    // The same result the Pi's Builder gives its owner.
    assert.deepEqual(Object.keys(result).sort(), ['kind', 'receipt', 'sessionFile', 'sessionTools', 'status']);
    assert.equal(result.status, 'completed');
    assert.deepEqual(result.sessionTools, ['bash', 'edit', 'read', 'write']);

    // The tools reached the Sandbox, the native one did not exist, and each result went back to the model.
    assert.deepEqual(run.disk.calls, [
      'mkdir /workspace',
      'create /workspace/a.txt',
      'read /workspace/a.txt',
      'commit /workspace/a.txt',
      `read ${skill}`,
      'bash echo bash-ran',
    ]);
    assert.equal(run.disk.files.get('/workspace/a.txt')?.toString(), 'new');
    const bodies = run.api.messages();
    assert.equal(bodies.length, 6);
    const results = bodies.map(body => JSON.stringify(body.messages.at(-1)));
    assert.match(results[1]!, /Successfully wrote to a.txt/);
    assert.match(results[2]!, /Successfully replaced/);
    assert.match(results[3]!, /name: implement/);
    assert.match(results[4]!, /bash-ran/);
    assert.match(results[5]!, /No such tool available: Bash/);

    // The announced inventory is exactly the derived set; the Factory prompt carries the pack index, and the request the expanded template.
    for (const body of bodies) {
      assert.deepEqual(body.tools?.map(item => item.name).sort(), ['mcp__factory__bash', 'mcp__factory__edit', 'mcp__factory__read', 'mcp__factory__write']);
      assert.equal(body.model, modelId);
      assert.equal(body.output_config?.effort, 'high');
    }
    const system = JSON.stringify(bodies[0]!.system);
    assert.match(system, /You are the Factory Builder of this test\./);
    assert.match(system, new RegExp(`<location>${skillPacks[pack].guestDirectory}/skills/tdd/SKILL.md</location>`));
    assert.match(JSON.stringify(bodies[0]!.messages[0]), /Start the Factory `implement` skill now for Ticket https:\/\/example\.invalid\/issues\/1/);

    // Nothing of the operator's personal configuration was loaded.
    for (const body of bodies) assert.doesNotMatch(JSON.stringify(body), /DECOY/);
    await assert.rejects(access(run.decoy.mark));

    // Exactly one credential reached the subprocess, the declared one; never the launcher's other variable or configuration.
    assert.ok(run.subprocesses.length > 0);
    for (const environment of run.subprocesses) {
      assert.equal(environment.ANTHROPIC_API_KEY, run.api.apiKey);
      assert.equal(environment.CLAUDE_CODE_OAUTH_TOKEN, undefined);
      assert.equal(environment.CLAUDE_CONFIG_DIR, join(run.directory, 'claude-code-config'));
    }
    assert.ok(run.api.requests.every(request => request.headers['x-api-key'] === run.api.apiKey));

    // The native session stays in the worker's private directory, uninterpreted; the credential never enters a record or the guest.
    assert.ok(String(result.sessionFile).startsWith(join(run.directory, 'claude-code-config') + '/'));
    await access(String(result.sessionFile));
    for (const root of [join(run.f.root, 'records'), join(run.f.root, 'worker-records')]) assert.deepEqual(await filesHolding(root, run.api.apiKey), []);
    for (const content of run.disk.files.values()) assert.equal(content.includes(run.api.apiKey), false);
  },
);

test('a response from another model than the configured one ends the activation as a model mismatch', { timeout: remainingMs() }, async t => {
  const run = await launch(t, [{ text: 'done', model: 'claude-other-model' }]);
  assert.equal(run.code, 1);
  assert.deepEqual(
    run.messages.filter(message => message.kind === 'worker-error' || message.kind === 'worker-result'),
    [{ kind: 'worker-error', code: 'WORKER_MODEL_MISMATCH' }],
  );
  assert.equal(run.api.messages().length, 1);
});
