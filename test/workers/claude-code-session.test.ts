import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { access, chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createSdkMcpServer, query, tool, type Options, type SDKMessage, type SpawnOptions } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import { claudeCodeProfileId } from '../../src/contracts/index.js';
import { claudeCodeEnvironment, claudeCodeExecutable, triagerToolNames } from '../../src/workers/index.js';
import { remainingMs } from '../runner/budget.js';
import { anthropicApi } from './anthropic-api.fixture.js';

// The pinned Claude Code binary as a subprocess of the test, against the loopback double of the Anthropic API, with no native tool and one
// tool served by MCP in this process. The binary runs under strace, so any IP destination other than the double fails the test.

/** Spawns like the Agent SDK does, under strace, which logs every socket destination of the process tree to `log`. */
const traced =
  (log: string) =>
  ({ command, args, cwd, env, signal }: SpawnOptions) =>
    spawn('strace', ['-f', '-qq', '-e', 'trace=connect,sendto,sendmsg,sendmmsg', '-e', 'signal=none', '-o', log, command, ...args], {
      cwd,
      env: env as NodeJS.ProcessEnv,
      signal,
      stdio: ['pipe', 'pipe', 'inherit'],
    });

/** One session of the pinned binary against the API double, with no native tool and the tools of `factory` only, until its result. */
async function pinnedSession(input: {
  root: string;
  api: Awaited<ReturnType<typeof anthropicApi>>;
  factory: ReturnType<typeof createSdkMcpServer>;
  allowedTools: string[];
  path?: string;
  spawn?: Options['spawnClaudeCodeProcess'];
}) {
  const messages: SDKMessage[] = [];
  for await (const message of query({
    prompt: 'Call echo with ping.',
    options: {
      pathToClaudeCodeExecutable: claudeCodeExecutable(),
      ...(input.spawn && { spawnClaudeCodeProcess: input.spawn }),
      cwd: join(input.root, 'work'),
      env: {
        ...claudeCodeEnvironment,
        PATH: input.path ?? '/usr/bin:/bin',
        HOME: join(input.root, 'home'),
        CLAUDE_CONFIG_DIR: join(input.root, 'config'),
        ANTHROPIC_BASE_URL: input.api.baseUrl,
        ANTHROPIC_API_KEY: input.api.apiKey,
      },
      tools: [],
      mcpServers: { factory: input.factory },
      strictMcpConfig: true,
      settingSources: [],
      systemPrompt: 'You are a test agent.',
      model: 'claude-factory-test',
      permissionMode: 'dontAsk',
      allowedTools: input.allowedTools,
    },
  }))
    messages.push(message);
  return messages;
}
const announced = (messages: SDKMessage[]) => {
  const init = messages.find(message => message.type === 'system' && message.subtype === 'init');
  return init?.type === 'system' && init.subtype === 'init' ? init.tools : undefined;
};

/** The IP socket addresses in a strace log that are not the double's (DNS to a resolver included). */
function foreignDestinations(trace: string, port: number): string[] {
  const allowed = `{sa_family=AF_INET, sin_port=htons(${port}), sin_addr=inet_addr("127.0.0.1")}`;
  return (trace.match(/\{sa_family=AF_INET6?,[^}]*\}/g) ?? []).filter(address => address !== allowed);
}

test('the network guard sees a destination other than the double', { timeout: remainingMs() }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'claude-code-guard-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const log = join(root, 'trace');
  const probe = "require('node:net').connect(9, '127.0.0.2').on('error', () => {})";
  const child = traced(log)({ command: process.execPath, args: ['-e', probe], env: {}, signal: new AbortController().signal });
  await once(child, 'exit');
  assert.deepEqual(foreignDestinations(await readFile(log, 'utf8'), 4321), ['{sa_family=AF_INET, sin_port=htons(9), sin_addr=inet_addr("127.0.0.2")}']);
});

