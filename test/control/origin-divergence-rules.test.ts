import assert from 'node:assert/strict';
import { test } from 'node:test';
import { branchAbsentAnswer, branchAbsentKeywords, branchAbsentQuestion } from '../../src/control/rules/origin-divergence.js';

const confirmed = 'c'.repeat(40);

test('the branch-absent Question names the branch, the confirmed commit and the two exact answers', () => {
  assert.deepEqual(branchAbsentKeywords, { restart: 'restart', end: 'end' });
  assert.ok(Object.isFrozen(branchAbsentKeywords));
  assert.deepEqual(branchAbsentQuestion({ workId: 'w1', repository: 'acme/project', branch: 'factory/w1', base: 'main', confirmed }), {
    question:
      `Work w1: the branch factory/w1 of acme/project no longer exists on origin. The Factory confirmed commit ${confirmed} on it before the previous ` +
      'environment ended; this environment keeps no disk, so the Factory holds no other copy of that work.\n' +
      'Nothing is started until you answer. Reply exactly "restart" to restart the Work from the tip of the base main (a new session implements the ' +
      'Ticket again; the earlier commits are not used), or exactly "end" to end the Work (it is cancelled; nothing on GitHub is undone). To keep the ' +
      'earlier work instead, push the branch back yourself and reply anything else: the branch is then read again. Any other reply decides nothing and ' +
      'is asked again.',
    context:
      'Repository: acme/project. Work branch: factory/w1. Base: main.\n' +
      `Last commit the Factory confirmed on the Work branch: ${confirmed}.\n` +
      "Observed by the Factory's own read of origin at the resume: the branch is absent.",
  });
});

test('the branch-absent Question neutralizes control characters and backticks, trims, and bounds each name', () => {
  const { question, context } = branchAbsentQuestion({
    workId: 'w1',
    repository: ` a\u0000b\`c\u007f ${'r'.repeat(200)}`,
    branch: `\tfeat\nx${'b'.repeat(300)}`,
    base: ` m\u001fain `,
    confirmed,
  });
  const repository = `a b c  ${'r'.repeat(133)}`;
  const branch = `feat x${'b'.repeat(194)}`;
  assert.equal(repository.length, 140);
  assert.equal(branch.length, 200);
  assert.equal(context.split('\n')[0], `Repository: ${repository}. Work branch: ${branch}. Base: m ain.`);
  assert.ok(question.startsWith(`Work w1: the branch ${branch} of ${repository} no longer exists on origin.`));
  assert.match(question, /from the tip of the base m ain \(a new session/);
});

test('the branch-absent Question and its context are cut at the Question limits', () => {
  const long = 'x'.repeat(5000);
  const { question, context } = branchAbsentQuestion({ workId: long, repository: 'acme/project', branch: 'b', base: 'main', confirmed: long });
  assert.equal(question.length, 2000);
  assert.ok(question.startsWith(`Work ${long.slice(0, 1000)}`));
  assert.equal(context.length, 4000);
  assert.ok(context.endsWith('x'));
});

test('only the exact keywords, around whitespace, decide a branch-absent answer', () => {
  assert.equal(branchAbsentAnswer('restart'), 'restart');
  assert.equal(branchAbsentAnswer('  end\n'), 'end');
  for (const text of ['', 'Restart', 'END', 'restart now', 'end.', 'yes']) assert.equal(branchAbsentAnswer(text), 'not-authorized', text);
});
