import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawn } from 'node:child_process';
import { join, resolve } from 'node:path';
import { chmod, realpath } from 'node:fs/promises';
import { remainingMs, untilHolds } from '../runner/budget.js';
import { prepareController } from './controller-configuration.js';
import { githubWorld } from './github-world-fixture.js';
import { seedInspectedWork } from '../control/inspection-fixture.js';
import { main } from '../../src/entrypoints/cli.js';

// Composition: the real CLI against one real controller owner under flock, its protocol socket and Pi Durable/SQLite seeded with a Work of four
// Executions. GitHub is the local world fixture, with no repositories: every identified command below names a Work, Question or Ticket that
// does not exist. The CLI binary runs as a process at its boundary (offline, the first send); every other command runs the same `main`
// in-process over the real socket and owner. Which arguments form each command and the request it sends: cli-arguments.test.ts. Where an
// accepted command lands on a real Work: the Control flows. A development checkout composes no execution: Records and usage observation are
// honestly unavailable (exit 3), never an empty list or a zero.
function invoke(root: string, args: string[]) {
  const child = spawn(process.execPath, [resolve('dist/src/entrypoints/cli.js'), ...args, '--root', root, '--json'], {
    env: { PATH: `${root}:${process.env.PATH ?? ''}`, HOME: '/forbidden-personal-profile' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '',
    stderr = '';
  child.stdout.on('data', data => {
    stdout += String(data);
  });
  child.stderr.on('data', data => {
    stderr += String(data);
  });
  return {
    child,
    result: new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', code => resolve({ code, stdout, stderr }));
    }),
  };
}
async function inProcess(root: string, args: string[]) {
  const stdout: string[] = [],
    stderr: string[] = [];
  const { log, error } = console;
  console.log = (line: string) => void stdout.push(line);
  console.error = (line: string) => void stderr.push(line);
  try {
    const code = await main([...args, '--root', root, '--json']);
    return { code, stdout: stdout.join('\n'), stderr: stderr.join('\n') };
  } finally {
    console.log = log;
    console.error = error;
  }
}
const parsed = (result: { code: number | null; stdout: string; stderr: string }) => ({
  ...result,
  json: result.stdout ? JSON.parse(result.stdout) : undefined,
  error: result.stderr ? JSON.parse(result.stderr.trim().split('\n').at(-1)!) : undefined,
});

const absent = '0b9c6a52-3d3e-4c8f-9a51-000000000011';
const other = '0b9c6a52-3d3e-4c8f-9a51-000000000012';
const plan = '0b9c6a52-3d3e-4c8f-9a51-000000000099';
const blocked = 'request:builder-0b9c6a52-3d3e-4c8f-9a51-000000000041:QUESTION_RECORD_INCOMPLETE';
const noWork = { work_id: absent, outcome: 'not-applied', reason: 'WORK_NOT_FOUND' };
const retry = ['--retry-blocked-start', 'PREPARE_ARTIFACT_SEED_VERSION_CONFLICT'];
// Each identified command with no Work: its durable not-applied receipt, then the same identity with other content.
const identified: { args: string[]; conflicting: string[]; receipt: Record<string, unknown> }[] = [
  {
    args: ['update-scope', absent, '--reason', 'Only touch docs/ please.'],
    conflicting: ['update-scope', absent, '--reason', 'Changed reason text here.'],
    receipt: { operation: 'update-scope', ...noWork, scopeUpdateId: null, appliesAt: null },
  },
  {
    args: ['authorize-readiness', absent, '--reason', 'Repeat the conversion not applied.'],
    conflicting: ['authorize-readiness', absent, '--reason', 'Another readiness reason.'],
    receipt: { operation: 'authorize-readiness', ...noWork, purpose: null },
  },
  ...(['cancel', 'resume', 'reopen'] as const).map(operation => ({
    args: [operation, absent],
    conflicting: [operation, other],
    receipt: { operation, ...noWork, created: null },
  })),
  {
    args: ['resume', absent, '--override-blocked-recovery', blocked],
    conflicting: ['resume', absent],
    receipt: { operation: 'resume', ...noWork, created: null },
  },
  { args: ['resume', absent, '--new-review-round'], conflicting: ['resume', absent], receipt: { operation: 'resume', ...noWork, created: null } },
  {
    args: ['resume', absent, ...retry, '--remedy', 'recreate-artifact-seed'],
    conflicting: ['resume', absent, ...retry],
    receipt: { operation: 'resume', ...noWork, created: null },
  },
  {
    args: ['new', 'acme/project#7', '--keep-predecessor-pr'],
    conflicting: ['new', 'acme/project#7'],
    receipt: { operation: 'new', work_id: null, outcome: 'not-applied', reason: 'TICKET_NOT_KNOWN', created: null },
  },
  {
    args: ['repair', absent, '--reason', 'Rename the flag to --dry-run in docs/a.md.'],
    conflicting: ['repair', absent, '--reason', 'Another repair reason here.'],
    receipt: { operation: 'repair', ...noWork, feedbackId: null, appliesAt: null, nextStep: 'No Work with this identity; use `factory list`.' },
  },
  {
    args: ['reevaluate-publication', absent, '--reason', 'Work f4f421b6 published its own branch concurrently.'],
    conflicting: ['reevaluate-publication', absent, '--reason', 'Another reason text.'],
    receipt: { operation: 'reevaluate-publication', ...noWork, nextStep: null },
  },
  ...(
    [
      ['recoveries', 2],
      ['continuations', 3],
      ['cost', 4],
    ] as const
  ).map(([counter, amount]) => ({
    args: ['grant', absent, `--${counter}`, String(amount)],
    // The same request identity with another counter is a conflict, never a second grant of the same one.
    conflicting: ['grant', absent, counter === 'cost' ? '--corrections' : '--cost', String(amount)],
    receipt: { operation: 'grant', ...noWork, counter, amount, budget: null, cost: null },
  })),
  {
    args: ['cleanup', absent, '--select', 'logs,sessions'],
    conflicting: ['cleanup', absent, '--select', 'logs'],
    receipt: { operation: 'cleanup-plan', ...noWork, plan: null },
  },
  {
    args: ['cleanup-confirm', absent, plan],
    conflicting: ['cleanup-confirm', other, plan],
    receipt: { operation: 'cleanup-confirm', ...noWork, plan: null },
  },
  { args: ['forget', absent], conflicting: ['forget', other], receipt: { operation: 'forget-plan', ...noWork, plan: null } },
  {
    args: ['forget-confirm', absent, plan],
    conflicting: ['forget-confirm', other, plan],
    receipt: { operation: 'forget-confirm', ...noWork, plan: null },
  },
  {
    args: ['answer', absent, 'Use docs/a.md'],
    conflicting: ['answer', absent, 'Changed'],
    receipt: { operation: 'answer', question_id: absent, outcome: 'not-applied', reason: 'QUESTION_NOT_FOUND', work_id: null },
  },
];

test(
  'operational commands over the socket: identified first, durable and idempotent by identity, read-only queries, offline never assumed',
  { timeout: remainingMs() },
  async t => {
    const world = await githubWorld(t, { issues: [], pulls: [] });
    const root = world.root;
    await prepareController(root);
    const work = await seedInspectedWork(join(root, 'data', 'control.sqlite'), await realpath(root));
    for (const suffix of ['', '-wal', '-shm']) await chmod(join(root, 'data', `control.sqlite${suffix}`), 0o600).catch(() => {});
    const binary = async (...args: string[]) => parsed(await invoke(root, args).result);
    const cli = async (...args: string[]) => parsed(await inProcess(root, args));
    // Argument validation happens before any connection: nothing is read.
    const invalid = await cli('history', work, '--limit', '0');
    assert.equal(invalid.code, 2);
    assert.equal(invalid.error.code, 'INVALID_ARGUMENTS');
    assert.match(invalid.error.message, /reevaluate-publication <work> --reason <text>/, 'the usage names every command');
    const offline = await binary('update-scope', absent, '--reason', 'Only touch docs/ please.', '--request-id', 'offline');
    assert.equal(offline.code, 4);
    assert.match(offline.stderr, /REQUEST_IDENTIFIED.*offline/);
    assert.match(offline.stderr, /REQUEST_INDETERMINATE/);
    const unavailable = await cli('history', work);
    assert.equal(unavailable.code, 3);
    assert.deepEqual([unavailable.error.code, unavailable.error.scope, unavailable.error.outcome], ['CONTROLLER_UNAVAILABLE', 'installation', 'unavailable']);
    assert.match(unavailable.error.nextStep, /not an empty result/);
    const owner = invoke(root, ['run']);
    t.after(async () => {
      owner.child.kill('SIGTERM');
      await owner.result;
    });
    await untilHolds('controller available', async () => (await cli('status')).code === 0, 50);

    for (const [index, { args, conflicting, receipt }] of identified.entries()) {
      const id = `request-${index}`;
      // The first one through the CLI binary itself; the rest through the same `main` in-process.
      const first = await (index === 0 ? binary : cli)(...args, '--request-id', id);
      assert.equal(first.code, 2, `${args.join(' ')}: ${first.stderr}`);
      assert.match(first.stderr, new RegExp(`REQUEST_IDENTIFIED.*"${id}"`));
      assert.deepEqual(first.json, { kind: 'durable', request_id: id, ...receipt }, args.join(' '));
      assert.deepEqual((await cli(...args, '--request-id', id)).json, first.json, `${args.join(' ')}: same identity and content, same receipt`);
      assert.deepEqual(
        (await cli(...conflicting, '--request-id', id)).json,
        { kind: 'refused', code: 'REQUEST_ID_CONFLICT' },
        `${conflicting.join(' ')}: same identity, other content`,
      );
    }
    assert.deepEqual((await cli('request', 'request-0')).json, {
      kind: 'request',
      receipt: { kind: 'durable', request_id: 'request-0', ...identified[0]!.receipt },
    });
    const question = await cli('question', absent);
    assert.deepEqual([question.code, question.json.kind], [2, 'question-not-found']);

    const status = await cli('status');
    assert.deepEqual(status.json.questions, {
      open: 0,
      answered: 0,
      unpublished: 0,
      publications: { intended: 0, attempting: 0, uncertain: 0, conflict: 0, failed: 0 },
    });
    // The installation of this fixture declares no repository: the seeded Work's repository is not in the definition in force.
    assert.deepEqual(status.json.impediments.codes, { RECOVERY_BLOCKED: 1, REPOSITORY_REMOVED_FROM_DEFINITION: 1 });
    assert.equal(status.json.consumption.executions.total, 4);
    const page = await cli('history', work, '--limit', '2');
    assert.equal(page.code, 0, page.stderr);
    assert.deepEqual([page.json.kind, page.json.entries.length, page.json.page.nextCursor], ['history', 2, 2]);
    const filtered = await cli('history', work, '--execution', 'e-2', '--role', 'standards');
    assert.deepEqual(
      filtered.json.entries.map((item: { entry: { event: string } }) => item.entry.event),
      ['reviewer-started'],
    );
    const logs = await cli('logs', work, '--role', 'builder');
    assert.equal(logs.code, 3, 'Records not composed: unavailable, not an empty success');
    assert.deepEqual([logs.json.listing.state, logs.json.listing.code, logs.json.captures], ['unavailable', 'RECORDS_NOT_COMPOSED', []]);
    const read = await cli('logs', work, '--read', '00000000-0000-4000-8000-000000000000', '--offset', '10');
    assert.deepEqual([read.code, read.json.state, read.json.code], [3, 'unknown', 'RECORDS_NOT_COMPOSED']);
    const usage = await cli('usage', work);
    assert.equal(usage.code, 0);
    assert.deepEqual(
      [usage.json.scope, usage.json.total.measurement, usage.json.total.tokens],
      ['work', 'unavailable', null],
      'not composed: unavailable, never zero',
    );
    assert.equal((await cli('usage')).json.scope, 'installation');
    const listed = await cli('list', '--limit', '1');
    assert.deepEqual([listed.code, listed.json.works.length, listed.json.page.limit], [0, 1, 1], 'list pages over the socket');
    assert.equal((await cli('list')).json.page.limit, 50, 'the socket always pages list (default 50)');
    const show = await cli('show', work);
    assert.deepEqual([show.json.chain.phase.code, show.json.chain.executions.length], ['blocked', 4]);
    assert.deepEqual(
      show.json.chain.executions.map((execution: { mcp: unknown }) => execution.mcp),
      Array(4).fill({ active: null, calls: {} }),
      'Executions recorded without MCP Profiles: no Profile, no call',
    );
    for (const listedWork of (await cli('list')).json.works) {
      const shown = (await cli('show', listedWork.work_id, '--limit', '200')).json;
      const { phase, heldExecution, limits, ...rest } = listedWork;
      const { cost, ...shownLimits } = shown.work.limits;
      assert.deepEqual(phase, shown.chain.phase, 'list gives each Work the phase show computes');
      assert.equal(heldExecution, null, 'no Execution of this Work is held');
      assert.deepEqual({ ...rest, limits }, { ...shown.work, limits: shownLimits }, 'list adds the phase and the held Execution to the fields it already had');
      // The cost ceiling needs the spend measured from the Work's sessions: only the views that measure it present it.
      assert.equal(listedWork.limits.cost, undefined, 'the list measures no spend');
      assert.equal(cost.ceilingUsd, 10, 'show presents the cost counter of the Work');
    }
    const missing = await cli('history', '00000000-0000-4000-8000-000000000000');
    assert.deepEqual([missing.code, missing.json.kind], [2, 'work-not-found']);
    owner.child.kill('SIGTERM');
    assert.equal((await owner.result).code, 0);
  },
);
