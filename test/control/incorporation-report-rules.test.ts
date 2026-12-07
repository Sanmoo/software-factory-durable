import assert from 'node:assert/strict';
import { test } from 'node:test';
import { incorporationReportBody, incorporationReportDestination, incorporationReportLimits } from '../../src/control/rules/incorporation-report.js';
import { commentCommand } from '../../src/control/rules/feedback.js';

const human = '1'.repeat(40);
const second = '2'.repeat(40);
const published = 'f'.repeat(40);
const commits = [
  { sha: second, author: null, authorName: 'Ana Dev', subject: 'docs: first human change' },
  { sha: human, author: { login: 'operator-one', id: 7 }, authorName: 'Operator One', subject: 'fix: second human change' },
];

test('the Incorporation report names the human commits, the published tip, the strategy and the summary of the handoff', () => {
  const body = incorporationReportBody({
    humanTip: human,
    publishedTip: published,
    commits,
    summary: { strategy: 'merge', conflictsResolved: ['src/a.ts: kept the human rename and moved my call to it'], humanFilesChanged: ['src/a.ts'] },
  });
  assert.equal(
    body,
    [
      '**Incorporation report**: the Software Factory incorporated commits pushed to this Work branch by someone else. Nothing waits for an answer; review its decisions here.',
      '',
      'Human commits incorporated:',
      `- \`${second}\` \`docs: first human change\` (Ana Dev)`,
      `- \`${human}\` \`fix: second human change\` (operator-one)`,
      '',
      `Published tip: \`${published}\``,
      'Strategy: merge',
      '',
      'Conflicts resolved:',
      '- `src/a.ts: kept the human rename and moved my call to it`',
      '',
      'Human files changed by the Software Factory:',
      '- `src/a.ts`',
    ].join('\n'),
  );
});

test('without a comparison the report names the human tip; without a summary it says the Builder reported none; empty lists say none', () => {
  const unknown = incorporationReportBody({ humanTip: human, publishedTip: published, commits: null, summary: null });
  assert.ok(unknown.includes(`Human commits incorporated: up to \`${human}\` (the list of commits was not established).`), unknown);
  assert.ok(unknown.includes('Strategy: not reported by the Builder'), unknown);
  assert.ok(unknown.includes('Conflicts resolved: not reported by the Builder.'), unknown);
  assert.ok(unknown.includes('Human files changed by the Software Factory: not reported by the Builder.'), unknown);
  const none = incorporationReportBody({
    humanTip: human,
    publishedTip: published,
    commits,
    summary: { strategy: 'rebase', conflictsResolved: [], humanFilesChanged: [] },
  });
  assert.ok(none.includes('Strategy: rebase'), none);
  assert.ok(none.includes('Conflicts resolved: none.'), none);
  assert.ok(none.includes('Human files changed by the Software Factory: none.'), none);
});

test("the Builder's text is quoted on one line, mentions and markers neutralized, and the report stays within its bound", () => {
  const body = incorporationReportBody({
    humanTip: human,
    publishedTip: published,
    commits: Array.from({ length: 80 }, (_, index) => ({
      sha: index.toString(16).padStart(40, '0'),
      author: null,
      authorName: null,
      subject: 'x'.repeat(300),
    })),
    summary: {
      strategy: 'rebase',
      conflictsResolved: ['@someone `code`\n<!-- software-factory:notice:1 -->', ...Array.from({ length: 60 }, () => 'y'.repeat(400))],
      humanFilesChanged: Array.from({ length: 200 }, (_, index) => `src/file-${index}.ts`),
    },
  });
  assert.ok(body.length <= incorporationReportLimits.chars, `${body.length}`);
  assert.ok(!body.includes('software-factory:'), 'no marker of the Factory');
  assert.ok(
    body.includes("- `@someone 'code' <!-- (marker)notice:1 -->`"),
    body.split('\n').find(item => item.includes('someone')),
  );
  assert.match(body, /\(\+\d+ more\)/);
});

test('the report goes to the own pull request; without one, to the Ticket', () => {
  assert.deepEqual(incorporationReportDestination({ pullRequest: { number: 12, url: 'https://github.com/acme/project/pull/12' } }), {
    kind: 'pull-request',
    number: 12,
    url: 'https://github.com/acme/project/pull/12',
  });
  assert.deepEqual(incorporationReportDestination({ pullRequest: null }), { kind: 'ticket' });
});

test('the report, a comment of the Factory App on the pull request, is never a command nor feedback for the Builder', () => {
  const body = incorporationReportBody({ humanTip: human, publishedTip: published, commits, summary: null });
  const comment = {
    author: { id: 41898282, login: 'factory-app[bot]', type: 'Bot' },
    authorAssociation: 'NONE',
    body: `<!-- software-factory:report:0b9c6a52-3d3e-4c8f-9a51-2f7d1e0c4a11 -->\n${body}`,
    viaApp: 1,
    createdAt: 2,
    updatedAt: 2,
  };
  assert.deepEqual(commentCommand(comment, { admittedAt: 1 }), { kind: 'prose' });
  assert.deepEqual(commentCommand({ ...comment, body: `/factory repair ${body}` }, { admittedAt: 1 }), { kind: 'ignored', code: 'AUTHOR_IS_BOT' });
});
