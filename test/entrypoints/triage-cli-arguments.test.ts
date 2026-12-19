import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseTriageCommand, triageResponseCode } from '../../src/entrypoints/triage-cli-arguments.js';
import type { Envelope } from '../../src/protocol/index.js';

// What a `triages`/`triage` command line asks of the controller, and the exit code of its answer, decided on the arguments alone.
const id = '0b9c6a52-3d3e-4c8f-9a51-000000000001';
const plan = '0b9c6a52-3d3e-4c8f-9a51-0000000000aa';
const inspected = (...args: string[]) => {
  const parsed = parseTriageCommand(args);
  assert.equal(parsed?.request.mode, 'inspect', args.join(' '));
  return parsed.request.mode === 'inspect' ? parsed.request.payload : null;
};
const accepted = (...args: string[]) => {
  const parsed = parseTriageCommand(args);
  assert.equal(parsed?.request.mode, 'accept', args.join(' '));
  return parsed.request.mode === 'accept' ? parsed.request : null;
};

test('the views: the paged list, one request by id or Ticket reference, and one transcript page or the Verdict text', () => {
  assert.deepEqual(inspected('triages'), { kind: 'triages' });
  assert.deepEqual(inspected('triages', '--cursor', '0', '--limit', '200'), { kind: 'triages', cursor: 0, limit: 200 });
  assert.deepEqual(inspected('triage', id), { kind: 'triage', request: id });
  assert.deepEqual(inspected('triage', 'acme/project#7'), { kind: 'triage', request: 'acme/project#7' });
  assert.deepEqual(inspected('triage', 'PAG-42'), { kind: 'triage', request: 'PAG-42' });
  assert.deepEqual(inspected('triage', 'transcript', id), { kind: 'triage-transcript', triage_request_id: id });
  assert.deepEqual(inspected('triage', 'transcript', id, '--attempt', 't1-1-0a1b2c3d'), {
    kind: 'triage-transcript',
    triage_request_id: id,
    attempt: 't1-1-0a1b2c3d',
  });
  assert.deepEqual(inspected('triage', 'transcript', id, '--attempt', 't1-1-0a1b2c3d', '--offset', '4096'), {
    kind: 'triage-transcript',
    triage_request_id: id,
    attempt: 't1-1-0a1b2c3d',
    offset: 4096,
  });
  assert.deepEqual(inspected('triage', 'transcript', id, '--verdict'), { kind: 'triage-transcript', triage_request_id: id, verdict: true });
  const common = parseTriageCommand(['triage', id, '--root', '/srv/f', '--json']);
  assert.deepEqual([common?.root, common?.json, common?.requestId], ['/srv/f', true, undefined]);
  assert.deepEqual([parseTriageCommand(['triages'])?.root, parseTriageCommand(['triages'])?.json], [undefined, false]);
});

test('the changes carry their own request identity and the local origin; `cleanup --yes` confirms only an accepted plan that removes something', () => {
  const cleanup = accepted('triage', 'cleanup', id);
  assert.deepEqual(cleanup?.payload('r-1'), { request_id: 'r-1', operation: 'triage-cleanup-plan', triage_request_id: id, origin: 'local-cli' });
  assert.equal(cleanup?.confirm, undefined, 'without --yes nothing is confirmed');
  const confirm = accepted('triage', 'cleanup', id, '--yes')!.confirm!;
  assert.deepEqual(confirm({ outcome: 'accepted', plan: { planId: plan, items: [{ kind: 'transcript' }] } }, 'r-1-confirm'), {
    request_id: 'r-1-confirm',
    operation: 'triage-cleanup-confirm',
    triage_request_id: id,
    plan_id: plan,
    origin: 'local-cli',
  });
  assert.equal(confirm({ outcome: 'accepted', plan: { planId: plan, items: [] } }, 'c'), null, 'a plan that removes nothing');
  assert.equal(confirm({ outcome: 'not-applied', plan: { planId: plan, items: [{}] } }, 'c'), null, 'a refused plan');
  assert.equal(confirm({ outcome: 'accepted', plan: null }, 'c'), null);
  assert.equal(confirm({ outcome: 'accepted', plan: { planId: 7, items: [{}] } }, 'c'), null);
  assert.deepEqual(accepted('triage', 'cleanup-confirm', id, plan)?.payload('r-2'), {
    request_id: 'r-2',
    operation: 'triage-cleanup-confirm',
    triage_request_id: id,
    plan_id: plan,
    origin: 'local-cli',
  });
  assert.deepEqual(accepted('triage', 'resume', 'acme/project#7')?.payload('r-6'), {
    request_id: 'r-6',
    operation: 'triage-resume',
    request: 'acme/project#7',
    origin: 'local-cli',
  });
  assert.deepEqual(accepted('triage', 'resume', id)?.payload('r-7'), { request_id: 'r-7', operation: 'triage-resume', request: id, origin: 'local-cli' });
  assert.deepEqual(accepted('triage', 'cancel', 'acme/project#7')?.payload('r-3'), {
    request_id: 'r-3',
    operation: 'triage-cancel',
    request: 'acme/project#7',
    origin: 'local-cli',
  });
  assert.deepEqual(accepted('triage', 'release', id, '--attempt', 't1-1-0a1b2c3d', '--reason', '  unit stopped by hand  ')?.payload('r-4'), {
    request_id: 'r-4',
    operation: 'triage-release',
    request: id,
    attempt: 't1-1-0a1b2c3d',
    reason: 'unit stopped by hand',
    origin: 'local-cli',
  });
  assert.deepEqual(accepted('triage', 'complete', 'PAG-42', '--impediment', plan)?.payload('r-5'), {
    request_id: 'r-5',
    operation: 'triage-complete',
    request: 'PAG-42',
    impediment: plan,
    origin: 'local-cli',
  });
  assert.equal(parseTriageCommand(['triage', 'cancel', id, '--request-id', 'early-1'])?.requestId, 'early-1');
  assert.equal(parseTriageCommand(['triage', 'cleanup', id, '--yes', '--request-id', 'x'.repeat(120)])?.requestId, 'x'.repeat(120));
});

