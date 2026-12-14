import assert from 'node:assert/strict';
import { test } from 'node:test';
import { until } from '../runner/budget.js';
import { retroIndexFacts } from '../../src/control/durable/retro-investigation.js';
import { retroUsageView } from '../../src/control/durable/retro.js';
import type { WorkRecord } from '../../src/control/durable/work-record.js';
import { call, firstPrompt, toolNames, toolResults } from './triage-investigation-fixture.js';
import { retroWorld } from './retro-investigation-fixture.js';
import type { SeededWork } from './retro-fixture.js';

// A Retro with a difficult Work launches the Retrospector in the Investigation Environment (in process) and its result is recorded by the
// real session of the `retro` role. Nothing is published: the result is recorded and the Retro completes.

/** The delivered Work with a Correction: the difficult one every scenario hands over. */
const difficult: SeededWork = { number: 1, patch: { result: 'delivered', corrections: [{ correctionId: 'c-1' } as never] } };
/** The delivered Work without a signal: it is not difficult, and a Retro that completes passes it. */
const easy: SeededWork = { number: 2, patch: { result: 'delivered' } };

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
  const registered = await w.runRetro();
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
  assert.equal(again.state, 'completed', 'nothing is left eligible: the Retro completes without investigation');
  assert.equal((await w.retro(again.retro_id))?.passed, 0, 'no Work was left to pass');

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
        works: [],
        candidates: [],
        passed: 0,
        endedAt: '2026-01-01T00:01:00.000Z',
        costUsd: null,
      },
      attempt: null,
      usage: null,
    },
  ]);
  assert.deepEqual([unmeasured.state, unmeasured.usd], ['unavailable', null], 'nothing measured names no cost, never a zero');
  assert.deepEqual(
    usage.works.map(work => work.total.cost?.usd ?? 0),
    usage.works.map(() => 0),
    'no Work carries the cost of the Retro',
  );
});

test('a result outside the format fails the attempt with a code, and the Works of the Retro stay eligible', async t => {
  let workId = '';
  const w = await retroWorld(t, {
    works: [difficult],
    script: [
      // A Work stated as not reached WITH a reference: the Factory refuses the whole result and nothing is recorded.
      () => call('concluir_retro', { works: [{ work_id: workId, state: 'not-reached', reference: 'cafe' }], candidates: [] }),
      // A corrected call would not be accepted: the attempt already failed and no further model request is made.
      () => call('concluir_retro', { works: [{ work_id: workId, state: 'investigated' }], candidates: [] }),
    ],
  });
  workId = w.ids[0]!;
  const registered = await w.runRetro();
  const failed = await w.settled(registered.retro_id, 'failed');
  assert.equal(failed.code, 'RETRO_RESULT_REFERENCE_UNEXPECTED', 'the invalid result fails the attempt with the validation code');
  assert.equal(w.bodies.length, 1, 'no further model request after the invalid result: one attempt only');
  assert.deepEqual(failed.candidates, []);
  assert.deepEqual(
    failed.works.map(work => [work.ticket, work.state]),
    [['acme/project#1', null]],
    'no state is recorded from a refused result',
  );
  // The Work stayed eligible: the next Retro hands over the same one.
  const again = await w.runRetro();
  assert.deepEqual(
    again.works.map(work => work.work_id),
    [w.ids[0]],
  );
});

test('the result of the Retrospector comes through the completion tool only: a final message registers nothing', async t => {
  const w = await retroWorld(t, {
    works: [difficult],
    script: [() => 'Investigação concluída: nada a propor.'],
  });
  const registered = await w.runRetro();
  const failed = await w.settled(registered.retro_id, 'failed');
  assert.equal(failed.code, 'RETRO_RESULT_NOT_RECORDED');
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
  const registered = await w.runRetro();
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
