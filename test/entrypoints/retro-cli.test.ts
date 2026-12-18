import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { Control, RetroSettings, RetroSummaryView, RetrosView, RetroView } from '../../src/control/index.js';
import { serveControl } from '../../src/entrypoints/controller/serve.js';
import { main } from '../../src/entrypoints/cli.js';
import { seedRetroWorks, type SeededWork } from '../control/retro-fixture.js';
import { githubDoubles, manualClock, scope } from '../control/doubles.js';

// The Retro the operator registers by command, through the REAL CLI in process over the real controller socket and a real Control storage:
// `factory retro run <owner/repo>`, `factory retros` and `factory retro <id>`. Which Works a Retro takes is decided in
// test/control/retro-rules.test.ts; here what the operator reads, that a command enters the installation's queue and that nothing about a
// session is shown.
const settings: RetroSettings = {
  everyDays: 7,
  environment: { memoryGiB: 2, processes: 512, commandSeconds: 120 },
  repository: true,
  factory: true,
  investigatedWorks: 5,
  tickets: 3,
  investigationMinutes: 60,
  attempts: 2,
};
const delivered: SeededWork = { number: 1, patch: { result: 'delivered' } };
const questioned: SeededWork = { number: 2, patch: { result: 'delivered', corrections: [{ correctionId: 'c-1' } as never] } };
const cancelled: SeededWork = { number: 3, patch: { result: 'cancelled', losses: [{ at: 'now' } as never] } };
const open: SeededWork = { number: 4, patch: { result: 'open', corrections: [{ correctionId: 'c-2' } as never] } };
const cleaned: SeededWork = {
  number: 5,
  patch: {
    result: 'delivered',
    retention: { state: 'expired', inventory: null, removals: [], removed: { logs: 2, sessions: 2, bytes: 2048 } } as never,
  },
};

