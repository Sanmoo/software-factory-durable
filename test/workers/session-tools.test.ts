import assert from 'node:assert/strict';
import { test } from 'node:test';
import { builderToolNames, editOffered } from '../../src/workers/session-ref.js';

test('the native Edit is offered only to a Builder with an edit source bound, a zero bound included', () => {
  assert.equal(editOffered('builder', 8192), true);
  assert.equal(editOffered('builder', 0), true);
  assert.equal(editOffered('builder', undefined), false, 'no bound, no Edit');
  assert.equal(editOffered('standards', 8192), false, 'a reviewer never edits, whatever the bound');
  assert.equal(editOffered('spec', 8192), false);
});

test('a Builder session has write, bash and ask_user; read with copies or a pack, edit with a bound, handoff with the review policy', () => {
  assert.deepEqual(builderToolNames({ handoff: false }), ['ask_user', 'bash', 'write']);
  assert.deepEqual(builderToolNames({ editSourceMaxBytes: 8192, handoff: false }), ['ask_user', 'bash', 'edit', 'write']);
  assert.deepEqual(builderToolNames({ editSourceMaxBytes: 0, handoff: false }), ['ask_user', 'bash', 'edit', 'write']);
  assert.deepEqual(builderToolNames({ copyOutput: true, handoff: false }), ['ask_user', 'bash', 'read', 'write']);
  assert.deepEqual(builderToolNames({ copyOutput: false, handoff: false }), ['ask_user', 'bash', 'write']);
  assert.deepEqual(builderToolNames({ skillPack: 'factory-skills-v2', editSourceMaxBytes: 1, handoff: true }), [
    'ask_user',
    'bash',
    'edit',
    'handoff',
    'read',
    'write',
  ]);
});
