import assert from 'node:assert/strict';
import { test } from 'node:test';
import { claudeCodeProfileId } from '../../src/contracts/index.js';
import { builderToolNames, compareSessionProfile, editOffered } from '../../src/workers/session-ref.js';

test('the native Edit is offered only to a Builder with an edit source bound, a zero bound included', () => {
  assert.equal(editOffered('builder', 8192), true);
  assert.equal(editOffered('builder', 0), true);
  assert.equal(editOffered('builder', undefined), false, 'no bound, no Edit');
  assert.equal(editOffered('standards', 8192), false, 'a reviewer never edits, whatever the bound');
  assert.equal(editOffered('spec', 8192), false);
});

test('a Builder session has write, bash and ask_user; read with copies or a pack, edit with a bound, handoff with the review policy', () => {
  assert.deepEqual(builderToolNames({ handoff: false }), ['ask_user', 'bash', 'ticket_note', 'write']);
  assert.deepEqual(builderToolNames({ editSourceMaxBytes: 8192, handoff: false }), ['ask_user', 'bash', 'edit', 'ticket_note', 'write']);
  assert.deepEqual(builderToolNames({ editSourceMaxBytes: 0, handoff: false }), ['ask_user', 'bash', 'edit', 'ticket_note', 'write']);
  assert.deepEqual(builderToolNames({ copyOutput: true, handoff: false }), ['ask_user', 'bash', 'read', 'ticket_note', 'write']);
  assert.deepEqual(builderToolNames({ copyOutput: false, handoff: false }), ['ask_user', 'bash', 'ticket_note', 'write']);
  assert.deepEqual(builderToolNames({ skillPack: 'factory-skills-v2', editSourceMaxBytes: 1, handoff: true }), [
    'ask_user',
    'bash',
    'edit',
    'handoff',
    'read',
    'ticket_note',
    'write',
  ]);
});

test('a session continues only under the same Harness; a profile recorded before the Harness existed is the Pi', () => {
  const pi = { sdkProfile: 'sdk', providerId: 'openai', modelId: 'gpt-6-luna', skillPack: 'factory-skills-v4', tools: ['bash'] };
  assert.deepEqual(compareSessionProfile({ ...pi, harness: 'pi' }, { ...pi, harness: 'pi' }), []);
  assert.deepEqual(compareSessionProfile({ ...pi, harness: 'pi' }, { ...pi, harness: 'claude-code' }), ['harness'], 'another Harness: substitute session');
  assert.deepEqual(compareSessionProfile(pi, { ...pi, harness: 'pi' }), [], 'an old record without the field is read as the Pi');
  assert.deepEqual(compareSessionProfile(pi, { ...pi, harness: 'claude-code' }), ['harness']);
});

test('a Claude Code session continues only with the same binary version, model, skill pack and tool set', () => {
  const recorded = {
    harness: 'claude-code' as const,
    sdkProfile: claudeCodeProfileId,
    providerId: 'anthropic',
    modelId: 'claude-a',
    skillPack: 'factory-skills-v15',
    tools: ['ask_user', 'bash', 'ticket_note', 'write'],
  };
  assert.deepEqual(compareSessionProfile(recorded, { ...recorded, tools: ['write', 'bash', 'ask_user', 'ticket_note'] }), []);
  assert.deepEqual(compareSessionProfile(recorded, { ...recorded, sdkProfile: 'claude-code-9.9.9' }), ['sdkProfile'], 'another binary');
  assert.deepEqual(compareSessionProfile(recorded, { ...recorded, modelId: 'claude-b' }), ['modelId']);
  assert.deepEqual(compareSessionProfile(recorded, { ...recorded, skillPack: 'factory-skills-v14' }), ['skillPack']);
  assert.deepEqual(compareSessionProfile(recorded, { ...recorded, tools: ['ask_user', 'bash', 'handoff', 'ticket_note', 'write'] }), ['tools']);
  assert.deepEqual(compareSessionProfile(recorded, { ...recorded, harness: 'pi', sdkProfile: 'sdk' }), ['harness', 'sdkProfile'], 'to the Pi');
});

test('the name of the Model profile never decides whether a session continues: the same model under another name, or with none, is compatible', () => {
  const recorded = { harness: 'pi' as const, sdkProfile: 'sdk', providerId: 'openai', modelId: 'gpt-6-luna', skillPack: null, tools: ['bash'] };
  assert.deepEqual(compareSessionProfile({ ...recorded, modelProfile: 'gpt' }, { ...recorded, modelProfile: 'renamed' }), []);
  assert.deepEqual(compareSessionProfile({ ...recorded, modelProfile: 'gpt' }, recorded), []);
  assert.deepEqual(compareSessionProfile(recorded, { ...recorded, modelProfile: 'gpt' }), [], 'a session recorded before the names');
});
