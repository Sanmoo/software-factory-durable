import assert from 'node:assert/strict';
import { test } from 'node:test';
import { registerHarnessFailures } from '../../src/control/durable/credential-waits.js';
import { openStore } from '../../src/control/durable/store.js';
import type { FactoryDefinitionPort, RetroOptions, RetroPorts } from '../../src/control/types.js';
import { retroSettings, retroWorld } from './retro-investigation-fixture.js';
import type { SeededWork } from './retro-fixture.js';
import { call, unavailable } from './triage-investigation-fixture.js';

// What a Retro is charged and where it waits. Real Control, real Retrospector session under a scripted provider, the Investigation
// Environment in process, the investigation clock moved by hand. The Harness's own limit is what `completion` reports in place of the session's end.
const difficult: SeededWork = { number: 1, patch: { result: 'delivered', corrections: [{ correctionId: 'c-1' } as never] } };
const outputs = [{ repository: 'acme/project', retroLabel: 'factory:retro', triageRequestLabel: 'needs-triage' }];
const minutes = (count: number) => count * 60_000;
const hours = (count: number) => count * minutes(60);
const credential = 'credentials/retrospector.json';
const quota = 'WORKER_HARNESS_QUOTA_LIMIT';
const limited =
  (code: string, ...on: number[]) =>
  (completion: object, attempt: number) =>
    on.includes(attempt) ? ({ status: 'failure', code } as never) : (completion as never);
const conclude = (work_id: string) => () => call('concluir_retro', { works: [{ work_id, state: 'investigated' }], candidates: [] });
type World = Awaited<ReturnType<typeof retroWorld>>;
const rows = async (w: World) => (await w.status()).retro!.investigations;
const attemptsOf = async (w: World, retro_id: string) =>
  ((await w.retroDocument(retro_id))?.attempts ?? []).map(attempt => [attempt.end?.code, attempt.end?.charge]);

test('a quota the provider reported charges no attempt: the Retro waits for its credential and spends no investigation time', async t => {
  let workId = '';
  const w = await retroWorld(t, {
    works: [difficult],
    settings: { attempts: 2, investigationMinutes: 60 },
    script: [() => unavailable, () => conclude(workId)()],
    ports: { credential },
    completion: limited(quota, 1),
  });
  workId = w.ids[0]!;
  const registered = await w.firstRetro();
  await w.waitFor('the first attempt to end with its diagnosis', async () => ((await attemptsOf(w, registered.retro_id))[0]?.[0] ? true : undefined));
  assert.deepEqual(await attemptsOf(w, registered.retro_id), [[quota, 'exempt']]);
  const [row] = await rows(w);
  assert.deepEqual([row!.attempts, row!.waiting?.credential, row!.waiting?.reason], [{ made: 1, charged: 0, left: 2 }, credential, 'quota']);
  assert.deepEqual(row!.limits, { attempts: 2, investigationMinutes: 60 });
  assert.match(row!.nextAction, /costs no attempt and no investigation time/);
  w.time.advance(minutes(10));
  await w.poll();
  await w.poll();
  assert.equal(w.bodies.length, 1, 'no session starts while the credential waits');
  w.time.advance(hours(1));
  const done = await w.settled(registered.retro_id, 'completed');
  assert.equal(done.state, 'completed');
  assert.deepEqual(await attemptsOf(w, registered.retro_id), [
    [quota, 'exempt'],
    ['RETRO_RESULT_RECORDED', 'charged'],
  ]);
});

test('a limit another role met holds the Retro, and the Retro starts after the wait', async t => {
  let workId = '';
  const w = await retroWorld(t, { works: [difficult], script: [() => conclude(workId)()], ports: { credential }, paused: true });
  workId = w.ids[0]!;
  await w.stop();
  const store = await openStore(w.storagePath);
  try {
    await registerHarnessFailures(store.session, [
      { executionId: 'x-1', code: quota, quota: { resetsAt: null, credential }, at: new Date(w.time.clock.now()).toISOString() },
    ]);
  } finally {
    await store.close();
  }
  await w.start();
  await w.setPaused('unpause');
  const registered = await w.firstRetro();
  await w.poll();
  await w.poll();
  assert.equal(w.bodies.length, 0, 'the held Retro starts no session');
  assert.equal((await w.retro(registered.retro_id))?.state, 'investigating', 'it holds its place and its turn');
  assert.equal((await rows(w))[0]?.waiting?.reason, 'quota');
  w.time.advance(hours(1));
  await w.settled(registered.retro_id, 'completed');
});

/** A Factory definition the test replaces: the Retro it asks for, applied at the next polling cycle. */
function definitionOf(context: { options: RetroOptions; ports: RetroPorts }) {
  let pending: RetroOptions | undefined;
  let commits = 0;
  const port: FactoryDefinitionPort = {
    commit: () => `c${commits}`,
    async apply() {
      if (!pending) return null;
      const retro = pending;
      pending = undefined;
      return { commit: `c${++commits}`, composed: { retro, retroInvestigation: context.ports } };
    },
    hold() {},
    release() {},
    fixed: () => undefined,
  };
  return { port, apply: (retro: RetroOptions) => void (pending = retro) };
}

test('a Retro that the definition turns off during its wait is cancelled at the application, and turning it on again does not reactivate it', async t => {
  let workId = '';
  let definitions!: ReturnType<typeof definitionOf>;
  const w = await retroWorld(t, {
    works: [difficult],
    script: [() => unavailable, () => conclude(workId)()],
    ports: { credential },
    completion: limited(quota, 1),
    definition: context => (definitions = definitionOf(context)).port,
  });
  workId = w.ids[0]!;
  const registered = await w.firstRetro();
  await w.waitFor('the attempt to end with its diagnosis', async () => ((await attemptsOf(w, registered.retro_id))[0]?.[0] ? true : undefined));
  // Off during the wait: the application cancels the Retro, with the reason and no partial result.
  definitions.apply({ settings: { ...retroSettings, repository: false, factory: false }, repositories: ['acme/project'], repositoryOutputs: [] });
  const cancelled = await w.settled(registered.retro_id, 'failed');
  assert.deepEqual([cancelled.code, cancelled.candidates, cancelled.works.map(work => work.state)], ['RETRO_DISABLED_BY_DEFINITION', [], [null]]);
  // On again, and the wait ends: the cancelled Retro stays as it was.
  definitions.apply({ settings: retroSettings, repositories: ['acme/project'], repositoryOutputs: outputs });
  await w.poll();
  w.time.advance(hours(2));
  await w.poll();
  await w.poll();
  const kept = await w.retro(registered.retro_id);
  assert.deepEqual([kept?.state, kept?.code], ['failed', 'RETRO_DISABLED_BY_DEFINITION']);
  assert.equal((await attemptsOf(w, registered.retro_id)).length, 1, 'no session of the cancelled Retro started');
});
