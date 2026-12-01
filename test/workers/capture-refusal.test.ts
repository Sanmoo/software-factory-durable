import assert from 'node:assert/strict';
import { test } from 'node:test';
import { captureRefusal } from '../../src/workers/capture-refusal.js';

test('only owner capture refusals without effect are ordinary tool errors with a reason; unknown state stays critical', () => {
  for (const code of ['EDIT_SOURCE_NOT_LOSSLESS', 'READ_BINARY_UNSUPPORTED', 'READ_PATH_DENIED', 'GUEST_READ_FAILED'])
    assert.match(captureRefusal(code) ?? '', new RegExp(`^${code}: .+`));
  for (const code of [
    'PROTECTED_READ_UNAVAILABLE',
    'STALE_TOOL_CONTEXT',
    'TOOL_CHANNEL_CLOSED',
    'EDIT_SOURCE_LIMIT',
    'EDIT_SOURCE_DENIED',
    'INVALID_TOOL_CALL',
    'EDIT_SOURCE_VERSION_DENIED',
    'PROTECTED_EDIT_SOURCE_UNAVAILABLE',
    'EDIT_EFFECTS_UNCERTAIN',
    'toString',
    '__proto__',
  ])
    assert.equal(captureRefusal(code), undefined, code);
});

test('a source over the Host edit bound is refused naming that bound and pointing to bash', () => {
  assert.match(captureRefusal('EDIT_SOURCE_NOT_LOSSLESS', 0)!, /^EDIT_SOURCE_NOT_LOSSLESS: the file exceeds the edit source limit of 0 bytes .*bash/);
  assert.match(captureRefusal('EDIT_SOURCE_NOT_LOSSLESS')!, /limit of 8192 bytes/);
});
