import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { SourceTriage, TicketSource, TriageDetailView, TriageInterventionReceipt, TriageStatusView } from '../../src/control/index.js';
import type { RetroResumeReceipt, RetroSummaryView } from '../../src/control/types.js';
import { applyLabel, remoteIssue } from '../control/doubles.js';
import { retroWorld } from '../control/retro-investigation-fixture.js';
import type { SeededWork } from '../control/retro-fixture.js';
import { call, triageWorld, unavailable } from '../control/triage-investigation-fixture.js';
import { inProcessOperator } from './triage-cli-fixture.js';

// `factory triage resume <id>` and `factory retro resume <id>` through the CLI's `main` in-process over the real controller socket: the
// Operator reads why the investigation is blocked and what its balance is, resumes the SAME request or Retro, and reads the refusals. The
// durable behavior (balance, capacity, authorization, restarts) is in test/control/{triage,retro}-resume-flow.test.ts.
const triage: SourceTriage = { needsTriage: 'needs-triage', needsInfo: 'needs-info', readyForHuman: 'ready-for-human', wontfix: 'wontfix', available: true };
const source: TicketSource = { tracker: 'github', repository: 'acme/project', discover: true, triage };
const refusing = (code: string) => (completion: object, attempt: number) => (attempt === 1 ? ({ status: 'failure', code } as never) : (completion as never));
const concludeTriage = () => call('concluir_triagem', { outcome: 'needs-info', category: 'bug', text: 'Falta dizer em que versão o total ficou errado.' });

test('`triage resume` explains the block and the balance, resumes the same request by id or by Ticket reference, and refuses what it must with exit code 2', async t => {
  const issue = remoteIssue(7, { labels: [] });
  applyLabel(issue, 'needs-triage');
  const w = await triageWorld(t, {
    github: { issues: [issue], pulls: {} },
    sources: [source],
    script: [() => unavailable, concludeTriage],
    ports: { credential: 'credentials/triager.json' },
    completion: refusing('WORKER_CREDENTIAL_REFUSED'),
  });
  await w.start();
  const blocked = await w.settled(0, 'queued');
  const cli = await inProcessOperator(t, w);
  // What the Operator reads: the cause, the balance and the command.
  const detail = (await cli('triage', blocked.triage_request_id)).json as TriageDetailView;
  assert.deepEqual(
    [detail.request.blocked?.code, detail.request.attempts, detail.request.waiting],
    ['WORKER_CREDENTIAL_REFUSED', { made: 1, charged: 0, total: 2 }, null],
  );
  assert.match(
    detail.request.nextStep,
    new RegExp(`blocked.*refused the credential credentials/triager.json.*factory triage resume ${blocked.triage_request_id}.*alone does not release it`),
  );
  const status = ((await cli('status')).json as { triage: TriageStatusView }).triage;
  assert.deepEqual([status.blocked, status.investigations[0]?.blocked?.code], [1, 'WORKER_CREDENTIAL_REFUSED']);
  assert.match(status.nextStep, /1 request\(s\) blocked.*factory triage resume <id>/);
  // A request that does not exist, and the usage: refused with exit code 2 and no effect.
  const unknown = await cli('triage', 'resume', '00000000-0000-4000-8000-000000000000');
  assert.deepEqual([unknown.code, (unknown.json as TriageInterventionReceipt).reason], [2, 'TRIAGE_REQUEST_NOT_FOUND']);
  assert.equal((await cli('triage', 'resume')).code, 2);
  assert.equal((await w.requests())[0]!.block?.code, 'WORKER_CREDENTIAL_REFUSED');
  // By its Ticket reference, under an identity of its own.
  const resumed = await cli('triage', 'resume', 'acme/project#7', '--request-id', 'resume-7');
  assert.equal(resumed.code, 0, resumed.stdout + resumed.stderr);
  assert.match(resumed.stderr, /REQUEST_IDENTIFIED.*resume-7/);
  const receipt = resumed.json as TriageInterventionReceipt;
  assert.deepEqual(
    [receipt.operation, receipt.outcome, receipt.triage_request_id, receipt.state],
    ['triage-resume', 'accepted', blocked.triage_request_id, 'queued'],
  );
  assert.deepEqual((await cli('triage', 'resume', 'acme/project#7', '--request-id', 'resume-7')).json, receipt, 'the same identity: the recorded receipt');
  // Resumed once: the same request goes on, and asking again is refused.
  await w.poll();
  const done = await w.settled(0, 'publishing');
  assert.deepEqual([done.triage_request_id, done.attempts!.length, done.block ?? null], [blocked.triage_request_id, 2, null]);
  const again = await cli('triage', 'resume', blocked.triage_request_id);
  assert.deepEqual([again.code, (again.json as TriageInterventionReceipt).reason], [2, 'TRIAGE_PUBLISHING_IN_PROGRESS']);
});

