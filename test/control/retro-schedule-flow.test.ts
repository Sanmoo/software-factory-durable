import assert from 'node:assert/strict';
import { test } from 'node:test';
import { until } from '../runner/budget.js';
import { retroDayMs } from '../../src/control/rules/retro-schedule.js';
import { call, type ModelTurn } from './triage-investigation-fixture.js';
import { retroWorld } from './retro-investigation-fixture.js';
import { seedRetroWorks, type SeededWork } from './retro-fixture.js';

// The schedule and the queue of the Retros, over the real Control, SQLite and calendar: which Retro is due, when the next one runs, the
// serialization across repositories, the pause, the retention before the read and the status per repository. The Retrospector is scripted
// at the model provider boundary; a turn that waits for the test to open it lets the test observe the Retro between its start and its result.
const delivered = (number: number, patch: Record<string, unknown> = {}): SeededWork => ({ number, patch: { result: 'delivered', ...patch } as never });
const difficult = (number: number, repository?: string): SeededWork => ({
  ...delivered(number, { corrections: [{ correctionId: `c-${number}` } as never] }),
  ...(repository === undefined ? {} : { repository }),
});
const instant = (ms: number) => new Date(ms).toISOString();
const zero = Date.UTC(2026, 0, 1);
/** A scripted conclusion of a Retro that waits for the test to open it, so the queue can be observed with the Retro under way. */
function waitingTurn(workId: () => string) {
  let open!: () => void;
  const opened = new Promise<void>(resolve => (open = resolve));
  const turn = (async () => {
    await opened;
    return call('concluir_retro', { works: [{ work_id: workId(), state: 'investigated' }], candidates: [] });
  }) as ModelTurn;
  return { turn, open };
}

test('a due Retro runs without command, the period counts from its start, and no eligible Work registers nothing until one appears', async t => {
  const w = await retroWorld(t, { works: [delivered(1)], script: [] });
  const first = await w.firstRetro();
  assert.deepEqual([first.state, first.passed, first.startedAt], ['completed', 1, instant(zero)], 'the first Retro runs by itself');
  assert.equal(first.report ?? null, null, 'a Retro completed without investigation has no report');
  assert.equal(first.leavesReport, false, 'a Retro completed without investigation leaves no report');
  const status = await w.status();
  assert.deepEqual(
    status.retro?.repositories.map(item => item.repository),
    ['acme/project'],
  );
  assert.deepEqual(status.retro?.repositories[0]?.last, {
    retro_id: first.retro_id,
    state: 'completed',
    code: null,
    publishingHold: null,
    reportCode: null,
    registeredAt: instant(zero),
    startedAt: instant(zero),
    endedAt: instant(zero),
  });
  assert.equal(status.retro?.repositories[0]?.nextDueAt, instant(zero + 7 * retroDayMs));

  // Two periods pass with no eligible Work: nothing is registered.
  w.advance(14 * retroDayMs);
  await w.poll();
  await w.poll();
  assert.equal((await w.retros()).length, 1, 'a period passed without an eligible Work registers no Retro');

  // A new Work ends long after the period: the Retro runs at once.
  await w.stop();
  await seedRetroWorks(w.root, [delivered(2)]);
  await w.start();
  const retros = await w.retros();
  assert.equal(retros.length, 2, 'the due Retro runs when an eligible Work appears');
  assert.deepEqual([retros[1]!.state, retros[1]!.passed, retros[1]!.startedAt], ['completed', 1, instant(zero + 14 * retroDayMs)]);

  // Another eligible Work, one millisecond before the period: the next Retro waits; at the period it runs.
  await w.stop();
  await seedRetroWorks(w.root, [delivered(3)]);
  await w.start();
  assert.equal((await w.retros()).length, 2, 'the following Retro waits the period since the start of the previous one');
  w.advance(7 * retroDayMs - 1);
  await w.poll();
  assert.equal((await w.retros()).length, 2, 'one millisecond short of the period');
  w.advance(1);
  await w.poll();
  const list = await w.retros();
  assert.equal(list.length, 3);
  assert.deepEqual([list[2]!.state, list[2]!.startedAt], ['completed', instant(zero + 21 * retroDayMs)]);
});