type Cli = { code: number; json: unknown; failure: { code: string } | undefined; stderr: string };
type Receipt = { outcome: string; state: string; code: string | null; works: { ticket: string; signals: string[]; work_id: string }[]; retro_id: string };
async function world(t: { after(fn: () => Promise<void> | void): void }, works: readonly SeededWork[], retro = true) {
  const root = await mkdtemp(join(tmpdir(), 'factory-retro-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const ids = await seedRetroWorks(root, works);
  const github = githubDoubles({ issues: [], pulls: {} });
  const polling = manualClock();
  const control: Control = await openControl(root, retro, polling.clock, github);
  const stop = new AbortController();
  const running = polling.watch(control.run(stop.signal));
  t.after(async () => {
    if (!stop.signal.aborted) {
      stop.abort();
      await running;
    }
  });
  await polling.sleeping();
  await mkdir(join(root, 'run'), { recursive: true, mode: 0o700 });
  const status = (await control.inspect({ kind: 'status' })) as { controller_run_id: string };
  const server = await serveControl(join(root, 'run', 'control.sock'), control, status.controller_run_id, () => {});
  t.after(() => server.close());
  /** One complete polling cycle: the queue starts the Retro waiting in it. */
  const poll = async () => {
    if (polling.isSleeping()) polling.advance();
    await polling.sleeping();
  };
  return { ids, poll, cli: (...args: string[]) => invoke(root, args) };
}

/** The installation's Control over its own storage: the Retro is composed only with its block (`retro: false` stands for a definition without it). */
async function openControl(
  root: string,
  retro: boolean,
  clock: ReturnType<typeof manualClock>['clock'],
  github: ReturnType<typeof githubDoubles>,
): Promise<Control> {
  const { openControl: open } = await import('../../src/control/index.js');
  return open({
    storagePath: join(root, 'data/control.sqlite'),
    runtimeInventory: 'empty',
    access: {
      tracker: github.tracker,
      repository: github.repository,
      repositories: [scope],
      sources: [{ tracker: 'github', repository: 'acme/project', discover: false }],
    },
    polling: { intervalSeconds: 60, clock },
    ...(retro ? { retro: { settings, repositories: ['acme/project'] } } : {}),
  });
}

/** The text of a failed CLI answer, for a failure message that shows what the CLI printed. */
const refusalText = (result: Cli) => `${JSON.stringify(result.json)} ${result.stderr}`;

/** One `factory ...` line through the CLI's `main`, with the operator's `--root` and `--json`. */
async function invoke(root: string, args: string[]): Promise<Cli> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const { log, error } = console;
  console.log = (line: string) => void stdout.push(line);
  console.error = (line: string) => void stderr.push(line);
  try {
    const code = await main([...args, '--root', root, '--json']);
    const lines = stderr.join('\n').trim().split('\n').filter(Boolean);
    return {
      code,
      json: stdout.length ? JSON.parse(stdout.join('\n')) : undefined,
      failure: lines.length ? (JSON.parse(lines.at(-1)!) as { code: string }) : undefined,
      stderr: stderr.join('\n'),
    };
  } finally {
    console.log = log;
    console.error = error;
  }
}

/** The Retro a `factory retro <id>` line shows, refusing a view that says it does not exist. */
function shownRetro(view: RetroView): RetroSummaryView {
  assert.equal(view.kind, 'retro', JSON.stringify(view));
  if (view.kind !== 'retro') throw new Error('unreachable');
  return view.retro;
}

/** The keys a Retro view carries: the repository, its state, the failure's code, the chosen Works, the Candidates, the cost and the report page. Never a session. */
const retroKeys = [
  'candidateCounts',
  'candidates',
  'code',
  'costUsd',
  'endedAt',
  'leavesReport',
  'passed',
  'publishingHold',
  'registeredAt',
  'rejectedCandidates',
  'report',
  'reportCode',
  'reportPage',
  'repository',
  'retro_id',
  'sequence',
  'startedAt',
  'state',
  'works',
];

test('the schedule queues a due Retro, the queue starts it, and the CLI shows it with nothing of any session', async t => {
  const w = await world(t, [delivered, questioned, cancelled, open, cleaned]);
  const listed = (await w.cli('retros')).json as RetrosView;
  assert.equal(listed.retros.length, 1, 'the first Retro of the repository runs by itself');
  const retro = shownRetro((await w.cli('retro', listed.retros[0]!.retro_id)).json as RetroView);
  assert.deepEqual(Object.keys(retro).sort(), retroKeys, 'no session content, no log: the view is a Retro, not a transcript');
  assert.deepEqual([retro.repository, retro.state, retro.code], ['acme/project', 'investigating', null]);
  assert.equal(retro.leavesReport, false, 'an investigating Retro leaves no report');
  assert.deepEqual(retro.candidateCounts, { published: 0, unpublished: 0 }, 'nothing counted before a result');
  assert.ok(retro.startedAt, 'the start of the Retro is recorded when it leaves the queue');
  assert.deepEqual(
    [retro.candidates, retro.rejectedCandidates, retro.costUsd, retro.endedAt],
    [[], [], null, null],
    'no result is recorded yet, and no cost is measured',
  );
  assert.deepEqual(
    retro.works.map(work => [work.ticket, work.signals]),
    [
      ['acme/project#3', ['loss', 'cancelled']],
      ['acme/project#2', ['correction']],
    ],
    'the cancelled Work with two signals first; the open Work and the cleaned one are not eligible',
  );

  const { code, json } = await w.cli('retro', 'run', 'acme/project');
  assert.equal(code, 0, JSON.stringify(json));
  const receipt = json as Receipt;
  assert.equal(receipt.outcome, 'accepted');
  assert.deepEqual([receipt.state, receipt.code, receipt.works], ['queued', null, []], 'the command enters the installation queue');
  const queued = shownRetro((await w.cli('retro', receipt.retro_id)).json as RetroView);
  assert.deepEqual([queued.state, queued.startedAt, queued.endedAt, queued.works], ['queued', null, null, []]);

  await w.poll();
  const list = (await w.cli('retros')).json as RetrosView;
  assert.deepEqual(
    list.retros.map(item => [item.repository, item.state, item.code, item.works.length]),
    [
      ['acme/project', 'investigating', null, 2],
      ['acme/project', 'queued', null, 0],
    ],
  );
});

test('a Retro asked while another one investigates waits in the queue and starts only on its turn', async t => {
  const w = await world(t, [delivered, questioned]);
  const first = (await w.cli('retros')).json as RetrosView;
  const running = first.retros[0]!;
  assert.equal(running.state, 'investigating');
  const second = (await w.cli('retro', 'run', 'acme/project')).json as Receipt;
  assert.notEqual(running.retro_id, second.retro_id);
  assert.deepEqual([second.state, second.works], ['queued', []], 'the second Retro waits for the first');
  await w.poll();
  const list = (await w.cli('retros')).json as RetrosView;
  assert.deepEqual(
    list.retros.map(item => [item.retro_id, item.state]),
    [
      [running.retro_id, 'investigating'],
      [second.retro_id, 'queued'],
    ],
    'one Retro at a time: the second keeps waiting while the first investigates',
  );
  assert.equal(shownRetro((await w.cli('retro', running.retro_id)).json as RetroView).passed, 0, 'nothing passes before the result is recorded');
});

test('`retro cancel` ends a Retro not yet finished with CANCELLED_BY_OPERATOR, and the Works stay eligible for the next one', async t => {
  const w = await world(t, [delivered, questioned]);
  const registered = ((await w.cli('retros')).json as RetrosView).retros[0]!;
  assert.equal(registered.state, 'investigating', 'the due Retro started by itself');
  // A Retro still waiting in the queue is cancelled the same way.
  const waiting = (await w.cli('retro', 'run', 'acme/project')).json as Receipt;
  assert.equal(waiting.state, 'queued');
  const dequeued = (await w.cli('retro', 'cancel', waiting.retro_id)).json as { outcome: string; state: string; code: string; attempt: string | null };
  assert.deepEqual(
    [dequeued.outcome, dequeued.state, dequeued.code, dequeued.attempt],
    ['accepted', 'failed', 'CANCELLED_BY_OPERATOR', null],
    'a queued Retro ends before its turn',
  );
  const cancelled = await w.cli('retro', 'cancel', registered.retro_id, '--request-id', 'req-cancel-1');
  assert.equal(cancelled.code, 0, refusalText(cancelled));
  assert.deepEqual(cancelled.json, {
    kind: 'durable',
    request_id: 'req-cancel-1',
    operation: 'retro-cancel',
    retro_id: registered.retro_id,
    outcome: 'accepted',
    reason: null,
    state: 'failed',
    code: 'CANCELLED_BY_OPERATOR',
    attempt: null,
    nextStep: 'The Retro is over: nothing was published, no report was written and its Works stay eligible for the next Retro.',
  });
  // The same request identity and content returns the recorded receipt; the Retro stays failed with its code.
  const repeated = await w.cli('retro', 'cancel', registered.retro_id, '--request-id', 'req-cancel-1');
  assert.equal(repeated.code, 0);
  assert.deepEqual(repeated.json, cancelled.json);
  const shown = shownRetro((await w.cli('retro', registered.retro_id)).json as RetroView);
  assert.deepEqual([shown.state, shown.code], ['failed', 'CANCELLED_BY_OPERATOR']);
  assert.deepEqual(
    [shown.candidates, shown.works.map(work => [work.state, work.reference]), shown.passed],
    [[], registered.works.map(() => [null, null]), 0],
    'nothing was published or passed',
  );
  assert.deepEqual(
    ((await w.cli('retros')).json as RetrosView).retros.map(retro => [retro.state, retro.code]),
    [
      ['failed', 'CANCELLED_BY_OPERATOR'],
      ['failed', 'CANCELLED_BY_OPERATOR'],
    ],
    'the list shows the code of each failure',
  );
  // A Retro already ended is refused with the reason, and nothing changes.
  const refused = await w.cli('retro', 'cancel', registered.retro_id);
  assert.equal(refused.code, 2);
  assert.deepEqual(
    [
      (refused.json as { outcome: string }).outcome,
      (refused.json as { reason: string }).reason,
      (refused.json as { state: string }).state,
      (refused.json as { code: string }).code,
    ],
    ['not-applied', 'RETRO_ALREADY_ENDED', 'failed', 'CANCELLED_BY_OPERATOR'],
  );
  // The Works of the cancelled Retro are still eligible: the next Retro hands over the same ones.
  const queued = (await w.cli('retro', 'run', 'acme/project')).json as Receipt;
  await w.poll();
  const next = shownRetro((await w.cli('retro', queued.retro_id)).json as RetroView);
  assert.notEqual(next.retro_id, registered.retro_id);
  assert.equal(next.state, 'investigating');
  assert.deepEqual(
    next.works.map(work => work.work_id),
    registered.works.map(work => work.work_id),
  );
});

test('`retro cancel` refuses a Retro that completed and a Retro that does not exist, with the reason', async t => {
  const w = await world(t, [delivered]);
  const completed = ((await w.cli('retros')).json as RetrosView).retros[0]!;
  assert.equal(completed.state, 'completed', 'the due Retro without a difficult Work completed by itself');
  const refused = await w.cli('retro', 'cancel', completed.retro_id);
  assert.equal(refused.code, 2);
  assert.deepEqual(
    [
      (refused.json as { outcome: string }).outcome,
      (refused.json as { reason: string }).reason,
      (refused.json as { state: string }).state,
      (refused.json as { code: string | null }).code,
    ],
    ['not-applied', 'RETRO_ALREADY_ENDED', 'completed', null],
  );
  const missing = await w.cli('retro', 'cancel', '0b9c6a52-3d3e-4c8f-9a51-000000000009');
  assert.equal(missing.code, 2);
  assert.deepEqual(
    [(missing.json as { outcome: string }).outcome, (missing.json as { reason: string }).reason, (missing.json as { state: string | null }).state],
    ['not-applied', 'RETRO_NOT_FOUND', null],
  );
  assert.match((missing.json as { nextStep: string }).nextStep, /factory retros/);
});

test('a repository that is not served is refused with the reason, and nothing is registered', async t => {
  const w = await world(t, []);
  const refused = await w.cli('retro', 'run', 'acme/other');
  assert.equal(refused.code, 2);
  assert.deepEqual(refused.json, { kind: 'refused', code: 'RETRO_REPOSITORY_NOT_SERVED' });
  const list = (await w.cli('retros')).json as RetrosView;
  assert.deepEqual(list.retros, []);
});

test('without Work difficult the Retro completes without investigation, and the next one finds no eligible Work', async t => {
  const w = await world(t, [delivered]);
  const auto = (await w.cli('retros')).json as RetrosView;
  const done = auto.retros[0]!;
  assert.deepEqual([done.state, done.code, done.works], ['completed', null, []]);
  assert.equal(done.passed, 1, 'the eligible Work without a signal passed');
  assert.ok(done.startedAt && done.endedAt, 'a Retro that settled without investigation names its start and its end');
  const second = (await w.cli('retro', 'run', 'acme/project')).json as Receipt;
  assert.deepEqual([second.state, second.works], ['queued', []]);
  await w.poll();
  const again = shownRetro((await w.cli('retro', second.retro_id)).json as RetroView);
  assert.deepEqual([again.state, again.works], ['completed', []]);
  assert.equal(again.passed, 0, 'nothing was left to pass');
  assert.equal(again.report, null, 'a Retro completed without investigation has no report');
  assert.equal(again.leavesReport, false, 'a Retro completed without investigation leaves no report');
});

test('a Factory definition without the `retro` block registers nothing, and a Retro that does not exist is told so', async t => {
  const w = await world(t, [delivered], false);
  assert.deepEqual(((await w.cli('retros')).json as RetrosView).retros, [], 'the list is empty');
  const refused = await w.cli('retro', 'run', 'acme/project');
  assert.deepEqual([refused.code, refused.json], [2, { kind: 'refused', code: 'RETRO_NOT_ENABLED' }]);
  const absent = await w.cli('retro', '0b9c6a52-3d3e-4c8f-9a51-000000000009');
  assert.equal(absent.code, 2);
  assert.deepEqual((absent.json as RetroView).kind, 'retro-not-found');
});

test('the command line: `retro run` needs a repository, `retro` needs an identity, and a view takes no request identity', async t => {
  const w = await world(t, []);
  for (const line of [
    ['retro'],
    ['retro', 'run'],
    ['retro', 'run', 'not-a-repository'],
    ['retro', 'not-an-identity'],
    ['retro', 'cancel'],
    ['retro', 'cancel', 'not-an-identity'],
    ['retros', 'extra'],
    ['retros', '--request-id', 'x'],
  ]) {
    const result = await w.cli(...line);
    assert.equal(result.code, 2, `${line.join(' ')} is refused`);
    assert.equal(result.failure?.code, 'INVALID_ARGUMENTS');
  }
});
