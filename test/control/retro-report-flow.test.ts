import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { builderNoteMaxChars } from '../../src/contracts/index.js';
import { retroReportsDirectoryName } from '../../src/control/durable/retro-report.js';
import { call } from './triage-investigation-fixture.js';
import { retroWorld } from './retro-investigation-fixture.js';
import type { SeededWork } from './retro-fixture.js';

// The Retro report in the real Control, storage and installation data: a completed Retro with an investigation leaves one Markdown file,
// the CLI shows it, the output keys discard what they turn off, and the retention removes the old reports while keeping the last of each
// repository. Real Retrospector session, clone and GitHub double; the model is scripted at the provider boundary.

const difficult = (number: number, patch: Record<string, unknown> = {}): SeededWork => ({
  number,
  patch: { result: 'delivered', corrections: [{ correctionId: `c-${number}` } as never], ...patch } as never,
});
const reported = (workId: string, moment = 'Correção c-1') => [{ work_id: workId, moment }];
const reportsDir = (root: string) => join(root, 'data', retroReportsDirectoryName);
const retroIssues = (w: Awaited<ReturnType<typeof retroWorld>>) =>
  w.remote.issues.filter(item => (item.body ?? '').includes('<!-- software-factory:retro-candidate:'));

test('a completed Retro with Retrospector leaves a report in the installation data, and the CLI shows it with all five parts', async t => {
  let workId = '';
  const work = difficult(1, {
    admittedAt: '2026-01-02T00:00:00.000Z',
    delivery: { state: 'delivered', merge: { confirmedAt: '2026-01-05T00:00:00.000Z' } } as never,
    pullRequest: { number: 7, url: 'https://github.com/acme/project/pull/7' },
  });
  const w = await retroWorld(t, {
    works: [work],
    settings: { tickets: 1 },
    script: [
      () =>
        call('concluir_retro', {
          works: [{ work_id: workId, state: 'investigated' }],
          candidates: [
            {
              destination: 'repository',
              category: 'automated-check',
              title: 'Um check para o total',
              text: 'O mesmo erro voltou duas vezes: um teste evitaria a Correção.',
              evidence: reported(workId),
            },
            {
              destination: 'repository',
              category: 'automated-check',
              title: 'Sobra do teto',
              text: 'Este passa do teto de Tickets.',
              evidence: reported(workId),
            },
            {
              destination: 'factory',
              audience: 'maintainer',
              category: 'tool-economy',
              title: 'A fábrica repetiu a leitura',
              text: 'O pedido da fábrica repetiu a mesma leitura.',
              evidence: reported(workId),
            },
            {
              destination: 'repository',
              category: 'agents-md',
              title: 'Longo demais',
              text: 'a'.repeat(builderNoteMaxChars + 1),
              evidence: reported(workId),
            },
          ],
        }),
    ],
  });
  workId = w.ids[0]!;
  const registered = await w.firstRetro();
  assert.equal(registered.report ?? null, null, 'an investigating Retro has no report yet');
  const retro = await w.settled(registered.retro_id, 'completed');
  assert.deepEqual(
    retro.candidates.map(candidate => [candidate.destination, candidate.title, candidate.publication?.state ?? null]),
    [
      ['repository', 'Um check para o total', 'published'],
      ['repository', 'Sobra do teto', 'not-published'],
      ['factory', 'A fábrica repetiu a leitura', null],
    ],
  );
  assert.deepEqual(
    retro.rejectedCandidates.map(candidate => [candidate.position, candidate.reason, candidate.title]),
    [[4, 'RETRO_CANDIDATE_TOO_LONG', 'Longo demais']],
  );
  const report = retro.report;
  assert.ok(report, 'the CLI shows the report of the completed Retro');
  const publication = retro.candidates[0]!.publication;
  assert.equal(publication?.state, 'published');
  const issueUrl = publication?.state === 'published' ? publication.issue.url : '';
  for (const rule of [
    '# Relatório da Retro',
    `- Retro: \`${retro.retro_id}\``,
    '- Repositório: `acme/project`',
    `- Data: ${retro.startedAt}`,
    '- Release: release-under-test',
    '## Works entregues',
    '- acme/project#1 — `investigated`',
    '## Candidatos publicados',
    `[Um check para o total](${issueUrl})`,
    '## Candidatos não publicados',
    'Sobra do teto — `RETRO_TICKETS_CEILING`',
    'Longo demais — `RETRO_CANDIDATE_TOO_LONG`',
    '## Candidatos da fábrica',
    '### maintainer',
    '**A fábrica repetiu a leitura** — `tool-economy` — O pedido da fábrica repetiu a mesma leitura.',
    'acme/project#1 (admitido em 2026-01-02T00:00:00.000Z; encerrado em 2026-01-05T00:00:00.000Z) — Correção c-1',
  ])
    assert.ok(report.includes(rule), rule);
  for (const hostPath of [w.dir, w.root, '/workspace/checkout', '/artifacts', '/home/'])
    assert.ok(!report.includes(hostPath), `the report carries no host path (${hostPath})`);
  const file = join(reportsDir(w.root), `${retro.retro_id}.md`);
  assert.equal(await readFile(file, 'utf8'), report, 'the report is one Markdown file in the installation data');
  assert.deepEqual(
    retroIssues(w).map(issue => issue.title),
    ['Um check para o total'],
    'only the published repository Candidate becomes an issue; the Factory Candidate never does',
  );
  assert.ok(!JSON.stringify(w.remote.issues).includes('A fábrica repetiu a leitura'), 'the Factory Candidate does not reach the tracker');
});