test('a failed Retro leaves its Works eligible, and after a long stop one Retro runs on the return, not one per lost period', async t => {
  let workId = '';
  const w = await retroWorld(t, {
    works: [difficult(1)],
    // One attempt only: the attempt that ends without a result spends the attempts, the Retro fails and its Work stays eligible.
    settings: { attempts: 1 },
    script: [
      () => 'Investigação concluída sem registrar.',
      () => call('concluir_retro', { works: [{ work_id: workId, state: 'investigated' }], candidates: [] }),
    ],
  });
  workId = w.ids[0]!;
  const first = await w.firstRetro();
  const failed = await w.settled(first.retro_id, 'failed');
  assert.equal(failed.code, 'RETRO_ATTEMPTS_EXHAUSTED');
  assert.equal(failed.startedAt, instant(zero));
  const status = await w.status();
  assert.deepEqual(status.retro?.repositories[0]?.last, {
    retro_id: first.retro_id,
    state: 'failed',
    code: 'RETRO_ATTEMPTS_EXHAUSTED',
    publishingHold: null,
    reportCode: null,
    registeredAt: instant(zero),
    startedAt: instant(zero),
    endedAt: failed.endedAt,
  });
  assert.equal(status.retro?.repositories[0]?.nextDueAt, instant(zero + 7 * retroDayMs), 'the period counts from the failed start too');
  assert.equal(failed.passed, 0, 'a failed Retro passes nothing');

  await w.stop();
  w.advance(21 * retroDayMs);
  await w.start();
  const resumed = (await w.retros())[1]!;
  assert.notEqual(resumed.retro_id, first.retro_id);
  const done = await w.settled(resumed.retro_id, 'completed');
  assert.equal(done.startedAt, instant(zero + 21 * retroDayMs), 'the Retro runs once on the return');
  assert.equal(done.passed, 1, 'the eligible Work of the failed Retro is handed over and passes');
  await w.poll();
  await w.poll();
  assert.equal((await w.retros()).length, 2, 'one Retro on the return, never one per lost period');
});

test('two due repositories run their Retros one after the other, and a command Retro waits in the queue', async t => {
  let workA = '';
  let workB = '';
  const first = waitingTurn(() => workA);
  const second = waitingTurn(() => workB);
  const w = await retroWorld(t, {
    works: [difficult(1), difficult(2, 'acme/other')],
    repositories: ['acme/project', 'acme/other'],
    script: [first.turn, second.turn],
  });
  workA = w.ids[0]!;
  workB = w.ids[1]!;
  const started = await until('the first Retro to ask the model', async () => ((await w.retros()).length === 2 ? await w.retros() : undefined));
  assert.deepEqual(
    started.map(retro => [retro.repository, retro.state]),
    [
      ['acme/project', 'investigating'],
      ['acme/other', 'queued'],
    ],
    'one due Retro runs; the other repository waits in the queue',
  );
  await until('the first model request', async () => (w.bodies.length === 1 ? true : undefined), 1);

  const manual = await w.runRetro('acme/project');
  assert.deepEqual([manual.state, manual.works], ['queued', []], 'the command enters the queue behind the others');
  await w.poll();
  assert.equal(w.bodies.length, 1, 'no second Retro starts while the first investigates');
  assert.deepEqual(
    (await w.retros()).map(retro => [retro.retro_id, retro.state]),
    [
      [started[0]!.retro_id, 'investigating'],
      [started[1]!.retro_id, 'queued'],
      [manual.retro_id, 'queued'],
    ],
  );

  first.open();
  await w.settled(started[0]!.retro_id, 'completed');
  await w.settled(started[1]!.retro_id, 'investigating');
  const afterFirst = await w.retros();
  assert.deepEqual(
    afterFirst.map(retro => [retro.repository, retro.state]),
    [
      ['acme/project', 'completed'],
      ['acme/other', 'investigating'],
      ['acme/project', 'queued'],
    ],
    'the second due Retro starts only after the first completes',
  );
  await until('the second model request', async () => (w.bodies.length === 2 ? true : undefined), 1);

  second.open();
  await w.settled(started[1]!.retro_id, 'completed');
  const done = await w.settled(manual.retro_id, 'completed');
  assert.equal(done.passed, 0, 'the command Retro finds nothing eligible left and completes without a Retrospector');
  assert.equal(w.bodies.length, 2, 'never two Retrospectors at the same time');
});

