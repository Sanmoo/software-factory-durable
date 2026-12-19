import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { acceptRetroResume, retros } from '../../src/control/durable/retro.js';
import { openStore } from '../../src/control/durable/store.js';
import type { FactoryDefinitionPort, RetroCancelReceipt, RetroOptions, RetroPorts, RetroResumeReceipt, RetroSummaryView } from '../../src/control/types.js';
import { retroSettings, retroWorld } from './retro-investigation-fixture.js';
import type { SeededWork } from './retro-fixture.js';
import { call, unavailable } from './triage-investigation-fixture.js';

// A credential the provider refused, or a model it does not know, blocks the Retro until the Operator resumes the SAME Retro. Real Control,
// real Retrospector session under a scripted provider, the Investigation Environment in process, the investigation clock moved by hand.
const difficult: SeededWork = { number: 1, patch: { result: 'delivered', corrections: [{ correctionId: 'c-1' } as never] } };
const outputs = [{ repository: 'acme/project', retroLabel: 'factory:retro', triageRequestLabel: 'needs-triage' }];
const hours = (count: number) => count * 60 * 60_000;
const credential = 'credentials/retrospector.json';
const refused = 'WORKER_CREDENTIAL_REFUSED';
const unknownModel = 'WORKER_MODEL_NOT_FOUND';
const refusing =
  (code: string, ...on: number[]) =>
  (completion: object, attempt: number) =>
    on.includes(attempt) ? ({ status: 'failure', code } as never) : (completion as never);
const conclude = (work_id: string) => () => call('concluir_retro', { works: [{ work_id, state: 'investigated' }], candidates: [] });
type World = Awaited<ReturnType<typeof retroWorld>>;
const rows = async (w: World) => (await w.status()).retro!.investigations;
const attemptsOf = async (w: World, retro_id: string) =>
  ((await w.retroDocument(retro_id))?.attempts ?? []).map(attempt => [attempt.end?.code, attempt.end?.charge]);
let commands = 0;
const resume = async (w: World, retro_id: string, id = `retro-resume-${++commands}`) =>
  (await w.control().accept({ request_id: id, operation: 'retro-resume', retro_id, origin: 'local-cli' })) as RetroResumeReceipt;
/** The storage of a Control that died after the diagnosis and before the stop was confirmed: the attempt open, the cause on it, no block yet. */
async function asKilledAfterDiagnosis(w: World, retro_id: string) {
  const store = await openStore(w.storagePath);
  try {
    await store.session.commit(async tx => {
      const document = await tx.doc(retros, retro_id, null);
      document.attempts!.at(-1)!.end = null;
      delete document.retro!.block;
    }, BACKGROUND_CONTEXT);
  } finally {
    await store.close();
  }
}
/** A Retro blocked by `code` in its first attempt; `workId` is read by the script when the next session concludes. */
async function blockedWorld(
  t: Parameters<typeof retroWorld>[0],
  code: string,
  on: number[],
  more: { definition?: (context: { options: RetroOptions; ports: RetroPorts }) => FactoryDefinitionPort } = {},
) {
  const workId = { value: '' };
  const w = await retroWorld(t, {
    works: [difficult],
    settings: { attempts: 2, investigationMinutes: 60 },
    script: [...on.map(() => () => unavailable), () => conclude(workId.value)()],
    ports: { credential },
    completion: refusing(code, ...on),
    ...more,
  });
  workId.value = w.ids[0]!;
  const registered = await w.firstRetro();
  const blocked = await waitBlocked(w, registered.retro_id);
  return { w, blocked, retro_id: registered.retro_id };
}
const waitBlocked = (w: World, retro_id: string, attempts = 1) =>
  w.waitFor('the Retro to be blocked', async (): Promise<RetroSummaryView | undefined> => {
    const found = await w.retro(retro_id);
    return found?.block && (await attemptsOf(w, retro_id)).length === attempts ? found : undefined;
  });

