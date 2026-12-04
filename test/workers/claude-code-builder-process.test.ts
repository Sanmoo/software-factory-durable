import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { readdirSync, readFileSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { access, chmod, mkdir, mkdtemp, readFile, readdir, readlink, realpath, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, type TestContext } from 'node:test';
import { claudeCodeProfileId } from '../../src/contracts/index.js';
import { copyPreservedSession, observePreservedSession, recordWorkerLaunch, workerRuntimeDirectory } from '../../src/platform/host/index.js';
import type { ToolContext } from '../../src/sandbox/index.js';
import { createWorkers } from '../../src/workers/index.js';
import { sdkProfile } from '../../src/workers/sdk-profile.js';
import { skillPackGuestFiles, skillPacks } from '../../src/workers/skill-pack.js';
import { nativeOwner } from '../sandbox/native-owner.fixture.js';
import { remainingMs, untilHolds } from '../runner/budget.js';
import { anthropicApi, type AnthropicApi, type ScriptedTurn } from './anthropic-api.fixture.js';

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

const baseCommit = 'a'.repeat(40);
/** What the Host's capture of the proposal prints for a round. */
const summaryOf = (round: number) => ({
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
      return reply(0, local ? readFileSync(local) : files.get(operation));
    },
  };
  return { files, calls, vm };
}

type Child = ReturnType<typeof fork>;
/** The boot owner's part of the run: extra bootstrap fields, and its answers to the worker's notices. */
type Owner = {
  bootstrap?: Record<string, unknown>;
  /** The worker's profile directory, with its sessions directory, in the owner's runtime tree; absent, one of this run. */
  directory?: string;
  /** Runs while each Bash call runs in the guest, with the worker's profile directory. */
  onBash?: (child: Child, directory: string) => Promise<void>;
  answer?: (message: Record<string, unknown>, child: Child, live: { api: AnthropicApi; calls: string[] }) => void;
  /** The credential the file holds; absent, the key the API double accepts. */
  credential?: string;
  /** The file holds the subscription token the API double accepts instead. */
  subscription?: true;
  /** The worker runs in a transient systemd unit of its own, as under the Gondolin boot owner; absent, a plain child, as on the Lambda. */
  unit?: true;
};