test('a paused installation starts no Retro and the queue moves on the unpause', async t => {
  let workId = '';
  const w = await retroWorld(t, {
    works: [difficult(1)],
    paused: true,
    script: [() => call('concluir_retro', { works: [{ work_id: workId, state: 'investigated' }], candidates: [] })],
  });
  workId = w.ids[0]!;
  const [queued] = await w.retros();
  assert.deepEqual([queued?.state, queued?.startedAt, queued?.works], ['queued', null, []], 'the due Retro waits in the queue');
  assert.equal(w.bodies.length, 0, 'nothing starts while paused');
  await w.poll();
  await w.poll();
  assert.equal((await w.retros())[0]?.state, 'queued', 'the pause keeps the queue held');

  await w.setPaused('unpause');
  await w.poll();
  const done = await w.settled(queued!.retro_id, 'completed');
  assert.equal(done.passed, 1, 'the queue starts on the unpause and passes the Work');
  assert.equal((await w.retros())[0]?.state, 'completed');
});

test('with both outputs off no repository has a Retro: the schedule registers none and the command is refused', async t => {
  const w = await retroWorld(t, { works: [delivered(1)], settings: { repository: false, factory: false }, script: [] });
  await w.poll();
  await w.poll();
  assert.deepEqual(await w.retros(), [], 'no repository has a Retro with both outputs off');
  assert.equal((await w.status()).retro, undefined, 'status shows no repository with a Retro');
  const refused = await w.control().accept({ request_id: 'run-off', operation: 'retro-run', repository: 'acme/project', origin: 'local-cli' });
  assert.deepEqual(refused, { kind: 'refused', code: 'RETRO_NOT_ENABLED' });
});

test('an unavailable repository output behaves as off: with the factory output off the schedule, the command and the status see no Retro', async t => {
  const w = await retroWorld(t, {
    works: [delivered(1)],
    settings: { repository: true, factory: false },
    repositoryOutputs: null,
    script: [],
  });
  await w.poll();
  await w.poll();
  assert.deepEqual(await w.retros(), [], 'no repository has a Retro when its only on output is unavailable');
  assert.equal((await w.status()).retro, undefined, 'status shows no repository with a Retro');
  const refused = await w.control().accept({ request_id: 'run-unavailable', operation: 'retro-run', repository: 'acme/project', origin: 'local-cli' });
  assert.deepEqual(refused, { kind: 'refused', code: 'RETRO_NOT_ENABLED' });
});

test('a Work whose details the retention cleaned before its Retro starts is not handed to any Retro', async t => {
  const w = await retroWorld(t, { works: [difficult(1)], paused: true, script: [] });
  const [queued] = await w.retros();
  assert.equal(queued?.state, 'queued');
  await w.stop();
  // The retention sweep removes the Work's details and leaves the record expired; the queued Retro does not wait for it.
  await w.updateWork(w.ids[0]!, {
    retention: { state: 'expired', inventory: null, removals: [], removed: { logs: 1, sessions: 1, bytes: 100 } } as never,
  });
  await w.start();
  assert.equal((await w.retros())[0]?.state, 'queued');
  await w.setPaused('unpause');
  await w.poll();
  const done = await w.settled(queued!.retro_id, 'completed');
  assert.deepEqual([done.works, done.passed], [[], 0], 'the cleaned Work is not eligible and is handed to no Retro');
  assert.equal(w.bodies.length, 0, 'no Retrospector was launched for a cleaned Work');
});

test('a Host without the Retro prerequisites launches no Retro and refuses the manual command while the configuration stays valid', async t => {
  const w = await retroWorld(t, { works: [difficult(1)], script: [], hostAvailable: false });
  await w.poll();
  await w.poll();
  assert.deepEqual(await w.retros(), [], 'no Retro is registered while the Host lacks its prerequisites');
  assert.equal((await w.status()).retro, undefined, 'no repository shows a Retro while the Host cannot run it');
  const refused = await w.control().accept({ request_id: 'req-host-missing', operation: 'retro-run', repository: 'acme/project', origin: 'local-cli' });
  assert.deepEqual(refused, { kind: 'refused', code: 'RETRO_NOT_ENABLED' });
  // Works are still served as before: the installation's access and poller are untouched.
  assert.equal((await w.status()).paused, false);
});