test('`retro resume` explains the block and the balance, resumes the same Retro, and refuses what it must with exit code 2', async t => {
  const difficult: SeededWork = { number: 1, patch: { result: 'delivered', corrections: [{ correctionId: 'c-1' } as never] } };
  let workId = '';
  const w = await retroWorld(t, {
    works: [difficult],
    script: [() => unavailable, () => call('concluir_retro', { works: [{ work_id: workId, state: 'investigated' }], candidates: [] })],
    ports: { credential: 'credentials/retrospector.json' },
    completion: refusing('WORKER_MODEL_NOT_FOUND'),
  });
  workId = w.ids[0]!;
  const registered = await w.firstRetro();
  const blocked = await w.waitFor('the Retro to be blocked', async () => ((await w.retro(registered.retro_id))?.block ? true : undefined));
  assert.ok(blocked);
  const cli = await inProcessOperator(t, w);
  const shown = ((await cli('retro', registered.retro_id)).json as { retro: RetroSummaryView }).retro;
  assert.deepEqual(
    [shown.state, shown.block?.code, shown.investigation?.attempts, shown.investigation?.blocked?.code],
    ['investigating', 'WORKER_MODEL_NOT_FOUND', { made: 1, charged: 0, left: 2 }, 'WORKER_MODEL_NOT_FOUND'],
  );
  assert.match(shown.investigation!.nextAction, new RegExp(`does not know the model.*factory retro resume ${registered.retro_id}.*alone does not release it`));
  assert.equal(((await cli('status')).json as { retro: { investigations: { blocked: unknown }[] } }).retro.investigations[0]!.blocked !== null, true);
  for (const bad of [
    ['retro', 'resume'],
    ['retro', 'resume', 'not-an-identity'],
    ['retro', 'resume', registered.retro_id, registered.retro_id],
  ])
    assert.equal((await cli(...bad)).code, 2, bad.join(' '));
  const unknown = await cli('retro', 'resume', '00000000-0000-4000-8000-000000000000');
  assert.deepEqual([unknown.code, (unknown.json as RetroResumeReceipt).reason], [2, 'RETRO_NOT_FOUND']);
  const resumed = await cli('retro', 'resume', registered.retro_id, '--request-id', 'resume-r1');
  assert.equal(resumed.code, 0, resumed.stdout + resumed.stderr);
  const receipt = resumed.json as RetroResumeReceipt;
  assert.deepEqual(
    [receipt.operation, receipt.outcome, receipt.retro_id, receipt.state, receipt.reason],
    ['retro-resume', 'accepted', registered.retro_id, 'investigating', null],
  );
  assert.deepEqual((await cli('retro', 'resume', registered.retro_id, '--request-id', 'resume-r1')).json, receipt, 'the same identity: the recorded receipt');
  await w.poll();
  const done = await w.settled(registered.retro_id, 'completed');
  assert.deepEqual([done.retro_id, done.block ?? null, (await w.retros()).length], [registered.retro_id, null, 1]);
  const again = await cli('retro', 'resume', registered.retro_id);
  assert.deepEqual([again.code, (again.json as RetroResumeReceipt).reason], [2, 'RETRO_ALREADY_ENDED']);
});
