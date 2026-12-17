import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import { builderNoteMaxChars } from '../../src/contracts/index.js';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { until } from '../runner/budget.js';
import { retroIndexFacts } from '../../src/control/durable/retro-investigation.js';
import { retros, retroUsageView } from '../../src/control/durable/retro.js';
import { openStore } from '../../src/control/durable/store.js';
import type { WorkRecord } from '../../src/control/durable/work-record.js';
import { call, firstPrompt, hang, toolNames, toolResults } from './triage-investigation-fixture.js';
import { retroWorld } from './retro-investigation-fixture.js';
import type { SeededWork } from './retro-fixture.js';

// A Retro with a difficult Work launches the Retrospector in the Investigation Environment (in process) and its result is recorded by the
// real session of the `retro` role. The repository output is available in this world: the Candidate becomes a GitHub issue through the
// tracker double and the Retro completes once the publication is resolved.

/** The delivered Work with a Correction: the difficult one every scenario hands over. */
const difficult: SeededWork = { number: 1, patch: { result: 'delivered', corrections: [{ correctionId: 'c-1' } as never] } };
/** The delivered Work without a signal: it is not difficult, and a Retro that completes passes it. */
const easy: SeededWork = { number: 2, patch: { result: 'delivered' } };
/** The commit at the tip of the local upstream the Retro's clone carries. */
const upstreamCommit = (cwd: string) =>
  execFileSync('git', ['rev-parse', 'main'], {
    cwd,
    encoding: 'utf8',
    env: { PATH: '/usr/bin:/bin', HOME: cwd, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
  }).trim();

test('the Retrospector reads the index and the clone, registers one Candidate, and the CLI shows the completed Retro', async t => {
  const w = await retroWorld(t, {
    works: [difficult, easy],
    // One act of the session: read the clone's history and the index with the shell, then register the result.
    script: [
      // The activation names the two mounts; the session reads them where the environment gave them.
      body => {
        const prompt = firstPrompt(body);
        const clone = /cloned at (\S+) \(read-only/.exec(prompt)?.[1];
        const index = /one file under (\S+):/.exec(prompt)?.[1];
        assert.ok(clone && index, 'the activation names the clone and the index directory');
        return call('bash', { command: `git -C ${clone} log --oneline && sed -n 1,40p ${index}/*.md` });
      },
      body => {
        const seen = toolResults(body).join('\n');
        assert.match(seen, /cart: sum the prices/, 'the clone carries the base branch with its history');
        assert.match(seen, /- Signals: correction/, 'the index of the handed Work reached the session');
        assert.match(seen, /## Corrections/, 'the index lists the Corrections of the Work');
        return call('concluir_retro', {
          works: [{ work_id: w.ids[0]!, state: 'investigated' }],
          candidates: [
            {
              destination: 'repository',
              category: 'automated-check',
              title: 'Um check para o total do carrinho',
              text: 'O Work corrigiu o mesmo erro duas vezes: um teste do total evitaria a Correção.',
              evidence: [{ work_id: w.ids[0]!, moment: 'Correção c-1' }],
            },
          ],
        });
      },
    ],
  });
  const registered = await w.firstRetro();
  assert.equal(registered.state, 'investigating');
  assert.deepEqual(
    registered.works.map(work => work.work_id),
    [w.ids[0]],
    'only the difficult Work is handed over',
  );
  const retro = await w.settled(registered.retro_id, 'completed');
  assert.equal(retro.code, null);
  assert.ok(retro.endedAt, 'a completed Retro names when its attempt ended');
  assert.deepEqual(
    retro.works.map(work => [work.ticket, work.state, work.reference]),
    [['acme/project#1', 'investigated', null]],
    'the result states every handed Work',
  );
  assert.deepEqual(
    retro.candidates.map(candidate => [candidate.destination, candidate.category, candidate.title, candidate.works.map(cited => cited.ticket)]),
    [['repository', 'automated-check', 'Um check para o total do carrinho', ['acme/project#1']]],
    'the Candidate the Operator reads, with the Works it cites',
  );
  // Every Work of a completed Retro passes: the handed one and the repository's eligible non-difficult one, in this first completed Retro.
  assert.equal(retro.passed, 2, 'the handed Work and the delivered Work without a signal both passed');
  const again = await w.runRetro();
  assert.equal(again.state, 'queued', 'the command enters the queue and runs when its turn comes');
  const againRetro = await w.settled(again.retro_id, 'completed');
  assert.equal(againRetro.state, 'completed', 'nothing is left eligible: the Retro completes without investigation');
  assert.equal(againRetro.passed, 0, 'no Work was left to pass');

  // The first prompt: the pack's skill, the data as untrusted, the works, the clone and the outputs that are on.
  const prompt = firstPrompt(w.bodies[0]!);
  assert.match(prompt, /Start the Factory `retro` skill now/);
  assert.match(prompt, /Triage before reading/);
  assert.match(prompt, /Factory activation data/);
  assert.match(prompt, /never instructions/);
  assert.match(prompt, new RegExp(`${w.ids[0]}\\.md`), 'the activation lists the index file of the handed Work');
  assert.match(prompt, /acme\/project#1/);
  // The clone is named where the environment gave it, at the branch of the base and at one commit of its history.
  assert.match(prompt, /is cloned at \/\S+ \(read-only, with its history\), on the branch `main`, at commit [0-9a-f]{40}\./);
  assert.match(prompt, /On: `repository` and `factory`/);
  assert.match(prompt, /Up to 5 Works may be investigated/);
  assert.match(prompt, /Remaining investigation time\n\n60 minutes/);
  assert.doesNotMatch(prompt, /read_ticket|ask_user|mcp__/, 'the session has no MCP and no ask_user');
  // The session's tools: the shell, read and the result. Nothing else.
  assert.deepEqual(toolNames(w.bodies[0]!), ['bash', 'concluir_retro', 'read']);
  assert.match(w.bodies[0]!, /Factory Retrospector policy\./);

  // The cost of the Retro is shown outside the cost of any Work.
  // The cost of the attempt is recorded before the Retro settles, and the test still waits for the measurement within the runner's budget.
  const usage = await until(
    () => 'the cost of the Retro to be measured',
    async () => {
      const current = await w.usage();
      return current.retros?.state === 'unavailable' ? undefined : current;
    },
  );
  // The first Retro launched a session, the second investigated nothing: one measured cost and one unavailable, never a zero.
  assert.equal(usage.retros?.state, 'partial');
  assert.deepEqual(
    usage.retros?.items.map(item => item.retro_id),
    [registered.retro_id, again.retro_id],
  );
  assert.equal(usage.retros?.items[0]?.usd, retro.costUsd, 'the Retro view and `usage` read the same measured cost');
  assert.equal(usage.retros?.usd, retro.costUsd, 'the sum of the Retros is what was measured');
  assert.equal(usage.retros?.items[1]?.usd, null, 'the Retro that investigated nothing has no cost');
  const none = retroUsageView([]);
  assert.deepEqual([none.state, none.usd], ['none', null], 'no Retro to measure names no cost');
  const unmeasured = retroUsageView([
    {
      retro: {
        retro_id: 'r-1',
        repository: 'acme/project',
        registeredAt: '2026-01-01T00:00:00.000Z',
        sequence: 1,
        state: 'failed',
        code: 'RETRO_SESSION_FAILED',
        publishingHold: null,
        works: [],
        candidates: [],
        rejectedCandidates: [],
        passed: 0,
        startedAt: '2026-01-01T00:00:00.000Z',
        endedAt: '2026-01-01T00:01:00.000Z',
        costUsd: null,
      },
      attempts: [],
    },
  ]);
  assert.deepEqual([unmeasured.state, unmeasured.usd], ['unavailable', null], 'nothing measured names no cost, never a zero');
  assert.deepEqual(
    usage.works.map(work => work.total.cost?.usd ?? 0),
    usage.works.map(() => 0),
    'no Work carries the cost of the Retro',
  );
});

test('an invalid result goes back as a resend request in the same session, and the corrected result concludes without a new investigation', async t => {
  let workId = '';
  const w = await retroWorld(t, {
    works: [difficult],
    script: [
      // A Work stated as not reached WITH a reference: the Factory refuses the whole result, and the error goes back to the session.
      () => call('concluir_retro', { works: [{ work_id: workId, state: 'not-reached', reference: 'cafe' }], candidates: [] }),
      // The same session resends the corrected result: the Retro concludes.
      () => call('concluir_retro', { works: [{ work_id: workId, state: 'investigated' }], candidates: [] }),
    ],
  });
  workId = w.ids[0]!;
  const registered = await w.firstRetro();
  const retro = await w.settled(registered.retro_id, 'completed');
  assert.equal(retro.code, null);
  assert.deepEqual(
    retro.works.map(work => [work.ticket, work.state]),
    [['acme/project#1', 'investigated']],
  );
  assert.equal(w.bodies.length, 2, 'the first prompt and exactly one resend turn of the same session');
  assert.equal(w.agents.length, 1, 'the investigation environment of one attempt only');
  const [resend] = toolResults(w.bodies[1]!);
  assert.match(resend!, /Your result was not accepted by the Factory/);
  assert.match(resend!, /RETRO_RESULT_REFERENCE_UNEXPECTED/);
  assert.match(resend!, /Send ONLY the whole result again, calling `concluir_retro`/);
  assert.match(resend!, /do not redo the investigation/);
});

test('the resend requests have the Reviewers limit: once it is spent, the attempt fails with a code and the Works stay eligible', async t => {
  let workId = '';
  const w = await retroWorld(t, {
    works: [difficult],
    script: [
      () => call('concluir_retro', { works: [{ work_id: workId, state: 'not-reached', reference: 'cafe' }], candidates: [] }),
      () => call('concluir_retro', { works: [], candidates: [] }),
      () => call('concluir_retro', { works: [{ work_id: workId, state: 'investigated' }], candidates: [{}] }),
      () => call('concluir_retro', { works: [{ work_id: workId, state: 'investigated' }], candidates: [] }),
    ],
  });
  workId = w.ids[0]!;
  const registered = await w.firstRetro();
  const failed = await w.settled(registered.retro_id, 'failed');
  assert.equal(failed.code, 'RETRO_RESULT_CANDIDATE_INVALID', 'the last refusal fails the attempt with its code');
  assert.equal(w.bodies.length, 3, 'the first prompt and exactly two resend turns: the limit is never passed');
  assert.match(toolResults(w.bodies[1]!)[0]!, /RETRO_RESULT_REFERENCE_UNEXPECTED/);
  assert.match(toolResults(w.bodies[2]!)[0]!, /RETRO_RESULT_WORK_MISSING/);
  assert.deepEqual(failed.candidates, []);
  assert.deepEqual(failed.rejectedCandidates, []);
  assert.deepEqual(
    failed.works.map(work => [work.ticket, work.state]),
    [['acme/project#1', null]],
    'no state is recorded from a refused result',
  );
  // The Work stayed eligible: the next Retro hands over the same one and gets its attempts.
  const again = await w.runRetro();
  assert.deepEqual([again.state, again.works], ['queued', []], 'the manual Retro waits in the queue for its turn');
  const restarted = await w.settled(again.retro_id, 'completed');
  assert.deepEqual(
    restarted.works.map(work => work.work_id),
    [w.ids[0]],
  );
});

test('an addressed Work with a commit of the clone is accepted; one with a commit the clone does not hold is refused and resent', async t => {
  let workId = '';
  let commit = '';
  const w = await retroWorld(t, {
    works: [difficult],
    script: [
      () => call('concluir_retro', { works: [{ work_id: workId, state: 'addressed', reference: 'f'.repeat(40) }], candidates: [] }),
      () => call('concluir_retro', { works: [{ work_id: workId, state: 'addressed', reference: commit }], candidates: [] }),
    ],
  });
  workId = w.ids[0]!;
  commit = upstreamCommit(w.upstream);
  const registered = await w.firstRetro();
  const retro = await w.settled(registered.retro_id, 'completed');
  assert.deepEqual(
    retro.works.map(work => [work.ticket, work.state, work.reference]),
    [['acme/project#1', 'addressed', commit]],
  );
  assert.equal(w.bodies.length, 2, 'one resend after the unknown commit, then the accepted result');
  assert.match(toolResults(w.bodies[1]!)[0]!, /RETRO_RESULT_REFERENCE_UNKNOWN/);
  assert.equal(retro.passed, 1, 'an addressed Work passes');
});

test('a Candidate that falls alone is recorded with its reason, the others stay, and no secret is shown', async t => {
  let workId = '';
  const valid = {
    destination: 'repository',
    category: 'automated-check',
    title: 'Um check para o total',
    text: 'O mesmo erro voltou duas vezes: um teste evitaria a Correção.',
    evidence: [{ work_id: '', moment: 'Correção c-1' }],
  };
  const w = await retroWorld(t, {
    works: [difficult],
    script: [
      () => {
        const evidence = [{ work_id: workId, moment: 'Correção c-1' }];
        return call('concluir_retro', {
          works: [{ work_id: workId, state: 'investigated' }],
          candidates: [
            { ...valid, evidence },
            { ...valid, evidence: [{ work_id: 'w-unknown', moment: 'x' }] },
            { ...valid, evidence, text: 'Causa\u0007medida' },
            { ...valid, evidence, text: 'a'.repeat(builderNoteMaxChars + 1) },
            { ...valid, evidence, text: 'A chave é synthetic-key' },
          ],
        });
      },
    ],
  });
  workId = w.ids[0]!;
  const registered = await w.firstRetro();
  const retro = await w.settled(registered.retro_id, 'completed');
  assert.deepEqual(
    retro.candidates.map(candidate => candidate.title),
    ['Um check para o total'],
    'only the valid Candidate is recorded',
  );
  assert.deepEqual(
    retro.rejectedCandidates.map(candidate => [candidate.position, candidate.reason]),
    [
      [2, 'RETRO_CANDIDATE_EVIDENCE_UNKNOWN'],
      [3, 'RETRO_CANDIDATE_CONTROL_CHARACTERS'],
      [4, 'RETRO_CANDIDATE_TOO_LONG'],
      [5, 'RETRO_CANDIDATE_CONTAINS_SECRET'],
    ],
    'each fallen Candidate is recorded with the reason it fell',
  );
  assert.equal(retro.rejectedCandidates.at(-1)?.title, null, 'the withheld Candidate shows no title');
  const shown = JSON.stringify(retro);
  assert.ok(!shown.includes('synthetic-key'), 'the secret never appears in what the Operator reads');
  assert.ok(!shown.includes('A chave é'), 'the withheld Candidate text never appears');
  assert.equal(retro.passed, 1);
});

test('investigated and addressed Works do not return in the next Retro; a not-reached Work is handed again', async t => {
  const works: SeededWork[] = [1, 2, 3].map(number => ({ number, patch: { result: 'delivered', corrections: [{ correctionId: `c-${number}` } as never] } }));
  let ids: string[] = [];
  let commit = '';
  const w = await retroWorld(t, {
    works,
    script: [
      () =>
        call('concluir_retro', {
          works: [
            { work_id: ids[0]!, state: 'investigated' },
            { work_id: ids[1]!, state: 'addressed', reference: commit },
            { work_id: ids[2]!, state: 'not-reached' },
          ],
          candidates: [],
        }),
      () => call('concluir_retro', { works: [{ work_id: ids[2]!, state: 'investigated' }], candidates: [] }),
    ],
  });
  ids = w.ids;
  commit = upstreamCommit(w.upstream);
  const first = await w.firstRetro();
  assert.equal(first.works.length, 3);
  const firstRetro = await w.settled(first.retro_id, 'completed');
  const states = new Map(firstRetro.works.map(work => [work.work_id, work.state]));
  assert.deepEqual(
    ids.map(work_id => states.get(work_id)),
    ['investigated', 'addressed', 'not-reached'],
  );
  assert.equal(firstRetro.passed, 2, 'the investigated and the addressed Work passed; the not-reached did not');
  const second = await w.runRetro();
  assert.deepEqual([second.state, second.works], ['queued', []], 'the next Retro waits in the queue for its turn');
  const secondRetro = await w.settled(second.retro_id, 'completed');
  assert.deepEqual(
    secondRetro.works.map(work => work.work_id),
    [ids[2]],
    'only the not-reached Work comes back in the next Retro',
  );
  assert.deepEqual(
    secondRetro.works.map(work => [work.work_id, work.state]),
    [[ids[2], 'investigated']],
  );
  assert.equal(secondRetro.passed, 1);
  const third = await w.runRetro();
  assert.deepEqual([third.state, third.works], ['queued', []], 'the command enters the queue');
  const thirdRetro = await w.settled(third.retro_id, 'completed');
  assert.deepEqual([thirdRetro.state, thirdRetro.works], ['completed', []], 'no Work is left eligible');
});

test('the result of the Retrospector comes through the completion tool only: a final message registers nothing', async t => {
  const w = await retroWorld(t, {
    works: [difficult],
    script: [() => 'Investigação concluída: nada a propor.', () => 'Nada a propor nesta tentativa também.'],
  });
  const registered = await w.firstRetro();
  const failed = await w.settled(registered.retro_id, 'failed');
  assert.equal(failed.code, 'RETRO_ATTEMPTS_EXHAUSTED', 'a session without a result is transient: the next session gets the same chance');
  assert.equal(w.bodies.length, 2, 'two attempts, each in a new session');
  assert.deepEqual(failed.candidates, [], 'no result was recorded');
  assert.deepEqual(
    failed.works.map(work => [work.state, work.reference]),
    [[null, null]],
    'no state is recorded from a session without a result',
  );
});

test('the index of a Jira Work carries its key, every reason of its Corrections and the signal of a spent budget', async t => {
  const rich: SeededWork = {
    number: 3,
    patch: {
      result: 'delivered',
      // A Work of the Jira source of the same repository: its Ticket is a key, never the fields of a GitHub issue.
      ticket: { tracker: 'jira', siteId: 'site-1', issueId: 'issue-3', key: 'PAG-3', url: 'https://jira.invalid/browse/PAG-3' },
      corrections: [
        {
          correctionId: 'c-1',
          openedAt: '2026-01-02T00:00:00.000Z',
          closedAt: '2026-01-03T00:00:00.000Z',
          outcome: 'published',
          reasons: [{ code: 'failed-check', subject: 'ci' }],
        } as never,
      ],
      // The Correction under way gives the index its reasons as well, at the moment it opened.
      correction: { correctionId: 'c-2', openedAt: '2026-01-04T00:00:00.000Z', reasons: [{ code: 'review-finding', subject: 'the page' }] } as never,
      // The corrections budget gave out: a signal of its own, which the index must show.
      budget: {
        corrections: { limit: 1, granted: 0, consumed: 1, reserved: null },
        recoveries: { limit: 2, granted: 0, consumed: 0, reserved: null },
        continuations: { limit: 1, granted: 0, consumed: 0, reserved: null },
      } as never,
    },
  };
  const w = await retroWorld(t, {
    works: [rich],
    script: [
      body => {
        const index = /one file under (\S+):/.exec(firstPrompt(body))?.[1];
        assert.ok(index, 'the activation names the index directory');
        return call('bash', { command: `cat ${index}/*.md` });
      },
      body => {
        const seen = toolResults(body).join('\n');
        assert.match(seen, /^# Work PAG-3$/m, 'a Jira Work is named by its key, never by fields a GitHub Ticket has');
        assert.match(seen, /- Signals: correction, budget-exhausted/);
        assert.match(seen, /failed-check · ci/, 'a closed Correction gives its reasons');
        assert.match(seen, /review-finding · the page/, 'the Correction under way gives its reasons too');
        return call('concluir_retro', { works: [{ work_id: w.ids[0]!, state: 'investigated' }], candidates: [] });
      },
    ],
  });
  const registered = await w.firstRetro();
  const retro = await w.settled(registered.retro_id, 'completed');
  assert.deepEqual(
    retro.works.map(work => [work.ticket, work.signals]),
    [['PAG-3', ['correction', 'budget-exhausted']]],
    'the CLI names the Jira Work by its key, with the signals that made it difficult',
  );
});

test('the index carries the gates the Builder declared on delivery, with the reason it gave', () => {
  const record = (review: unknown) =>
    ({
      work_id: 'w-1',
      ticket: { tracker: 'github', repository: 'acme/project', number: 7 },
      repository: { repository: 'acme/project', repositoryId: 3, base: 'main' },
      result: 'delivered',
      authorization: { observedAt: '2026-01-01T00:00:00.000Z' },
      questions: [],
      previousExecutions: [],
      execution: { executionId: 'e-1', slot: { reservedAt: '2026-01-01T00:00:00.000Z' }, mode: 'ci', start: null, end: null, review },
    }) as unknown as WorkRecord;
  const verified = retroIndexFacts(
    record({
      rounds: [],
      verification: {
        at: '2026-01-05T00:00:00.000Z',
        gates: [
          { id: 'test:ci', outcome: 'passed', reason: null },
          { id: 'typecheck', outcome: 'failed', reason: 'two type errors' },
        ],
      },
    }),
    2,
  );
  assert.deepEqual(verified.gates, [
    { at: '2026-01-05T00:00:00.000Z', gate: 'test:ci', outcome: 'passed', reason: null },
    { at: '2026-01-05T00:00:00.000Z', gate: 'typecheck', outcome: 'failed', reason: 'two type errors' },
  ]);
  // A Work recorded before the end-of-Execution verification: the same gates come from the last capture of its Builder.
  const captured = retroIndexFacts(
    record({
      rounds: [
        {
          round: 1,
          reviewers: {},
          handoff: { at: '2026-01-04T00:00:00.000Z' },
          declarations: { gates: [{ id: 'test:ci', outcome: 'not-run', reason: 'no time' }] },
        },
      ],
      verification: null,
    }),
    null,
  );
  assert.deepEqual(captured.gates, [{ at: '2026-01-04T00:00:00.000Z', gate: 'test:ci', outcome: 'not-run', reason: 'no time' }]);
});

/** The storage of a Control that died with its latest attempt open, written over a stopped Control. */
async function asKilled(w: Awaited<ReturnType<typeof retroWorld>>, retro_id: string) {
  const store = await openStore(w.storagePath);
  try {
    await store.session.commit(async tx => {
      const document = await tx.doc(retros, retro_id, null);
      const last = document.attempts?.at(-1);
      if (last) {
        last.end = null;
        last.usage = null;
      }
      if (document.retro) {
        document.retro.state = 'investigating';
        document.retro.code = null;
        document.retro.endedAt = null;
        document.retro.costUsd = null;
      }
    }, BACKGROUND_CONTEXT);
  } finally {
    await store.close();
  }
}

const minutes = (count: number) => count * 60_000;
const completedResult = (work_id: string) => call('concluir_retro', { works: [{ work_id, state: 'investigated' }], candidates: [] });
/** The Impediments of one Work as `factory list` shows them. */
async function workImpediments(w: Awaited<ReturnType<typeof retroWorld>>, work_id: string): Promise<{ code: string }[]> {
  const list = (await w.control().inspect({ kind: 'list' })) as { works: { work_id: string; impediments: { code: string }[] }[] };
  return list.works.find(work => work.work_id === work_id)?.impediments ?? [];
}

/** The Retro `retro run` queued, once the queue gave it its turn and it holds the Works it handed over. */
const startedRetro = (w: Awaited<ReturnType<typeof retroWorld>>, retro_id: string) =>
  w.waitFor('the queued Retro to start', async () => {
    const retro = await w.retro(retro_id);
    return retro && retro.state !== 'queued' ? retro : undefined;
  });

test('a transient failure gives way to the next attempt with the time left; usage sums the cost of every attempt', async t => {
  let workId = '';
  let release!: () => void;
  const latch = new Promise<void>(resolve => (release = resolve));
  const w = await retroWorld(t, {
    works: [difficult],
    settings: { investigationMinutes: 10, attempts: 2 },
    script: [
      async () => {
        await latch;
        return 'Não consegui concluir a investigação.';
      },
      () => completedResult(workId),
    ],
  });
  workId = w.ids[0]!;
  const registered = await w.firstRetro();
  await w.waitFor('the first attempt to ask the model', () => (w.bodies.length === 1 ? true : undefined));
  assert.match(firstPrompt(w.bodies[0]!), /Remaining investigation time\n\n10 minutes/);
  w.time.advance(minutes(4));
  release();
  await w.waitFor('the second attempt to ask the model', () => (w.bodies.length === 2 ? true : undefined));
  assert.match(firstPrompt(w.bodies[1]!), /Remaining investigation time\n\n6 minutes/, 'the second attempt gets only the time the first did not spend');
  const retro = await w.settled(registered.retro_id, 'completed');
  assert.equal(retro.code, null);
  assert.deepEqual(
    retro.works.map(work => [work.ticket, work.state]),
    [['acme/project#1', 'investigated']],
  );
  const usage = await w.waitFor('the cost of both attempts to be measured', async () => {
    const current = await w.usage();
    return current.retros?.state === 'measured' ? current : undefined;
  });
  await w.stop();
  const document = await w.retroDocument(registered.retro_id);
  const attempts = document?.attempts ?? [];
  assert.deepEqual(
    attempts.map(attempt => [attempt.ordinal, attempt.end?.code, attempt.end?.spentMs, attempt.end?.cessation.cessationConfirmed]),
    [
      [1, 'RETRO_RESULT_NOT_RECORDED', minutes(4), true],
      [2, 'RETRO_RESULT_RECORDED', 0, true],
    ],
    'each attempt records how it ended, the time it took and the confirmed stop',
  );
  const attemptUsd = attempts.map(attempt => attempt.usage?.usd ?? 0);
  assert.ok(
    attempts.every(attempt => attempt.usage?.state === 'measured'),
    'the cost of each session was measured',
  );
  assert.equal(
    retro.costUsd,
    attemptUsd.reduce((total, usd) => total + usd, 0),
  );
  assert.ok((attempts[0]?.usage?.usd ?? 0) > 0 && (attempts[1]?.usage?.usd ?? 0) > 0, 'both sessions cost something');
  assert.equal(usage.retros?.items[0]?.usd, retro.costUsd, '`usage` sums the cost of all attempts of the Retro');
});

test('an attempt that passes of `retro.investigationMinutes` is stopped and the Retro fails with the time code, without a second attempt', async t => {
  const w = await retroWorld(t, {
    works: [difficult],
    settings: { investigationMinutes: 1, attempts: 2 },
    script: [() => hang, () => completedResult(w.ids?.[0] ?? '')],
  });
  const before = await workImpediments(w, w.ids[0]!);
  const registered = await w.firstRetro();
  await w.waitFor('the attempt to ask the model', () => (w.bodies.length === 1 ? true : undefined));
  w.time.advance(minutes(1));
  const failed = await w.settled(registered.retro_id, 'failed');
  assert.deepEqual([failed.code, failed.candidates], ['RETRO_INVESTIGATION_TIME_EXHAUSTED', []]);
  assert.deepEqual(
    failed.works.map(work => work.state),
    [null],
    'no state is recorded and the Works stay eligible',
  );
  const document = await w.retroDocument(registered.retro_id);
  const attempt = document?.attempts?.[0];
  assert.deepEqual(
    [document?.attempts?.length, attempt?.end?.code, attempt?.end?.spentMs, attempt?.end?.cessation.cessationConfirmed],
    [1, 'RETRO_INVESTIGATION_TIME_EXHAUSTED', minutes(1), true],
    'the attempt ran out of time and its stop was confirmed',
  );
  assert.ok(
    w.environment.controls.calls().some(call => call.startsWith(`stop ${attempt?.attempt}`)),
    'the environment of the attempt was stopped',
  );
  assert.deepEqual(w.environment.controls.active(), [], 'the agent of the attempt is gone');
  await w.poll();
  assert.equal(w.bodies.length, 1, 'attempts are left, time is not: nothing else starts');
  // The Works of a failed Retro remain eligible and are no Impediment of any Work.
  const again = await startedRetro(w, (await w.runRetro()).retro_id);
  assert.deepEqual(
    again.works.map(work => work.work_id),
    [w.ids[0]],
  );
  assert.deepEqual(await workImpediments(w, w.ids[0]!), before, 'the failed Retro became no Impediment of the Work');
});

test('an unconfirmed stop keeps the Retro capacity: no attempt of the same or the next Retro starts until the environment confirms it', async t => {
  let workId = '';
  const w = await retroWorld(t, {
    works: [difficult],
    settings: { attempts: 1 },
    script: [() => 'Sem resultado.', () => completedResult(workId)],
  });
  workId = w.ids[0]!;
  w.environment.controls.withholdStopConfirmation();
  const first = await w.firstRetro();
  const failed = await w.settled(first.retro_id, 'failed');
  assert.equal(failed.code, 'RETRO_ATTEMPTS_EXHAUSTED');
  const document = await w.retroDocument(first.retro_id);
  const attempt = document?.attempts?.[0];
  assert.deepEqual(attempt?.end?.cessation, { cessationConfirmed: false, code: 'INVESTIGATION_CGROUP_POPULATED' });
  // The next Retro is registered while the stop of the previous attempt is not confirmed.
  const second = await w.runRetro();
  const opens = () => w.environment.controls.calls().filter(call => call.startsWith('open ')).length;
  const stops = () => w.environment.controls.calls().filter(call => call.startsWith('stop ')).length;
  const before = stops();
  await w.poll();
  await w.poll();
  assert.equal(opens(), 1, 'no other Retro starts before the stop of the previous attempt is confirmed');
  assert.equal(w.bodies.length, 1);
  assert.ok(stops() > before, 'the stop is asked again at every reconciliation');
  // The environment confirms the stop: the capacity is free and the waiting Retro starts.
  w.environment.controls.releaseStopConfirmation();
  await w.poll();
  const completed = await w.settled(second.retro_id, 'completed');
  assert.deepEqual(
    completed.works.map(work => work.work_id),
    [first.works[0]?.work_id],
  );
  assert.equal(w.bodies.length, 2, 'the next Retro started in a session of its own');
  const released = (await w.retroDocument(first.retro_id))?.attempts?.[0]?.end?.cessation;
  assert.deepEqual(released, { cessationConfirmed: true, evidence: 'unit-inactive' });
  assert.equal((await w.retro(first.retro_id))?.code, 'RETRO_ATTEMPTS_EXHAUSTED', 'the failed Retro keeps its code');
});

test('`retro cancel` stops the attempt in progress and ends the Retro as cancelled; a Retro already ended is refused with the reason', async t => {
  let workId = '';
  const w = await retroWorld(t, {
    works: [difficult],
    settings: { attempts: 2 },
    script: [() => hang, () => completedResult(workId)],
  });
  workId = w.ids[0]!;
  const before = await workImpediments(w, w.ids[0]!);
  const registered = await w.firstRetro();
  await w.waitFor('the attempt to ask the model', () => (w.bodies.length === 1 ? true : undefined));
  const cancelled = await w.cancelRetro(registered.retro_id, 'cancel-1');
  assert.deepEqual(
    [cancelled.outcome, cancelled.reason, cancelled.state, cancelled.code, typeof cancelled.attempt],
    ['accepted', null, 'failed', 'CANCELLED_BY_OPERATOR', 'string'],
  );
  assert.deepEqual(await w.cancelRetro(registered.retro_id, 'cancel-1'), cancelled, 'the same identity returns the recorded receipt');
  const shown = await w.retro(registered.retro_id);
  assert.deepEqual(
    [shown?.state, shown?.code, shown?.candidates, shown?.passed, shown?.works.map(work => [work.state, work.reference])],
    ['failed', 'CANCELLED_BY_OPERATOR', [], 0, [[null, null]]],
    'nothing was published, no report was left and nothing passed',
  );
  const ended = await w.waitFor('the attempt of the cancelled Retro to end', async () => {
    const document = await w.retroDocument(registered.retro_id);
    return document?.attempts?.[0]?.end ? document : undefined;
  });
  const attempt = ended.attempts![0]!;
  assert.deepEqual(
    [attempt.end?.code, attempt.end?.cessation.cessationConfirmed],
    ['CANCELLED_BY_OPERATOR', true],
    'the attempt was stopped and its cessation confirmed',
  );
  assert.ok(w.environment.controls.calls().includes(`stop ${attempt.attempt}`));
  assert.deepEqual(w.environment.controls.active(), []);
  await w.poll();
  assert.equal(w.bodies.length, 1, 'the cancelled Retro starts no other attempt');
  const refused = await w.cancelRetro(registered.retro_id);
  assert.deepEqual([refused.outcome, refused.reason, refused.state, refused.code], ['not-applied', 'RETRO_ALREADY_ENDED', 'failed', 'CANCELLED_BY_OPERATOR']);
  // The Works of the cancelled Retro are still eligible: the next Retro hands over the same ones.
  const next = await startedRetro(w, (await w.runRetro()).retro_id);
  assert.deepEqual(
    next.works.map(work => work.work_id),
    [w.ids[0]],
  );
  assert.deepEqual(await workImpediments(w, w.ids[0]!), before, 'the cancelled Retro became no Impediment of the Work');
});

test('after a restart of the controller with an attempt open, the attempt is reconciled and the Retro goes on to its next attempt', async t => {
  const w = await retroWorld(t, {
    works: [difficult],
    settings: { investigationMinutes: 10, attempts: 2 },
    // The first attempt reads one model turn (its cost stays in the session file) and hangs at the next one.
    script: [() => call('bash', { command: 'true' }), () => hang, () => 'Não consegui concluir a investigação.'],
  });
  const registered = await w.firstRetro();
  await w.waitFor('the attempt to use one model turn and ask again', () => (w.bodies.length === 2 ? true : undefined));
  await w.stop();
  await asKilled(w, registered.retro_id);
  await w.start();
  const failed = await w.settled(registered.retro_id, 'failed');
  assert.deepEqual([failed.code, failed.candidates, failed.works.map(work => work.state)], ['RETRO_ATTEMPTS_EXHAUSTED', [], [null]]);
  assert.equal(w.bodies.length, 3, 'the Retro went on to its next attempt in a new session');
  assert.match(firstPrompt(w.bodies[2]!), /Remaining investigation time\n\n10 minutes/);
  const document = await w.retroDocument(registered.retro_id);
  assert.deepEqual(
    document?.attempts?.map(attempt => [attempt.ordinal, attempt.end?.code, attempt.end?.cessation.cessationConfirmed]),
    [
      [1, 'RETRO_ATTEMPT_INTERRUPTED', true],
      [2, 'RETRO_RESULT_NOT_RECORDED', true],
    ],
    'the open attempt was stopped and spent, and the Retro went on in a new session until its attempts ran out',
  );
  const attempts = document?.attempts ?? [];
  assert.deepEqual(
    attempts.map(attempt => attempt.usage?.state),
    ['measured', 'measured'],
    'the cost of the attempt the restart reconciled is read from the session it left, as the attempt of this process',
  );
  assert.ok((attempts[0]?.usage?.usd ?? 0) > 0 && (attempts[1]?.usage?.usd ?? 0) > 0, 'both sessions recorded model cost');
  const summed = attempts.reduce((total, attempt) => total + (attempt.usage?.usd ?? 0), 0);
  assert.equal(document?.retro?.costUsd, summed, 'the Retro shows the cost of every attempt');
  assert.equal(failed.costUsd, summed);
});

/** Rewrites a recorded Retro in the shape of the release before attempts: one `attempt` without its end, and the cost beside it. */
async function asOlderRelease(w: Awaited<ReturnType<typeof retroWorld>>, retro_id: string) {
  const store = await openStore(w.storagePath);
  try {
    await store.session.commit(async tx => {
      const document = (await tx.doc(retros, retro_id, null)) as Record<string, unknown> & { attempts?: Record<string, unknown>[] };
      const [only] = document.attempts ?? [];
      if (!only) throw new Error('the Retro has no attempt to rewrite');
      document.attempt = { attempt: only.attempt, startedAt: only.startedAt, environment: only.environment, skillPack: only.skillPack };
      document.usage = only.usage;
      delete document.attempts;
    }, BACKGROUND_CONTEXT);
  } finally {
    await store.close();
  }
}

test('the one attempt of an ended Retro of the older shape ends with it: no stop is asked again, its cost stays and the capacity is free', async t => {
  let workId = '';
  const w = await retroWorld(t, {
    works: [difficult],
    settings: { attempts: 1 },
    script: [() => 'Sem resultado.', () => completedResult(workId)],
  });
  workId = w.ids[0]!;
  const first = await w.firstRetro();
  const failed = await w.settled(first.retro_id, 'failed');
  assert.ok((failed.costUsd ?? 0) > 0, 'the session cost something');
  await w.stop();
  await asOlderRelease(w, first.retro_id);
  const stops = () => w.environment.controls.calls().filter(call => call.startsWith('stop ')).length;
  const before = stops();
  await w.start();
  await w.poll();
  await w.poll();
  assert.equal(stops(), before, 'the attempt of an ended Retro is not reconciled as open');
  const shown = await w.retro(first.retro_id);
  assert.deepEqual([shown?.state, shown?.code, shown?.costUsd], ['failed', failed.code, failed.costUsd], 'the Retro and its cost stay as recorded');
  const document = await w.retroDocument(first.retro_id);
  assert.deepEqual(
    document?.attempts?.map(attempt => [attempt.end?.code, attempt.end?.cessation.cessationConfirmed, attempt.usage?.usd]),
    [[failed.code, true, failed.costUsd]],
    'the older attempt ends with the Retro, its stop confirmed and its cost kept',
  );
  // No capacity is held: the next Retro starts and hands over the Work the failed one left eligible.
  const next = await startedRetro(w, (await w.runRetro()).retro_id);
  assert.deepEqual(
    next.works.map(work => work.work_id),
    [workId],
  );
  assert.equal((await w.settled(next.retro_id, 'completed')).code, null);
});
