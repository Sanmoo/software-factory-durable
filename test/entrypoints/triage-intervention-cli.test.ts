import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { SourceTriage, TicketSource } from '../../src/control/index.js';
import { applyLabel, remoteIssue } from '../control/doubles.js';
import { hang, triageWorld } from '../control/triage-investigation-fixture.js';
import { until } from '../runner/budget.js';
import { operator } from './triage-cli-fixture.js';

// Composition: a Triage intervention through the REAL CLI process over the controller socket, only for what the process shows: the
// identity on stderr before the answer, one JSON result on stdout, the exit code. Every intervention rule: triage-intervention.test.ts.
const triage: SourceTriage = { needsTriage: 'needs-triage', needsInfo: 'needs-info', readyForHuman: 'ready-for-human', wontfix: 'wontfix', available: true };
const source: TicketSource = { tracker: 'github', repository: 'acme/project', discover: true, triage };
const bodyCanary = 'CANARY-ticket-body-41d7';

test('`triage cancel` as a process: identity on stderr, the receipt alone on stdout, exit 0; a conflict and a malformed line exit 2; no Ticket text', async t => {
  const issues = [7, 9].map(number => remoteIssue(number, { labels: [], title: 'Total errado', body: `O total ignora o cupom. ${bodyCanary}` }));
  for (const issue of issues) applyLabel(issue, 'needs-triage');
  const w = await triageWorld(t, { github: { issues, pulls: {} }, sources: [source], script: [() => hang] });
  await w.start();
  await until('the second request to be queued', async () => ((await w.requests())[1]?.state === 'queued' ? true : undefined));
  const cli = await operator(t, w);

  const cancelled = await cli('triage', 'cancel', 'acme/project#9', '--request-id', 'cancel-9');
  assert.equal(cancelled.code, 0, cancelled.stdout + cancelled.stderr);
  assert.deepEqual(JSON.parse(cancelled.stderr.trim()), { code: 'REQUEST_IDENTIFIED', request_id: 'cancel-9' });
  assert.equal(cancelled.stdout.trim().split('\n').length, 1, 'one machine-readable result');
  assert.deepEqual([(cancelled.json as { outcome: string }).outcome, (cancelled.json as { endCode: string }).endCode], ['accepted', 'CANCELLED_BY_OPERATOR']);
  const conflict = await cli('triage', 'cancel', (await w.requests())[0]!.triage_request_id, '--request-id', 'cancel-9');
  assert.deepEqual([conflict.code, conflict.json], [2, { kind: 'refused', code: 'REQUEST_ID_CONFLICT' }]);
  const malformed = await cli('triage', 'cancel', 'not a reference');
  assert.deepEqual([malformed.code, malformed.stdout, JSON.parse(malformed.stderr).code], [2, '', 'INVALID_ARGUMENTS']);
  for (const result of [cancelled, conflict, malformed]) assert.ok(!(result.stdout + result.stderr).includes(bodyCanary));
});