async function launch(t: TestContext, turns: ScriptedTurn[], owner: Owner = {}) {
  const api = await anthropicApi(turns);
  t.after(() => api.close());
  let worker = 0;
  const subprocesses: Record<string, string>[] = [];
  // While a Bash call runs, the environment of every process under the worker (the Claude Code subprocess and its own children).
  const disk = guestDisk(async () => {
    for (const pid of descendants(worker)) subprocesses.push(await environOf(pid).catch(() => ({})));
    await owner.onBash?.(child, directory);
  });
  const f = await nativeOwner(context, disk.vm, { skillPackFiles: await skillPackGuestFiles(pack), editSourceMaxBytes: 8192 });
  t.after(() => f.close());
  const decoy = await decoyConfiguration(f.root);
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
  // The launcher's own environment holds the other credential and a personal configuration; the worker's environment is closed.
  const saved = { ...process.env };
  t.after(() => {
    process.env = saved;
  });
  Object.assign(process.env, { CLAUDE_CODE_OAUTH_TOKEN: 'decoy-subscription-token', HOME: decoy.home, CLAUDE_CONFIG_DIR: join(decoy.home, '.claude') });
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
    modelBudget: 'builder-v1',
    ...owner.bootstrap,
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
    assert.deepEqual(result.sessionTools, ['ask_user', 'bash', 'edit', 'read', 'write']);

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
      assert.deepEqual(body.tools?.map(item => item.name).sort(), [
        'mcp__factory__ask_user',
        'mcp__factory__bash',
        'mcp__factory__edit',
        'mcp__factory__read',
        'mcp__factory__write',
      ]);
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

    // The native session is left, uninterpreted, in the worker's sessions directory under its id; the credential never enters a record or the guest.
    assert.match(String(result.sessionFile), new RegExp(`^${join(run.directory, 'sessions')}/[0-9a-f-]{36}\\.jsonl$`));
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

test('a credential the Harness refuses ends the activation as a refused credential, without waiting for the retries', { timeout: remainingMs() }, async t => {
  const run = await launch(t, [{ text: 'never answered' }], { credential: 'sk-ant-api03-' + 'refused' });
  assert.equal(run.code, 0);
  const result = run.messages.find(message => message.kind === 'worker-result');
  assert.deepEqual([result?.status, result?.harnessFailure], ['interrupted', 'credential-refused'], JSON.stringify(run.messages));
  // The binary retries a 401 ten times over minutes; the worker ends the session at the first retry, while the abort reaches the binary.
  const requests = run.api.messages().length;
  assert.ok(requests >= 1 && requests < 6, String(requests));
  assert.ok(run.api.requests.every(request => request.headers['x-api-key'] === 'sk-ant-api03-' + 'refused'));
});

test('a quota the subscription ran out of ends the activation as a quota limit with its reset, without retrying', { timeout: remainingMs() }, async t => {
  const resetsAt = Math.floor(Date.now() / 1000) + 7200;
  const run = await launch(t, [{ quota: resetsAt }], { subscription: true });
  assert.equal(run.code, 0);
  const result = run.messages.find(message => message.kind === 'worker-result');
  assert.deepEqual(
    [result?.status, result?.harnessFailure, result?.quotaResetsAt],
    ['interrupted', 'quota-limit', new Date(resetsAt * 1000).toISOString()],
    JSON.stringify(run.messages),
  );
  assert.equal(run.api.messages().length, 1);
});

test('a Builder whose request ran in the paid overage of the subscription says so in its result', { timeout: remainingMs() }, async t => {
  const run = await launch(t, [{ text: 'done', overage: true }], { subscription: true });
  assert.equal(run.code, 0);
  const result = run.messages.find(message => message.kind === 'worker-result');
  assert.deepEqual([result?.status, result?.overage], ['completed', true], JSON.stringify(run.messages));
});

/** The repository's adjustment of `builder-v1` the owner passes, with the release's per-request timeout. */
const budget = (requests: number, tools: number) => ({ builderBudget: { requests, tools, deadlineMs: 60 * 60 * 1000 } });
const bash = (command: string): ScriptedTurn => ({ toolUse: { name: 'mcp__factory__bash', input: { command } } });

test('a tool call past the budget is refused before it runs and closes the session with the Pi end code', { timeout: remainingMs() }, async t => {
  const run = await launch(t, [bash('echo one'), bash('echo two'), { text: 'never' }], { bootstrap: budget(150, 1) });
  assert.equal(run.output, '');
  const result = resultOf(run);
  assert.deepEqual([result.status, result.budgetExhausted], ['interrupted', 'tools'], JSON.stringify(run.messages));
  assert.deepEqual(run.disk.calls, ['bash echo one']);
  assert.equal(run.api.messages().length, 2);
});

test('a tool call whose input passes the tool byte bound is refused before it runs and closes the session', { timeout: remainingMs() }, async t => {
  const run = await launch(t, [{ toolUse: { name: 'mcp__factory__write', input: { path: 'a.txt', content: 'x'.repeat(300_000) } } }, { text: 'never' }]);
  const result = resultOf(run);
  assert.deepEqual([result.status, result.limitExceeded], ['interrupted', 'tool-bytes'], JSON.stringify(run.messages));
  assert.deepEqual(run.disk.calls, []);
  assert.equal(run.api.messages().length, 1);
});

test(
  'requests to the model are counted from the observed responses: the session passes the limit by at most one request',
  { timeout: remainingMs() },
  async t => {
    const run = await launch(t, [bash('echo 1'), bash('echo 2'), bash('echo 3'), bash('echo 4'), { text: 'never' }], { bootstrap: budget(2, 300) });
    const result = resultOf(run);
    assert.deepEqual([result.status, result.budgetExhausted], ['interrupted', 'requests'], JSON.stringify(run.messages));
    assert.ok(run.api.messages().length <= 3, String(run.api.messages().length));
    assert.deepEqual(run.disk.calls, ['bash echo 1', 'bash echo 2']);
  },
);

/** The usage file the worker of profile `directory` keeps: one line per response and one per ended turn. */
/** A boot of the installation and the name of its runtime tree, as the owner names it. */
const booted = (root: string) => {
  const boot = `boot-${randomUUID()}`;
  return { boot, tree: basename(workerRuntimeDirectory(root, boot)) };
};
const usageFile = (directory: string) => join(directory, 'usage', 'claude-code.jsonl');

test(
  "the usage of each response is read from the worker's own file, with the token fields of today and the Harness cost estimate",
  { timeout: remainingMs() },
  async t => {
    const installed = await installation(t);
    const { boot, tree } = booted(installed.root);
    const first = await installed.worker(tree, 'aaaa');
    const run = await launch(t, [bash('echo 1'), bash('echo 2'), { text: 'done' }], { directory: first.profile });
    const result = resultOf(run);
    assert.equal(result.status, 'completed');
    const ref = await observePreservedSession(installed.root, first.sessions, result.sessionFile, result.sessionTools, launched);
    assert.ok(ref);
    const workers = claudeCodeConfiguration(installed.root);
    const usage = await workers.observeUsage({ workId: context.workId, boot, session: { ref: ref.ref, sha256: ref.sha256 } });
    assert.equal(usage.state, 'read', JSON.stringify(usage));
    assert.ok(usage.state === 'read');
    assert.deepEqual([usage.sessionId, usage.integrity, usage.malformed], [ref.sessionId, 'verified', 0]);
    assert.deepEqual(
      usage.entries.map(entry => [entry.id, entry.provider, entry.model, entry.outcome, entry.tokens]),
      ['msg_1', 'msg_2', 'msg_3'].map(id => [id, 'anthropic', modelId, 'ok', { input: 10, output: 5, cacheRead: 3, cacheWrite: 2, total: 20 }]),
    );
    // The Harness prices the turn as a whole: its estimate is carried by the turn's last response.
    assert.deepEqual(
      usage.entries.slice(0, 2).map(entry => entry.cost),
      [0, 0],
    );
    assert.ok((usage.entries[2]!.cost ?? 0) > 0, JSON.stringify(usage.entries));

    // The native session is never the source: without the worker's file the usage is not measured.
    await unlink(usageFile(first.profile));
    const gone = await workers.observeUsage({ workId: context.workId, boot, session: { ref: ref.ref, sha256: ref.sha256 } });
    assert.notEqual(gone.state, 'read', JSON.stringify(gone));
  },
);

test('when its worker dies mid-session, the usage of the responses already received is still counted', { timeout: remainingMs() }, async t => {
  const installed = await installation(t);
  const { boot, tree } = booted(installed.root);
  const first = await installed.worker(tree, 'aaaa');
  await recordWorkerLaunch(join(first.profile, '..'), { ...context, role: 'builder' });
  let bashes = 0;
  const run = await launch(t, [bash('echo 1'), bash('echo 2'), { text: 'never' }], {
    directory: first.profile,
    async onBash(child) {
      if (++bashes === 2) child.kill('SIGKILL');
    },
  });
  assert.equal(
    run.messages.find(message => message.kind === 'worker-result'),
    undefined,
  );
  const usage = await claudeCodeConfiguration(installed.root).observeUsage({
    workId: context.workId,
    boot,
    session: { invocation: { executionId: context.executionId, invocationId: context.invocationId } },
  });
  assert.equal(usage.state, 'read', JSON.stringify(usage));
  assert.ok(usage.state === 'read');
  assert.equal(usage.integrity, 'unverified');
  assert.deepEqual(
    usage.entries.map(entry => [entry.id, entry.tokens.total]),
    [
      ['msg_1', 20],
      ['msg_2', 20],
    ],
  );
  // The turn never ended, so the Harness never priced it: its cost is unknown, never a zero.
  assert.deepEqual(
    usage.entries.map(entry => entry.cost),
    [null, null],
  );
});

/** The live processes whose working directory is the Claude Code one of the worker profile `directory`: its binary, and nothing else. */
async function claudeCodeProcesses(directory: string) {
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
// How the worker ends does not depend on its launch, so the launch varies only for the abrupt kill, which nothing in the worker can clean up.
const ends = [
  { end: 'an abort its owner asked for', unit: false },
  { end: 'its failure', unit: false },
  { end: 'an abrupt kill', unit: false },
  { end: 'an abrupt kill', unit: true },
] as const;
for (const { end, unit } of ends)
  test(
    `after ${end}, a worker ${unit ? 'in a systemd unit' : 'with no boot cgroup'} leaves no Claude Code process alive`,
    { timeout: remainingMs() },
    async t => {
      let during: number[] = [];
      const run = await launch(
        t,
        [{ toolUse: { name: 'mcp__factory__bash', input: { command: 'sleep 1' } } }, { text: 'done', model: 'claude-other-model' }, { text: 'never' }],
        {
          ...(unit ? { unit: true as const } : {}),
          async onBash(child, directory) {
            during = await claudeCodeProcesses(directory);
            if (end === 'an abort its owner asked for') child.send({ kind: 'abort' });
            if (end === 'an abrupt kill') child.kill('SIGKILL');
          },
        },
      );
      assert.equal(during.length, 1, run.output + JSON.stringify(run.messages));
      const requests = run.api.requests.length;
      await untilHolds('no Claude Code process alive', async () => (await claudeCodeProcesses(run.directory)).length === 0);
      // Once no binary is left, no request can come any more.
      assert.equal(run.api.requests.length, requests, 'no request reached the API after the worker ended');
      // The worker failed on the response after the tool's; an abort or a kill reached the binary while the tool ran, before any other request.
      if (end === 'its failure')
        assert.ok(
          run.messages.some(message => message.code === 'WORKER_MODEL_MISMATCH'),
          JSON.stringify(run.messages),
        );
      else assert.equal(run.api.messages().length, 1);
      // The tool call the abort found running was interrupted, and the worker said so.
      if (end === 'an abort its owner asked for')
        assert.equal(run.messages.find(message => message.kind === 'worker-result')?.status, 'interrupted', JSON.stringify(run.messages));
    },
  );

const late = { name: 'mcp__factory__bash', input: { command: 'echo late' } };

test(
  'a Builder on Claude Code stops at each handoff and takes the review results as the next turn of the same session',
  { timeout: remainingMs() },
  async t => {
    // What the API double and the guest had seen when each handoff arrived, and again just before its results were delivered.
    const suspended: { round: number; requests: number[]; calls: string[][] }[] = [];
    const run = await launch(
      t,
      [{ toolUses: [{ name: 'mcp__factory__handoff', input: {} }, late] }, { toolUse: { name: 'mcp__factory__handoff', input: {} } }, { text: 'done' }],
      {
        bootstrap: { handoff: { baseCommit, rounds: { first: 1, max: 3 } } },
        answer(message, child, live) {
          if (message.kind !== 'worker-handoff') return;
          const { round, closing } = message.event as { round: number; closing?: true };
          const seen = { round, requests: [live.api.messages().length], calls: [[...live.calls]] };
          suspended.push(seen);
          setTimeout(() => {
            seen.requests.push(live.api.messages().length);
            seen.calls.push([...live.calls]);
            // The results of the Pi's reviewers, as Control delivers them.
            const prompt = `FACTORY REVIEW RESULTS round ${round}: no findings.`;
            child.send({ kind: 'deliver', directive: { kind: 'review-results', round, prompt, ...(closing ? { end: true } : {}) } });
          }, 300);
        },
      },
    );
    assert.equal(run.output, '');
    assert.equal(run.code, 0);
    const result = run.messages.find(message => message.kind === 'worker-result');
    assert.ok(result, JSON.stringify(run.messages));
    assert.equal(result.status, 'completed');
    assert.deepEqual(result.sessionTools, ['ask_user', 'bash', 'edit', 'handoff', 'read', 'write']);

    // Two handoffs and the Host's closing capture after the final answer, each captured by the Host before its results.
    const events = run.messages.filter(message => message.kind === 'worker-handoff').map(message => message.event);
    assert.deepEqual(events, [
      { round: 1, status: 'captured', summary: summaryOf(1), declarations: { gates: [], treatments: [] } },
      { round: 2, status: 'captured', summary: summaryOf(2), declarations: { gates: [], treatments: [] } },
      { round: 3, status: 'captured', summary: summaryOf(3), closing: true },
    ]);
    // While suspended, the API double got no request and no tool ran: the call batched after the handoff was refused before the Sandbox.
    assert.deepEqual(suspended, [
      { round: 1, requests: [1, 1], calls: [['capture 1'], ['capture 1']] },
      {
        round: 2,
        requests: [2, 2],
        calls: [
          ['capture 1', 'capture 2'],
          ['capture 1', 'capture 2'],
        ],
      },
      {
        round: 3,
        requests: [3, 3],
        calls: [
          ['capture 1', 'capture 2', 'capture 3'],
          ['capture 1', 'capture 2', 'capture 3'],
        ],
      },
    ]);
    assert.deepEqual(run.disk.calls, ['capture 1', 'capture 2', 'capture 3']);

    // Each round's results are the next turn of the same session: the request carries every earlier turn.
    const bodies = run.api.messages().map(body => JSON.stringify(body.messages));
    assert.equal(bodies.length, 3);
    assert.match(bodies[1]!, /toolu_1_0.*Handoff accepted for capture round 1.*BUILDER_SUSPENDED_FOR_REVIEW.*FACTORY REVIEW RESULTS round 1/);
    assert.match(bodies[2]!, /FACTORY REVIEW RESULTS round 1.*toolu_2_0.*Handoff accepted for capture round 2.*FACTORY REVIEW RESULTS round 2/);
  },
);

test('a Question from a Builder on Claude Code is preserved, sent to Control and ends the activation', { timeout: remainingMs() }, async t => {
  const question = { question: 'Which file name should the doc use?', context: 'The Ticket names no file.' };
  const run = await launch(t, [{ toolUses: [{ name: 'mcp__factory__ask_user', input: question }, late] }], {
    answer(message, child) {
      if (message.kind !== 'worker-question') return;
      const { questionId } = message.question as { questionId: string };
      child.send({ kind: 'worker-question-ack', version: 1, context, questionId, status: 'recorded' });
    },
  });
  assert.equal(run.output, '');
  assert.equal(run.code, 0);
  const asked = run.messages.find(message => message.kind === 'worker-question')?.question as Record<string, unknown> & { reference: { id: string } };
  assert.deepEqual([asked.question, asked.context], [question.question, question.context]);
  const result = run.messages.find(message => message.kind === 'worker-result');
  assert.ok(result, JSON.stringify(run.messages));
  assert.deepEqual(Object.keys(result).sort(), ['kind', 'question', 'receipt', 'sessionFile', 'sessionTools', 'status']);
  assert.equal(result.status, 'question');
  assert.deepEqual(result.question, { ...asked, acknowledged: true });
  // The complete request is preserved in the worker's Records.
  const evidence = JSON.parse(await readFile(join(run.f.root, 'worker-records', context.workId, 'evidence', asked.reference.id, 'output'), 'utf8'));
  assert.deepEqual([evidence.event.kind, evidence.event.question], ['ask-user', question.question]);
  // After it, no request to the model and no tool: the call batched with it never reached the Sandbox.
  assert.equal(run.api.messages().length, 1);
  assert.deepEqual(run.disk.calls, []);
});

/** An installation root and the owner's runtime tree of each worker, `r/<boot>/w-<id>/profile/sessions`, every directory private. */
async function installation(t: TestContext) {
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
const sha = (data: Buffer) => createHash('sha256').update(data).digest('hex');
/** The launch the owner observes a session of: a Builder on Claude Code with the pack and an edit bound, as `launch` starts it. */
const launched = {
  context: { role: 'builder' },
  profile: { harness: 'claude-code' as const, providerId: 'anthropic', modelId },
  skillPack: pack,
  editSourceMaxBytes: 8192,
};
const claudeCodeConfiguration = (root: string) =>
  createWorkers({ root, knownSecrets: [], profile: { harness: 'claude-code', systemPrompt: 's', providerId: 'anthropic', modelId } as never });
const resultOf = (run: { messages: Record<string, unknown>[] }) => {
  const result = run.messages.find(message => message.kind === 'worker-result');
  assert.ok(result, JSON.stringify(run.messages));
  return result as Record<string, unknown> & { sessionFile: string; sessionTools: string[]; receipt: { id: string } };
};
const acknowledge: NonNullable<Owner['answer']> = (message, child) => {
  if (message.kind !== 'worker-question') return;
  child.send({ kind: 'worker-question-ack', version: 1, context, questionId: (message.question as { questionId: string }).questionId, status: 'recorded' });
};
/** A first Builder that asks a Question, and the session its owner observed. */
async function askedSession(t: TestContext, installed: Awaited<ReturnType<typeof installation>>) {
  const first = await installed.worker('boot-a', 'aaaa');
  const question = { question: 'Which file name should the doc use?', context: 'The Ticket names no file.' };
  const run = await launch(t, [{ toolUse: { name: 'mcp__factory__ask_user', input: question } }], { directory: first.profile, answer: acknowledge });
  const result = resultOf(run);
  assert.equal(result.status, 'question');
  const ref = await observePreservedSession(installed.root, first.sessions, result.sessionFile, result.sessionTools, launched);
  assert.ok(ref);
  return { first, ref };
}

test(
  'after a Question, the owner observes the Claude Code session, checks and copies it, and the new worker resumes it by its path',
  { timeout: remainingMs() },
  async t => {
    const installed = await installation(t);
    const { root } = installed;
    const { ref } = await askedSession(t, installed);
    // Observed by identity, hash and size, with the Claude Code format and profile; its content is never interpreted.
    const original = await readFile(join(root, ref.ref));
    assert.deepEqual(ref, {
      ref: `r/boot-a/w-aaaa/profile/sessions/${ref.sessionId}.jsonl`,
      sessionId: ref.sessionId,
      sha256: sha(original),
      bytes: original.length,
      format: 'claude-code-native',
      profile: {
        harness: 'claude-code',
        sdkProfile: claudeCodeProfileId,
        providerId: 'anthropic',
        modelId,
        skillPack: pack,
        tools: ['ask_user', 'bash', 'edit', 'read', 'write'],
      },
    });
    const next = { skillPack: pack, editSourceMaxBytes: 8192, handoff: false } as const;
    const observe = (workers: ReturnType<typeof createWorkers>) =>
      workers.observe({ workId: 'w', executionId: 'e', invocationId: 'i', session: ref, next }).then(result => result.session);
    assert.deepEqual(await observe(claudeCodeConfiguration(root)), { state: 'compatible', session: ref });

    // Before the new worker exists, the owner checks the session again and copies it into that worker's private directory.
    const second = await installed.worker('boot-b', 'bbbb');
    const copied = await copyPreservedSession(root, second.sessions, ref, ref.format);
    const answer = 'FACTORY ANSWER: use docs/smoke.md.';
    const run = await launch(t, [{ text: 'done' }], { directory: second.profile, bootstrap: { prompt: answer, continuedSession: copied } });
    const result = resultOf(run);
    assert.equal(result.status, 'completed');

    // The first request to the API double carries the earlier turns, then the answer.
    const [request] = run.api.messages();
    assert.match(JSON.stringify(request!.messages), /Which file name should the doc use\?.*FACTORY ANSWER: use docs\/smoke\.md\./);
    // The session goes on in the worker's copy; the original is never changed.
    assert.equal(result.sessionFile, copied.file);
    assert.deepEqual(await readFile(join(root, ref.ref)), original);
    const continued = await observePreservedSession(root, second.sessions, result.sessionFile, result.sessionTools, launched);
    assert.equal(continued?.sessionId, ref.sessionId);
    assert.notEqual(continued?.sha256, ref.sha256);
    const receipt = JSON.parse(await readFile(join(run.f.root, 'worker-records', context.workId, 'evidence', result.receipt.id, 'output'), 'utf8')).event;
    assert.deepEqual(receipt.session, { format: 'claude-code-native', mode: 'continue', sessionId: ref.sessionId, sha256: ref.sha256 });
  },
);

test(
  'a Claude Code session altered, lost, in an unsafe file or of another Harness is not continued; a tampered copy stops the worker before any request',
  { timeout: remainingMs() },
  async t => {
    const installed = await installation(t);
    const { root } = installed;
    const { first, ref } = await askedSession(t, installed);
    const observe = (session: typeof ref, workers = claudeCodeConfiguration(root)) =>
      workers
        .observe({ workId: 'w', executionId: 'e', invocationId: 'i', session, next: { skillPack: pack, editSourceMaxBytes: 8192, handoff: false } })
        .then(result => result.session);

    // A Work that crosses to the Pi goes on in a substitute session; nothing is converted, and the Claude Code session stays as a record.
    const pi = createWorkers({
      root,
      knownSecrets: [],
      profile: {
        id: sdkProfile.id,
        systemPrompt: 's',
        providerId: 'openai',
        modelId: 'm',
        apiKey: 'k',
        provider: { api: 'openai-completions', baseUrl: 'https://x.invalid', models: [] },
      } as never,
    });
    assert.deepEqual(await observe(ref, pi), {
      state: 'incompatible',
      code: 'SESSION_PROFILE_CHANGED',
      differences: ['harness', 'sdkProfile', 'providerId', 'modelId'],
    });
    assert.equal((await readFile(join(root, ref.ref))).length, ref.bytes);
    // A file outside the worker's own sessions directory is never one.
    assert.equal(
      await observePreservedSession(root, first.sessions, join(first.profile, 'claude-code-config', 'x.jsonl'), ref.profile.tools, launched),
      undefined,
    );

    // A tampered copy: the worker refuses it before any request to the model.
    const second = await installed.worker('boot-b', 'bbbb');
    const copied = await copyPreservedSession(root, second.sessions, ref, ref.format);
    await writeFile(copied.file, Buffer.concat([await readFile(copied.file), Buffer.from('{"type":"user"}\n')]));
    const tampered = await launch(t, [{ text: 'done' }], { directory: second.profile, bootstrap: { prompt: 'continue', continuedSession: copied } });
    assert.deepEqual(
      tampered.messages.filter(message => message.kind === 'worker-error' || message.kind === 'worker-result'),
      [{ kind: 'worker-error', code: 'WORKER_PROCESS_FAILED' }],
    );
    // Refused at the check of the copy: the session's own directories were never made, and nothing reached the API double.
    await assert.rejects(access(join(second.profile, 'claude-code-config')));
    assert.equal(tampered.api.requests.length, 0);

    // Altered, then lost originals; and a runtime directory others can read is unsafe, never followed.
    const path = join(root, ref.ref);
    await writeFile(path, Buffer.concat([await readFile(path), Buffer.from('{"type":"user"}\n')]));
    assert.deepEqual(await observe(ref), { state: 'altered', code: 'SESSION_HASH_MISMATCH', differences: [] });
    await assert.rejects(copyPreservedSession(root, (await installed.worker('boot-c', 'cccc')).sessions, ref, ref.format), /WORKER_SESSION_UNAVAILABLE/);
    await unlink(path);
    assert.deepEqual(await observe(ref), { state: 'lost', code: 'SESSION_FILE_MISSING', differences: [] });
    await chmod(join(root, 'r', 'boot-a'), 0o755);
    assert.deepEqual(await observe(ref), { state: 'unavailable', code: 'SESSION_PATH_UNSAFE', differences: [] });
  },
);

test(
  'on the boot swap directive the Builder stops at a tool boundary with its session preserved, and the next worker resumes it',
  { timeout: remainingMs() },
  async t => {
    const installed = await installation(t);
    const first = await installed.worker('boot-a', 'aaaa');
    let delivered = false;
    const run = await launch(t, [{ toolUses: [{ name: 'mcp__factory__bash', input: { command: 'echo first' } }, late] }], {
      directory: first.profile,
      // The swap arrives while the first call runs in the guest.
      async onBash(child) {
        if (delivered) return;
        delivered = true;
        child.send({ kind: 'deliver', directive: { kind: 'boot-swap' } });
        await new Promise(resolve => setTimeout(resolve, 300));
      },
    });
    assert.equal(run.output, '');
    assert.equal(run.code, 0);
    const result = resultOf(run);
    assert.equal(result.status, 'boot-swap');
    // The call in flight returned; the one batched after it never reached the guest, and no further request was made.
    assert.deepEqual(run.disk.calls, ['bash echo first']);
    assert.equal(run.api.messages().length, 1);

    const ref = await observePreservedSession(installed.root, first.sessions, result.sessionFile, result.sessionTools, launched);
    assert.ok(ref);
    const second = await installed.worker('boot-b', 'bbbb');
    const copied = await copyPreservedSession(installed.root, second.sessions, ref, ref.format);
    const notice = 'FACTORY NOTICE: the environment was replaced; continue.';
    const resumed = await launch(t, [{ text: 'done' }], { directory: second.profile, bootstrap: { prompt: notice, continuedSession: copied } });
    assert.equal(resultOf(resumed).status, 'completed');
    const [request] = resumed.api.messages();
    assert.match(JSON.stringify(request!.messages), /bash-ran.*NOT EXECUTED: the Factory is replacing this environment.*FACTORY NOTICE/);
  },
);

test('a boot swap due before any call of a response refuses them all without effect and ends the turn as a boot swap', { timeout: remainingMs() }, async t => {
  const run = await launch(t, [{ toolUses: [{ name: 'mcp__factory__bash', input: { command: 'echo first' } }, late] }], {
    answer(message, child) {
      if (message.kind === 'worker-started') child.send({ kind: 'deliver', directive: { kind: 'boot-swap' } });
    },
  });
  assert.equal(run.output, '');
  assert.equal(resultOf(run).status, 'boot-swap');
  assert.deepEqual(run.disk.calls, []);
  assert.equal(run.api.messages().length, 1);
});