for (const code of [refused, unknownModel])
  test(`${code} blocks the Retro without charging the attempt; only \`retro resume\` runs the same Retro again, whatever the definition says meanwhile`, async t => {
    let definitions!: ReturnType<typeof definitionOf>;
    const { w, blocked, retro_id } = await blockedWorld(t, code, [1], { definition: context => (definitions = definitionOf(context)).port });
    assert.deepEqual(await attemptsOf(w, retro_id), [[code, 'exempt']]);
    assert.deepEqual([blocked.state, blocked.block?.code, blocked.block?.credential], ['investigating', code, credential]);
    const [row] = await rows(w);
    assert.deepEqual(row!.attempts, { made: 1, charged: 0, left: 2 });
    assert.deepEqual([row!.blocked?.code, row!.waiting], [code, null], 'a block is no wait of the credential');
    assert.match(row!.nextAction, new RegExp(`factory retro resume ${retro_id}`));
    assert.match(row!.nextAction, /applying the definition alone does not release it/);
    // A definition applied and hours later: nothing starts by itself and the block stays.
    definitions.apply({ settings: { ...retroSettings, attempts: 4 }, repositories: ['acme/project'], repositoryOutputs: outputs });
    w.time.advance(hours(5));
    await w.poll();
    await w.poll();
    await w.restart();
    await w.poll();
    assert.equal(w.bodies.length, 1, 'no repetition, no matter how long it waits');
    const kept = await w.retro(retro_id);
    assert.deepEqual([kept?.state, kept?.block?.code], ['investigating', code]);
    const worksBefore = kept!.works.map(work => work.work_id);
    const receipt = await resume(w, retro_id);
    assert.deepEqual([receipt.outcome, receipt.reason, receipt.retro_id, receipt.state], ['accepted', null, retro_id, 'investigating']);
    await w.poll();
    const done = await w.settled(retro_id, 'completed');
    assert.deepEqual(await attemptsOf(w, retro_id), [
      [code, 'exempt'],
      ['RETRO_RESULT_RECORDED', 'charged'],
    ]);
    assert.deepEqual(
      [done.retro_id, done.block ?? null, done.works.map(work => work.work_id)],
      [retro_id, null, worksBefore],
      'the same Retro and its selection',
    );
    assert.equal(w.bodies.length, 2);
    assert.equal((await w.retros()).length, 1, 'no other Retro was registered');
  });

