// Layer R: the real Investigation Environment mounts the sessions of the handed Works read-only. Real bubblewrap inside a real transient
// unit of the user manager; the production mounting of the Retro (`mountRetroSessions`) and the production reader of the Records copies
// are driven against it. Without bubblewrap these tests FAIL; they never skip. A host without the user manager does not run them
// (`requires` in test/tiers.json).
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { createHash, randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mountRetroSessions } from '../../src/control/durable/retro-investigation.js';
import type { PreservedSessionView } from '../../src/control/types.js';
import {
  createInvestigationEnvironment,
  investigationEnvironmentRoot,
  retroOccupantKind,
  type InvestigationCommandResult,
  type InvestigationLimits,
} from '../../src/sandbox/index.js';
import { createRetroSessions } from '../../src/workers/index.js';
import { until } from '../runner/budget.js';

const fixture = fileURLToPath(new URL('../sandbox/investigation-agent-fixture.js', import.meta.url));
const canary = `credential-${'R31'.repeat(4)}`;
const cleanups: (() => Promise<unknown>)[] = [];
after(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup();
});

const sha = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');
async function preserve(root: string, workId: string, name: string, text: string) {
  const directory = join(root, workId, 'sessions');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const data = Buffer.from(text);
  await writeFile(join(directory, `${name}.jsonl`), data, { mode: 0o600 });
  return {
    id: `session:${name}`,
    role: name.includes('--rv-') ? ('reviewer' as const) : ('builder' as const),
    executionId: 'e-1',
    sourceRef: `r/boot-aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa/w-aaaaaa/profile/sessions/${name}.jsonl`,
    sha256: sha(data),
    bytes: data.length,
    at: '2026-01-01T00:00:00.000Z',
    state: 'preserved' as const,
    code: null,
    ...(name.includes('--rv-') ? { usage: { sha256: sha('{}\n'), bytes: 3 } } : {}),
  } satisfies PreservedSessionView;
}

const piSession = `${JSON.stringify({ type: 'session', version: 3, id: 'b-1', cwd: '/workspace' })}\n${JSON.stringify({
  type: 'message',
  id: 'm-1',
  parentId: null,
  timestamp: '2026-01-01T00:10:00.000Z',
  message: { role: 'user', content: 'o total do carrinho está errado', timestamp: 1 },
})}\n`;
const claudeSession = `${JSON.stringify({
  type: 'user',
  uuid: 'u-1',
  parentUuid: null,
  sessionId: 'c-1',
  timestamp: '2026-01-01T00:20:00.000Z',
  message: { role: 'user', content: 'revise a proposta' },
})}\n`;
const otherWorkSession = `${JSON.stringify({ type: 'session', version: 3, id: 'b-9', cwd: '/workspace' })}\n`;
const runtimeLeak = `${JSON.stringify({ type: 'session', version: 3, id: 'b-leak', cwd: '/workspace' })}\n`;

const completed = (result: InvestigationCommandResult) => {
  assert.equal(result.status, 'completed', JSON.stringify(result));
  assert.ok(result.status === 'completed');
  return result;
};

