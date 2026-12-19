import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Envelope } from '../../src/protocol/index.js';
import { parseRetroCommand, retroResponseCode } from '../../src/entrypoints/retro-cli-arguments.js';

// What a `factory retros`/`factory retro ...` line asks for, decided on the arguments alone: the payload of the request, the identity only
// where a change has one, and the exit code of the answer. No I/O: retro-cli.ts connects and prints.
const id = '0b9c6a52-3d3e-4c8f-9a51-000000000001';
const answer = (kind: 'view' | 'receipt' | 'error', payload: Envelope['payload']): Envelope => ({
  protocol_version: 1,
  controller_run_id: 'run',
  message_id: 'm',
  reply_to: null,
  kind,
  payload,
});

test('`retros` and `retro <id>` are the two views, and only a view of them; `retro run <owner/repo>` registers one Retro', () => {
  assert.deepEqual(parseRetroCommand(['retros']), {
    request: { mode: 'inspect', payload: { kind: 'retros' } },
    root: undefined,
    json: false,
    requestId: undefined,
  });
  assert.deepEqual(parseRetroCommand(['retro', id, '--json', '--root', '/var/factory']), {
    request: { mode: 'inspect', payload: { kind: 'retro', retro_id: id } },
    root: '/var/factory',
    json: true,
    requestId: undefined,
  });
  const run = parseRetroCommand(['retro', 'run', 'acme/project', '--request-id', 'req-1']);
  assert.equal(run?.request.mode, 'accept');
  assert.equal(run?.requestId, 'req-1');
  assert.deepEqual(run?.request.mode === 'accept' ? run.request.payload('req-1') : null, {
    request_id: 'req-1',
    operation: 'retro-run',
    repository: 'acme/project',
    origin: 'local-cli',
  });
  const cancel = parseRetroCommand(['retro', 'cancel', id, '--request-id', 'req-2']);
  assert.equal(cancel?.request.mode, 'accept');
  assert.equal(cancel?.requestId, 'req-2');
  assert.deepEqual(cancel?.request.mode === 'accept' ? cancel.request.payload('req-2') : null, {
    request_id: 'req-2',
    operation: 'retro-cancel',
    retro_id: id,
    origin: 'local-cli',
  });
  const resume = parseRetroCommand(['retro', 'resume', id, '--request-id', 'req-3']);
  assert.equal(resume?.request.mode, 'accept');
  assert.equal(resume?.requestId, 'req-3');
  assert.deepEqual(resume?.request.mode === 'accept' ? resume.request.payload('req-3') : null, {
    request_id: 'req-3',
    operation: 'retro-resume',
    retro_id: id,
    origin: 'local-cli',
  });
});

test('a malformed line is refused as a whole: a missing operand, a bad repository or identity, an unknown or repeated flag', () => {
  for (const line of [
    [],
    ['triage', id],
    ['retro'],
    ['retro', 'run'],
    ['retro', 'run', 'acme/project', 'acme/other'],
    ['retro', 'run', 'not-a-repository'],
    ['retro', 'not-an-identity'],
    ['retro', 'cancel'],
    ['retro', 'cancel', 'not-an-identity'],
    ['retro', 'cancel', id, id],
    ['retro', 'resume'],
    ['retro', 'resume', 'not-an-identity'],
    ['retro', 'resume', id, id],
    ['retro', 'resume', id, '--attempt', 'x'],
    ['retro', 'cancel', id, '--request-id', 'bad identity'],
    ['retros', 'extra'],
    ['retros', '--request-id', 'req-1'],
    ['retro', id, '--request-id', 'req-1'],
    ['retro', 'run', 'acme/project', '--request-id', 'bad identity'],
    ['retros', '--json', '--json'],
    ['retros', '--root'],
    ['retros', '--unknown'],
  ])
    assert.equal(parseRetroCommand(line), null, line.join(' '));
});

test('the exit code of the answer: 0 for a view or a registered Retro, 2 for a refusal or a Retro that does not exist, 3 and 4 otherwise', () => {
  assert.equal(retroResponseCode(answer('view', { kind: 'retros', retros: [] })), 0);
  assert.equal(retroResponseCode(answer('receipt', { outcome: 'accepted', retro_id: id })), 0);
  assert.equal(retroResponseCode(answer('receipt', { outcome: 'not-applied' })), 2);
  assert.equal(retroResponseCode(answer('view', { kind: 'refused', code: 'RETRO_NOT_ENABLED' })), 2);
  assert.equal(retroResponseCode(answer('view', { kind: 'retro-not-found', retro_id: id })), 2);
  assert.equal(retroResponseCode(answer('error', { outcome: 'unavailable' })), 3);
  assert.equal(retroResponseCode(answer('error', { outcome: 'indeterminate' })), 4);
  assert.equal(retroResponseCode(answer('error', { code: 'INVALID_COMMAND' })), 2);
});
