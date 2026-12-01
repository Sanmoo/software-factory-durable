import { test } from 'node:test';
import assert from 'node:assert/strict';
import { jiraLinkBackoffPasses, jiraLinkGlobalId, jiraLinkTitle, workShortRef } from '../../src/control/rules/jira-links.js';

test('the remote link of a Work keeps one global id for its whole life, distinct per Work', () => {
  assert.equal(jiraLinkGlobalId('w-42'), 'software-factory:work:w-42');
  assert.notEqual(jiraLinkGlobalId('w-42'), jiraLinkGlobalId('w-43'));
});

test('the link title names the Work by its admission sequence and the desired state in Portuguese', () => {
  assert.equal(workShortRef(17), 'T-17');
  assert.equal(jiraLinkTitle('T-17', 'open'), 'Trabalho T-17 · Abrir PR');
  assert.equal(jiraLinkTitle('T-17', 'closed-unmerged'), 'Trabalho T-17 · PR fechado sem merge');
  assert.equal(jiraLinkTitle('T-17', 'delivered'), 'Trabalho T-17 · Entregue');
});

test('unconfirmed upserts back off 0, 1, 3, 7 then 15 passes, never more and never abandoned', () => {
  assert.deepEqual([-1, 0, 1, 2, 3, 4, 5, 6, 50].map(jiraLinkBackoffPasses), [0, 0, 0, 1, 3, 7, 15, 15, 15]);
});