test('the real environment mounts the handed Works sessions read-only and nothing else of the runtime tree', async () => {
  const factoryRoot = await mkdtemp(join(tmpdir(), 'retro-sessions-'));
  cleanups.push(() => rm(factoryRoot, { recursive: true, force: true }));
  // The Records area of the installation: the handed Work (Pi Builder, Claude Code Reviewer) and another Work the Retro did not hand over.
  const handed = [
    await preserve(factoryRoot, 'w-handed', 'e-1', piSession),
    await preserve(factoryRoot, 'w-handed', 'e-1--rv-0123456789abcdef', claudeSession),
  ];
  await preserve(factoryRoot, 'w-not-handed', 'e-9', otherWorkSession);
  // The runtime tree and the credentials of the installation, which no command may see.
  await mkdir(join(factoryRoot, 'r', 'boot', 'w-aaaaaa', 'profile', 'sessions'), { recursive: true, mode: 0o700 });
  await writeFile(join(factoryRoot, 'r', 'boot', 'w-aaaaaa', 'profile', 'sessions', 'leak.jsonl'), runtimeLeak, { mode: 0o600 });
  await mkdir(join(factoryRoot, 'credentials'), { recursive: true, mode: 0o700 });
  await writeFile(join(factoryRoot, 'credentials', 'token'), canary, { mode: 0o600 });

  const root = investigationEnvironmentRoot(retroOccupantKind, factoryRoot);
  const port = createInvestigationEnvironment({ occupantKind: retroOccupantKind, root, factoryRoot });
  const attempt = `r1-${randomBytes(4).toString('hex')}`;
  const socket = join(factoryRoot, `agent-${attempt}.sock`);
  const limits: InvestigationLimits = { memoryGiB: 2, processes: 512, commandSeconds: 120 };
  const intent = await port.plan(attempt);
  const opened = await port.open(intent, {
    limits,
    agent: { executable: process.execPath, argv: [fixture, root, factoryRoot, retroOccupantKind, attempt, socket], env: { PATH: '/usr/bin:/bin' } },
  });
  assert.equal(opened.status, 'success', JSON.stringify(opened));
  assert.ok(opened.status === 'success');
  cleanups.push(async () => {
    await port.stop(opened.record);
    await port.close(opened.record);
  });
  const exec = (command: string, cwd?: string) =>
    until(`the agent of ${attempt} answering ${command}`, async () => {
      try {
        return await new Promise<InvestigationCommandResult>((resolve, reject) => {
          let answer = '';
          const connection = connect(socket);
          connection.setEncoding('utf8');
          connection.on('error', reject);
          connection.on('data', chunk => (answer += chunk));
          connection.on('end', () => resolve(JSON.parse(answer) as InvestigationCommandResult));
          connection.on('connect', () => connection.write(`${JSON.stringify({ command, cwd })}\n`));
        });
      } catch (error) {
        if (error instanceof Error && 'code' in error && (error.code === 'ENOENT' || error.code === 'ECONNREFUSED')) return undefined;
        throw error;
      }
    });

  const works = [{ work_id: 'w-handed', previousExecutions: [], execution: null, retention: { sessions: handed } }] as never;
  const listed = await mountRetroSessions({
    attempt,
    mounts: opened.mounts,
    works,
    environment: port,
    sessions: createRetroSessions(factoryRoot),
  });
  assert.deepEqual(
    listed.get('w-handed')?.map(session => [session.role, session.executionId, session.format, session.path, session.code]),
    [
      ['builder', 'e-1', 'pi-session-jsonl-v3', '/repos/sessions/w-handed/e-1.jsonl', null],
      ['reviewer', 'e-1', 'claude-code-native', '/repos/sessions/w-handed/e-1--rv-0123456789abcdef.jsonl', null],
    ],
  );

  // The sessions are readable where the index says, in the format the Harness wrote them.
  assert.equal(completed(await exec('cat /repos/sessions/w-handed/e-1.jsonl')).output, piSession);
  assert.equal(completed(await exec('cat /repos/sessions/w-handed/e-1--rv-0123456789abcdef.jsonl')).output, claudeSession);
  // Only the handed Work's sessions are there: no other Work, no runtime tree, no credentials, no usage record.
  const tree = completed(await exec('ls -R /repos'));
  assert.equal(tree.exitCode, 0, tree.output);
  assert.match(tree.output, /^\/repos:\nsessions\n/s);
  assert.match(tree.output, /e-1\.jsonl/);
  assert.match(tree.output, /e-1--rv-0123456789abcdef\.jsonl/);
  for (const hidden of ['w-not-handed', 'e-9', 'leak', 'usage', 'credentials'])
    assert.ok(!tree.output.includes(hidden), `${hidden} is not visible in the environment`);
  for (const read of [
    'cat /repos/sessions/w-not-handed/e-9.jsonl',
    `cat ${join(factoryRoot, 'credentials', 'token')}`,
    `cat ${join(factoryRoot, 'r', 'boot', 'w-aaaaaa', 'profile', 'sessions', 'leak.jsonl')}`,
  ]) {
    const refused = completed(await exec(read));
    assert.notEqual(refused.exitCode, 0, `${read}: ${refused.output}`);
    assert.doesNotMatch(refused.output, new RegExp(canary));
    assert.doesNotMatch(refused.output, /b-leak/);
  }

  // A write to a mounted session fails, and neither the Host's copy nor the mounted copy changes.
  const hostCopy = join(factoryRoot, 'w-handed', 'sessions', 'e-1.jsonl');
  for (const write of [
    'echo changed > /repos/sessions/w-handed/e-1.jsonl',
    'touch /repos/sessions/w-handed/new.jsonl',
    'rm /repos/sessions/w-handed/e-1.jsonl',
  ]) {
    const refused = completed(await exec(write));
    assert.notEqual(refused.exitCode, 0, `${write}: ${refused.output}`);
  }
  assert.equal(await readFile(hostCopy, 'utf8'), piSession, 'the original in the Host did not change');
  assert.deepEqual((await readdir(join(factoryRoot, 'w-handed', 'sessions'))).sort(), ['e-1--rv-0123456789abcdef.jsonl', 'e-1.jsonl']);
  assert.equal(await readFile(join(opened.mounts, 'sessions', 'w-handed', 'e-1.jsonl'), 'utf8'), piSession, 'the mounted copy did not change');

  // Closing the attempt removes everything of the sessions from the attempt directory.
  assert.deepEqual(await port.stop(opened.record), { cessationConfirmed: true, evidence: 'unit-inactive' });
  assert.deepEqual(await port.close(opened.record), { cessationConfirmed: true, evidence: 'unit-inactive' });
  assert.deepEqual(await readdir(root), [], 'the attempt directory is gone');
  assert.equal(await readFile(hostCopy, 'utf8'), piSession, 'the Host copy outlives the attempt');
});