test('a malformed command line is refused as a whole', () => {
  for (const bad of [
    ['triage'],
    ['triage', 'not a reference'],
    ['triage', id, id],
    ['triage', id, '--unknown'],
    ['triage', id, '--json', '--json'],
    ['triage', id, '--root'],
    ['triage', id, '--root', '--json'],
    ['triages', id],
    ['triages', '--limit', '0'],
    ['triages', '--limit', '201'],
    ['triages', '--cursor', '-1'],
    ['triages', '--cursor', '01'],
    ['triages', '--cursor', '1.5'],
    ['triage', 'transcript', 'acme/project#7'],
    ['triage', 'transcript', id, '--offset', '3'],
    ['triage', 'transcript', id, '--attempt', 'Bad_Attempt'],
    ['triage', 'transcript', id, '--attempt', 't1-1-0a1b2c3d', '--offset', 'x'],
    ['triage', 'transcript', id, '--verdict', '--attempt', 't1-1-0a1b2c3d'],
    ['triage', 'transcript', id, '--verdict', '--offset', '0'],
    ['triage', 'cleanup', 'acme/project#7'],
    ['triage', 'cleanup-confirm', id],
    ['triage', 'cleanup-confirm', id, 'not-a-plan'],
    ['triage', 'cleanup-confirm', 'not-an-id', plan],
    ['triage', 'cancel', 'not a reference'],
    ['triage', 'resume'],
    ['triage', 'resume', 'not a reference'],
    ['triage', 'resume', id, '--attempt', 't1-1-0a1b2c3d'],
    ['triage', 'release', id, '--reason', 'r'],
    ['triage', 'release', id, '--attempt', 't1-1-0a1b2c3d'],
    ['triage', 'release', id, '--attempt', 't1-1-0a1b2c3d', '--reason', '   '],
    ['triage', 'release', id, '--attempt', 't1-1-0a1b2c3d', '--reason', 'r'.repeat(501)],
    ['triage', 'complete', id],
    ['triage', 'complete', id, '--impediment', 'r-1'],
    ['triages', '--request-id', 'x'],
    ['triage', id, '--request-id', 'x'],
    ['triage', 'cancel', id, '--request-id', 'has space'],
    ['triage', 'cancel', id, '--request-id', 'x'.repeat(129)],
    ['triage', 'cleanup', id, '--yes', '--request-id', 'x'.repeat(121)],
    ['triage', 'cleanup', id, '--', 'x'],
  ])
    assert.equal(parseTriageCommand(bad), null, bad.join(' '));
  assert.equal(parseTriageCommand(['triage', 'release', id, '--attempt', 't1-1-0a1b2c3d', '--reason', 'r'.repeat(500)])?.request.mode, 'accept');
  assert.equal(parseTriageCommand(['triage', 'cancel', id, '--request-id', 'x'.repeat(128)])?.request.mode, 'accept');
});

test('exit codes: 0 shown or accepted; 2 not found, refused, not applied or content gone; 3 cannot be established now; 4 indeterminate', () => {
  const answer = (kind: string, payload: Envelope['payload']) => triageResponseCode({ kind, payload } as unknown as Envelope);
  const view = (payload: Envelope['payload']) => answer('view', payload);
  const error = (payload: Envelope['payload']) => answer('error', payload);
  assert.equal(view({ kind: 'triages' }), 0);
  assert.equal(view({ kind: 'triage-not-found' }), 2);
  assert.equal(view({ kind: 'refused' }), 2);
  assert.equal(answer('receipt', { kind: 'durable', outcome: 'accepted' }), 0);
  assert.equal(answer('receipt', { kind: 'durable', outcome: 'not-applied' }), 2);
  for (const [state, code] of [
    ['complete', 0],
    ['truncated', 0],
    ['absent', 2],
    ['expired', 2],
    ['removed', 2],
    ['unknown', 3],
  ] as const)
    assert.equal(view({ kind: 'triage-transcript', state }), code, state);
  assert.equal(error({ outcome: 'indeterminate' }), 4);
  assert.equal(error({ outcome: 'unavailable' }), 3);
  assert.equal(error({ outcome: 'refused' }), 2);
});