test('a new refusal after the resume blocks the Retro again with no repetition', async t => {
  const { w, retro_id } = await blockedWorld(t, refused, [1, 2]);
  assert.equal((await resume(w, retro_id)).outcome, 'accepted');
  await w.poll();
  const again = await waitBlocked(w, retro_id, 2);
  assert.equal(again.block?.attempt, (await w.retroDocument(retro_id))!.attempts![1]!.attempt);
  w.time.advance(hours(3));
  await w.poll();
  await w.poll();
  assert.equal(w.bodies.length, 2, 'blocked again, not repeated');
  assert.deepEqual((await rows(w))[0]!.attempts, { made: 2, charged: 0, left: 2 });
  assert.equal((await resume(w, retro_id)).outcome, 'accepted');
  await w.poll();
  await w.settled(retro_id, 'completed');
  assert.equal((await w.retroDocument(retro_id))!.attempts!.length, 3);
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

test('a Retro the definition turns off during the block is cancelled at the application as a waiting one is, and the command is refused for it', async t => {
  let definitions!: ReturnType<typeof definitionOf>;
  const { w, retro_id } = await blockedWorld(t, refused, [1], { definition: context => (definitions = definitionOf(context)).port });
  definitions.apply({ settings: { ...retroSettings, repository: false, factory: false }, repositories: ['acme/project'], repositoryOutputs: [] });
  const cancelled = await w.settled(retro_id, 'failed');
  assert.deepEqual([cancelled.code, cancelled.candidates, cancelled.works.map(work => work.state)], ['RETRO_DISABLED_BY_DEFINITION', [], [null]]);
  definitions.apply({ settings: retroSettings, repositories: ['acme/project'], repositoryOutputs: outputs });
  await w.poll();
  const receipt = await resume(w, retro_id);
  assert.deepEqual([receipt.outcome, receipt.reason, receipt.state], ['not-applied', 'RETRO_ALREADY_ENDED', 'failed']);
  w.time.advance(hours(2));
  await w.poll();
  assert.deepEqual([(await w.retro(retro_id))?.code, w.bodies.length], ['RETRO_DISABLED_BY_DEFINITION', 1], 'turning it on again reactivates nothing');
});

test('the command itself checks that the definition in force still asks for the Retro: turned off or removed, it cancels the Retro and is refused with that reason', async t => {
  const { w, retro_id } = await blockedWorld(t, unknownModel, [1]);
  await w.stop();
  const store = await openStore(w.storagePath);
  try {
    const at = () => '2026-01-02T00:00:00.000Z';
    const input = (id: string) => ({ request_id: id, operation: 'retro-resume' as const, retro_id, origin: 'local-cli' as const });
    const removed = (await acceptRetroResume(store.session, input('r-1'), {
      now: at,
      options: { settings: retroSettings, repositories: ['acme/other'], repositoryOutputs: [] },
    })) as RetroResumeReceipt;
    assert.deepEqual(
      [removed.outcome, removed.reason, removed.state, removed.code],
      ['not-applied', 'RETRO_REPOSITORY_REMOVED_BY_DEFINITION', 'failed', 'RETRO_REPOSITORY_REMOVED_BY_DEFINITION'],
    );
    assert.match(removed.nextStep, /no longer asks for this Retro/);
    const document = (await store.session.snapshot(retros, retro_id, BACKGROUND_CONTEXT))!;
    assert.deepEqual([document.retro!.state, document.retro!.endedAt, document.retro!.candidates], ['failed', at(), []]);
    const again = (await acceptRetroResume(store.session, input('r-2'), { now: at, options: undefined })) as RetroResumeReceipt;
    assert.deepEqual([again.outcome, again.reason], ['not-applied', 'RETRO_ALREADY_ENDED']);
    const disabled = await freshBlocked(store.session, retro_id);
    const off = (await acceptRetroResume(store.session, input('r-3'), {
      now: at,
      options: { settings: { ...retroSettings, repository: false, factory: false }, repositories: ['acme/project'] },
    })) as RetroResumeReceipt;
    assert.deepEqual([disabled, off.outcome, off.reason], [true, 'not-applied', 'RETRO_DISABLED_BY_DEFINITION']);
  } finally {
    await store.close();
  }
});
/** Puts the Retro back as blocked in the storage of a stopped Control (a Retro cancelled by the definition meanwhile). */
async function freshBlocked(session: Awaited<ReturnType<typeof openStore>>['session'], retro_id: string) {
  await session.commit(async tx => {
    const retro = (await tx.doc(retros, retro_id, null)).retro!;
    retro.state = 'investigating';
    retro.code = null;
    retro.endedAt = null;
    retro.block = { code: 'WORKER_MODEL_NOT_FOUND', since: '2026-01-01T00:00:00.000Z', attempt: 'r1-1-aaaaaaaa', credential: null };
  }, BACKGROUND_CONTEXT);
  return true;
}

test('a restart before the command keeps the block and the balance; cancelling the blocked Retro ends it and the command is refused', async t => {
  const { w, blocked, retro_id } = await blockedWorld(t, refused, [1]);
  const spent = (await rows(w))[0]!.time.spentMs;
  await w.restart();
  await w.poll();
  const kept = await w.retro(retro_id);
  assert.deepEqual([kept?.state, kept?.block?.code, kept?.block?.since, w.bodies.length], ['investigating', refused, blocked.block!.since, 1]);
  assert.equal((await rows(w))[0]!.time.spentMs, spent, 'the real balance of time is kept');
  const cancelled = (await w.cancelRetro(retro_id)) as RetroCancelReceipt;
  assert.equal(cancelled.outcome, 'accepted');
  const receipt = await resume(w, retro_id);
  assert.deepEqual([receipt.outcome, receipt.reason, receipt.state, receipt.code], ['not-applied', 'RETRO_ALREADY_ENDED', 'failed', 'CANCELLED_BY_OPERATOR']);
  w.time.advance(hours(2));
  await w.poll();
  assert.equal(w.bodies.length, 1);
  assert.deepEqual(await rows(w), []);
});

test('the command refuses an unknown Retro and one that is not blocked, with no effect; a duplicated or concurrent command starts one attempt only', async t => {
  const { w, retro_id } = await blockedWorld(t, refused, [1]);
  const before = JSON.stringify(await w.retroDocument(retro_id));
  const unknown = await resume(w, '00000000-0000-4000-8000-000000000000');
  assert.deepEqual([unknown.outcome, unknown.reason, unknown.state], ['not-applied', 'RETRO_NOT_FOUND', null]);
  const [first, second] = await Promise.all([resume(w, retro_id, 'resume-a'), resume(w, retro_id, 'resume-b')]);
  assert.deepEqual([first, second].map(receipt => [receipt.outcome, receipt.reason]).sort(), [
    ['accepted', null],
    ['not-applied', 'RETRO_NOT_BLOCKED'],
  ]);
  const repeated = await resume(w, retro_id, 'resume-a');
  assert.deepEqual([repeated.request_id, repeated.outcome], ['resume-a', first.outcome], 'the same identity answers with its recorded receipt');
  assert.notEqual(JSON.stringify(await w.retroDocument(retro_id)), before);
  await w.poll();
  await w.settled(retro_id, 'completed');
  assert.equal(w.bodies.length, 2, 'one attempt after the block, never two');
  const ended = await resume(w, retro_id);
  assert.deepEqual([ended.outcome, ended.reason], ['not-applied', 'RETRO_ALREADY_ENDED']);
});

test('a Retro that waits for its credential is not blocked: the command changes nothing', async t => {
  const w = await retroWorld(t, {
    works: [difficult],
    script: [() => unavailable],
    ports: { credential },
    completion: refusing('WORKER_HARNESS_QUOTA_LIMIT', 1),
  });
  const registered = await w.firstRetro();
  await w.waitFor('the attempt to end', async () => ((await attemptsOf(w, registered.retro_id))[0]?.[0] ? true : undefined));
  const before = JSON.stringify(await w.retroDocument(registered.retro_id));
  const receipt = await resume(w, registered.retro_id);
  assert.deepEqual([receipt.outcome, receipt.reason], ['not-applied', 'RETRO_NOT_BLOCKED']);
  assert.match(receipt.nextStep, /Only a Retro blocked by a refused credential or an unknown model resumes/);
  assert.equal(JSON.stringify(await w.retroDocument(registered.retro_id)), before);
});

test('a Control killed between the diagnosis and the confirmation of the stop keeps the cause and charges nothing; the resumed Retro waits for the confirmation', async t => {
  const { w, retro_id } = await blockedWorld(t, refused, [1]);
  await w.stop();
  await asKilledAfterDiagnosis(w, retro_id);
  w.environment.controls.withholdStopConfirmation();
  await w.start();
  const interrupted = await waitBlocked(w, retro_id);
  assert.deepEqual(await attemptsOf(w, retro_id), [[refused, 'exempt']], 'the cause recorded before the stop survived');
  assert.equal(interrupted.block?.code, refused);
  assert.equal((await rows(w))[0]!.attempts.charged, 0);
  assert.equal((await resume(w, retro_id)).outcome, 'accepted');
  await w.poll();
  await w.poll();
  assert.equal(w.bodies.length, 1, 'nothing starts before the stop is confirmed');
  w.environment.controls.releaseStopConfirmation();
  await w.poll();
  await w.settled(retro_id, 'completed');
  assert.deepEqual(await attemptsOf(w, retro_id), [
    [refused, 'exempt'],
    ['RETRO_RESULT_RECORDED', 'charged'],
  ]);
});

test('a blocked Retro holds neither capacity nor the turn of the queue: the next Retro starts, and the resumed one runs although the other stays blocked', async t => {
  const { w, retro_id } = await blockedWorld(t, refused, [1, 2]);
  const second = await w.runRetro();
  await w.poll();
  await waitBlocked(w, second.retro_id);
  assert.equal(w.bodies.length, 2, 'the next Retro started a session of its own while the first stayed blocked');
  assert.equal((await w.retro(retro_id))?.block?.code, refused, 'the first one was not touched');
  assert.equal((await resume(w, retro_id)).outcome, 'accepted');
  await w.poll();
  await w.waitFor('the resumed Retro to start its next session', () => (w.bodies.length === 3 ? true : undefined));
  assert.equal((await w.retro(second.retro_id))?.block?.code, refused, 'the other one stays blocked until its own command');
});
