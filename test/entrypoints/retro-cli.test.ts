import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { Control, RetroSettings, RetroSummaryView, RetrosView, RetroView } from '../../src/control/index.js';
import { serveControl } from '../../src/entrypoints/controller/serve.js';
import { main } from '../../src/entrypoints/cli.js';
import { seedRetroWorks, type SeededWork } from '../control/retro-fixture.js';

// The Retro the operator registers by command, through the REAL CLI in process over the real controller socket and a real Control storage:
// `factory retro run <owner/repo>`, `factory retros` and `factory retro <id>`. Which Works a Retro takes is decided in
// test/control/retro-rules.test.ts; here what the operator reads, and that nothing about a session is shown.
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
async function world(t: { after(fn: () => Promise<void> | void): void }, works: readonly SeededWork[], retro = true) {
  const root = await mkdtemp(join(tmpdir(), 'factory-retro-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const ids = await seedRetroWorks(root, works);
  const control: Control = await openControl(root, retro);
  await mkdir(join(root, 'run'), { recursive: true, mode: 0o700 });
  const status = (await control.inspect({ kind: 'status' })) as { controller_run_id: string };
  const server = await serveControl(join(root, 'run', 'control.sock'), control, status.controller_run_id, () => {});
  t.after(() => server.close());
  return { ids, cli: (...args: string[]) => invoke(root, args) };
}

/** The installation's Control over its own storage: the Retro is composed only with its block (`retro: false` stands for a definition without it). */
async function openControl(root: string, retro: boolean): Promise<Control> {
  const { openControl: open } = await import('../../src/control/index.js');
  return open({
    storagePath: join(root, 'data/control.sqlite'),
    runtimeInventory: 'empty',
    ...(retro ? { retro: { settings, repositories: ['acme/project'] } } : {}),
  });
}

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

/** The keys a Retro view carries: the repository, its state, the failure's code, the chosen Works, the Candidates and the cost. Never a session. */
const retroKeys = [
  'candidates',
  'code',
  'costUsd',
  'endedAt',
  'passed',
  'registeredAt',
  'rejectedCandidates',
  'repository',
  'retro_id',
  'sequence',
  'state',
  'works',
];

test('`retro run` registers the Retro of an eligible repository and nothing is shown of any session', async t => {
  const w = await world(t, [delivered, questioned, cancelled, open, cleaned]);
  const { code, json } = await w.cli('retro', 'run', 'acme/project');
  assert.equal(code, 0, JSON.stringify(json));
  const receipt = json as { outcome: string; state: string; code: string | null; works: { ticket: string; signals: string[] }[]; retro_id: string };
  assert.equal(receipt.outcome, 'accepted');
  // The Retrospector exists: the Retro is registered `investigating`, with the Works it hands over, and nothing passes yet.
  assert.deepEqual([receipt.state, receipt.code], ['investigating', null]);
  assert.deepEqual(
    receipt.works.map(work => [work.ticket, work.signals]),
    [
      ['acme/project#3', ['loss', 'cancelled']],
      ['acme/project#2', ['correction']],
    ],
    'the cancelled Work with two signals first; the open Work and the cleaned one are not eligible',
  );

  const shown = await w.cli('retro', receipt.retro_id);
  assert.equal(shown.code, 0);
  const retro = shownRetro(shown.json as RetroView);
  assert.deepEqual(Object.keys(retro).sort(), retroKeys, 'no session content, no log: the view is a Retro, not a transcript');
  assert.deepEqual([retro.repository, retro.state, retro.code], ['acme/project', 'investigating', null]);
  assert.deepEqual(
    [retro.candidates, retro.rejectedCandidates, retro.costUsd, retro.endedAt],
    [[], [], null, null],
    'no result is recorded yet, and no cost is measured',
  );
  assert.deepEqual(
    retro.works,
    receipt.works.map(work => ({ ...work, costUsd: 0 })),
    'each handed Work is shown with its signals, and no state before the result',
  );

  const listed = await w.cli('retros');
  assert.equal(listed.code, 0);
  const list = listed.json as RetrosView;
  assert.deepEqual(
    list.retros.map(item => [item.repository, item.state, item.code, item.works.length]),
    [['acme/project', 'investigating', null, 2]],
  );
});

test('the Retro with a difficult Work passes nothing, and the next one chooses the same Works', async t => {
  const w = await world(t, [delivered, questioned]);
  const first = (await w.cli('retro', 'run', 'acme/project')).json as { retro_id: string; works: { work_id: string }[] };
  const second = (await w.cli('retro', 'run', 'acme/project')).json as { retro_id: string; works: { work_id: string }[] };
  assert.notEqual(first.retro_id, second.retro_id);
  assert.deepEqual(
    second.works.map(work => work.work_id),
    first.works.map(work => work.work_id),
    'a failed Retro leaves every Work eligible, so the same ones come back',
  );
  const shown = shownRetro((await w.cli('retro', second.retro_id)).json as RetroView);
  assert.equal(shown.passed, 0, 'the delivered Work without a signal did not pass either: nothing is investigated');
});

test('a repository that is not served is refused with the reason, and nothing is registered', async t => {
  const w = await world(t, [delivered]);
  const refused = await w.cli('retro', 'run', 'acme/other');
  assert.equal(refused.code, 2);
  assert.deepEqual(refused.json, { kind: 'refused', code: 'RETRO_REPOSITORY_NOT_SERVED' });
  const list = (await w.cli('retros')).json as RetrosView;
  assert.deepEqual(list.retros, []);
});

test('without Work difficult the Retro completes without investigation, and the next one finds no eligible Work', async t => {
  const w = await world(t, [delivered]);
  const first = (await w.cli('retro', 'run', 'acme/project')).json as { state: string; code: string | null; works: unknown[]; retro_id: string };
  assert.deepEqual([first.state, first.code, first.works], ['completed', null, []]);
  assert.equal(shownRetro((await w.cli('retro', first.retro_id)).json as RetroView).passed, 1, 'the eligible Work without a signal passed');
  const second = (await w.cli('retro', 'run', 'acme/project')).json as { state: string; works: unknown[]; retro_id: string };
  assert.deepEqual([second.state, second.works], ['completed', []]);
  assert.equal(shownRetro((await w.cli('retro', second.retro_id)).json as RetroView).passed, 0, 'nothing was left to pass');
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
  const w = await world(t, [delivered]);
  for (const line of [
    ['retro'],
    ['retro', 'run'],
    ['retro', 'run', 'not-a-repository'],
    ['retro', 'not-an-identity'],
    ['retros', 'extra'],
    ['retros', '--request-id', 'x'],
  ]) {
    const result = await w.cli(...line);
    assert.equal(result.code, 2, `${line.join(' ')} is refused`);
    assert.equal(result.failure?.code, 'INVALID_ARGUMENTS');
  }
});