test(
  'the pinned binary announces no native tool, reaches the MCP tool and touches no network destination besides the API double',
  { timeout: remainingMs() },
  async t => {
    const root = await mkdtemp(join(tmpdir(), 'claude-code-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const api = await anthropicApi([{ toolUse: { name: 'mcp__factory__echo', input: { text: 'ping' } } }, { text: 'done' }]);
    t.after(() => api.close());
    const calls: string[] = [];
    const factory = createSdkMcpServer({
      name: 'factory',
      version: '1.0.0',
      tools: [
        tool('echo', 'Echoes the text.', { text: z.string() }, async ({ text }) => {
          calls.push(text);
          return { content: [{ type: 'text', text: `echo:${text}` }] };
        }),
      ],
    });
    // A `claude` first on PATH that leaves a mark if anything runs it instead of the pinned binary.
    const bin = join(root, 'bin');
    const mark = join(root, 'installed-claude-ran');
    await mkdir(bin);
    await writeFile(join(bin, 'claude'), `#!/bin/sh\ntouch '${mark}'\nexit 1\n`);
    await chmod(join(bin, 'claude'), 0o755);
    await mkdir(join(root, 'work'));
    const log = join(root, 'trace');
    const started = performance.now();
    const messages = await pinnedSession({ root, api, factory, allowedTools: ['mcp__factory__echo'], path: `${bin}:/usr/bin:/bin`, spawn: traced(log) });
    t.diagnostic(`whole session: ${Math.round(performance.now() - started)} ms`);

    assert.deepEqual(announced(messages), ['mcp__factory__echo'], 'the announced inventory has no native tool');
    const bodies = api.messages();
    assert.equal(bodies.length, 2);
    for (const body of bodies)
      assert.deepEqual(
        body.tools?.map(item => item.name),
        ['mcp__factory__echo'],
      );
    assert.equal(bodies[0]!.model, 'claude-factory-test');
    assert.deepEqual(calls, ['ping'], 'the MCP tool call arrives in the test process');
    assert.match(JSON.stringify(bodies[1]!.messages), /echo:ping/, 'the tool result goes back to the model');
    const result = messages.at(-1);
    assert.equal(result?.type === 'result' && result.subtype, 'success');
    assert.deepEqual(
      api.requests.map(item => `${item.method} ${item.path}`),
      ['POST /v1/messages?beta=true', 'POST /v1/messages?beta=true'],
    );
    assert.deepEqual(foreignDestinations(await readFile(log, 'utf8'), api.port), []);
    await assert.rejects(access(mark), 'the claude on PATH never runs');
  },
);

test(
  "the pinned binary announces a Triager's tools and no native tool, in the inventory and in the request to the model",
  { timeout: remainingMs() },
  async t => {
    const root = await mkdtemp(join(tmpdir(), 'claude-code-triager-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    await mkdir(join(root, 'work'));
    const api = await anthropicApi([{ text: 'done' }]);
    t.after(() => api.close());
    const factory = createSdkMcpServer({
      name: 'factory',
      version: '1.0.0',
      tools: triagerToolNames.map(name => tool(name, `The Triager's ${name}.`, {}, async () => ({ content: [] }))),
    });
    const names = triagerToolNames.map(name => `mcp__factory__${name}`);
    const messages = await pinnedSession({ root, api, factory, allowedTools: names });
    assert.deepEqual(announced(messages)?.toSorted(), names.toSorted(), 'the announced inventory has no native tool');
    assert.deepEqual(
      api.messages().map(body => body.tools?.map(item => item.name).sort()),
      [names.toSorted()],
    );
  },
);

test('the binary version a Claude Code session records is the one the pinned Agent SDK brings', async () => {
  const manifest = JSON.parse(await readFile(new URL('package.json', import.meta.resolve('@anthropic-ai/claude-agent-sdk')), 'utf8')) as {
    claudeCodeVersion: string;
  };
  assert.equal(claudeCodeProfileId, `claude-code-${manifest.claudeCodeVersion}`);
});

test('the native compaction stays on, as on the Pi: the environment of the Claude Code binary turns none of it off', () => {
  assert.deepEqual(
    Object.keys(claudeCodeEnvironment).filter(name => /COMPACT/.test(name)),
    [],
  );
});