test('with retro.factory off the Factory Candidate is discarded and absent from the report; with retro.repository off the repository Candidate creates no issue and is absent', async t => {
  for (const [name, settings] of [
    ['factory off', { factory: false }],
    ['repository off', { repository: false }],
  ] as const) {
    let workId = '';
    const w = await retroWorld(t, {
      works: [difficult(1)],
      settings,
      script: [
        () =>
          call('concluir_retro', {
            works: [{ work_id: workId, state: 'investigated' }],
            candidates: [
              {
                destination: 'repository',
                category: 'automated-check',
                title: 'Do repositório',
                text: 'Mudança do repositório.',
                evidence: reported(workId),
              },
              {
                destination: 'factory',
                audience: 'operator',
                category: 'tool-economy',
                title: 'Da fábrica',
                text: 'Mudança da fábrica.',
                evidence: reported(workId),
              },
            ],
          }),
      ],
    });
    workId = w.ids[0]!;
    const registered = await w.firstRetro();
    const retro = await w.settled(registered.retro_id, 'completed');
    const report = retro.report;
    assert.ok(report, `${name}: the completed Retro with Retrospector still has a report`);
    if (settings.factory === false) {
      assert.deepEqual(
        retro.candidates.map(candidate => [candidate.destination, candidate.title]),
        [['repository', 'Do repositório']],
        `${name}: the Factory Candidate is discarded`,
      );
      assert.ok(report.includes('Do repositório'));
      assert.ok(!report.includes('Da fábrica'), `${name}: the discarded Factory Candidate is not in the report`);
      assert.deepEqual(
        retroIssues(w).map(issue => issue.title),
        ['Do repositório'],
      );
    } else {
      assert.deepEqual(
        retro.candidates.map(candidate => [candidate.destination, candidate.title]),
        [['factory', 'Da fábrica']],
        `${name}: the repository Candidate is discarded`,
      );
      assert.ok(report.includes('Da fábrica'));
      assert.ok(!report.includes('Do repositório'), `${name}: the discarded repository Candidate is not in the report`);
      assert.deepEqual(retroIssues(w), [], `${name}: no issue is created`);
    }
  }
});

test('the retention removes old reports and preserves the last of each repository', async t => {
  let firstWork = '';
  let secondWork = '';
  const w = await retroWorld(t, {
    works: [difficult(1), difficult(2)],
    script: [
      () =>
        call('concluir_retro', {
          works: [
            { work_id: firstWork, state: 'investigated' },
            { work_id: secondWork, state: 'not-reached' },
          ],
          candidates: [],
        }),
      () => call('concluir_retro', { works: [{ work_id: secondWork, state: 'investigated' }], candidates: [] }),
    ],
  });
  firstWork = w.ids[0]!;
  secondWork = w.ids[1]!;
  const first = await w.settled((await w.firstRetro()).retro_id, 'completed');
  assert.ok(first.report);
  const manual = await w.runRetro();
  const second = await w.settled(manual.retro_id, 'completed');
  assert.ok(second.report);
  const before = (await readdir(reportsDir(w.root))).sort();
  assert.deepEqual(before, [`${first.retro_id}.md`, `${second.retro_id}.md`].sort());

  w.advance(31 * 86_400_000);
  await w.poll();
  assert.deepEqual(await readdir(reportsDir(w.root)), [`${second.retro_id}.md`], 'the old report is gone and the last one of the repository stays');
  assert.equal((await w.retro(first.retro_id))?.report ?? null, null, 'the CLI shows no report after the retention removed it');
  assert.ok((await w.retro(second.retro_id))?.report, 'the CLI still shows the last report');

  w.advance(31 * 86_400_000);
  await w.poll();
  assert.deepEqual(await readdir(reportsDir(w.root)), [`${second.retro_id}.md`], 'the last report of the repository is preserved even when it is old');
});
