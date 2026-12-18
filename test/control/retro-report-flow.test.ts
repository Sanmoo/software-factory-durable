import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { builderNoteMaxChars } from '../../src/contracts/index.js';
import { createRetroReports, retroReportsDirectoryName, type RetroReports } from '../../src/control/durable/retro-report.js';
import { until } from '../runner/budget.js';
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
  assert.equal(registered.leavesReport, false, 'an investigating Retro leaves no report');
  assert.deepEqual(registered.candidateCounts, { published: 0, unpublished: 0 }, 'no result counted yet');
  await w.settled(registered.retro_id, 'completed');
  const retro = await w.reported(registered.retro_id);
  assert.equal(retro.leavesReport, true, 'the completed Retro with a Retrospector leaves a report');
  assert.deepEqual(retro.candidateCounts, { published: 1, unpublished: 2 }, 'one published; the ceiling and the rejected are not published');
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
    '## Works da Retro',
    '- acme/project#1 — `investigated`',
    '## Candidatos publicados',
    `[Um check para o total](${issueUrl})`,
    '## Candidatos não publicados',
    'Sobra do teto — `RETRO_TICKETS_CEILING` — The Retro already reaches the ceiling of 1 Tickets (retro.tickets); this Candidate was not published. — Este passa do teto de Tickets.',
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
  const listed = (await w.retros()).find(item => item.retro_id === retro.retro_id);
  assert.ok(listed, 'factory retros lists the Retro');
  assert.ok(!('report' in listed), 'factory retros never carries the report: only factory retro <id> reads it');
  assert.ok(
    [...listed.candidates, ...retro.candidates].every(candidate => !('text' in candidate)),
    'the Candidate text is not repeated beside the report',
  );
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
    await w.settled(registered.retro_id, 'completed');
    const retro = await w.reported(registered.retro_id);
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
  const firstId = (await w.firstRetro()).retro_id;
  await w.settled(firstId, 'completed');
  const first = await w.reported(firstId);
  assert.ok(first.report);
  const manual = await w.runRetro();
  await w.settled(manual.retro_id, 'completed');
  const second = await w.reported(manual.retro_id);
  assert.ok(second.report);
  const before = (await readdir(reportsDir(w.root))).sort();
  assert.deepEqual(before, [`${first.retro_id}.md`, `${second.retro_id}.md`].sort());

  w.advance(31 * 86_400_000);
  await w.poll();
  assert.deepEqual(await readdir(reportsDir(w.root)), [`${second.retro_id}.md`], 'the old report is gone and the last one of the repository stays');
  const removed = await w.retro(first.retro_id);
  assert.equal(removed?.report ?? null, null, 'the CLI shows no report after the retention removed it');
  assert.equal(removed?.leavesReport, true, 'the Retro still leaves a report after the retention removed its text');
  const kept = await w.retro(second.retro_id);
  assert.ok(kept?.report, 'the CLI still shows the last report');
  assert.equal(kept?.leavesReport, true, 'the last report of the repository is still there');

  w.advance(31 * 86_400_000);
  await w.poll();
  assert.deepEqual(await readdir(reportsDir(w.root)), [`${second.retro_id}.md`], 'the last report of the repository is preserved even when it is old');
});

test('a report whose store fails once leaves the Retro completed with the failure visible to the Operator, and a later pass stores it', async t => {
  let workId = '';
  let writes = 0;
  let release = () => {};
  const released = new Promise<void>(resolve => (release = resolve));
  const failingOnce = (data: string): RetroReports => {
    const files = createRetroReports(data);
    return {
      ...files,
      async write(retro_id, text) {
        writes += 1;
        if (writes === 1) throw new Error('EIO: the disk refused the write');
        // The retry waits for the test, so the refusal stays observable until it is released.
        await released;
        return files.write(retro_id, text);
      },
    };
  };
  const w = await retroWorld(t, {
    works: [difficult(1)],
    retroReports: failingOnce,
    script: [() => call('concluir_retro', { works: [{ work_id: workId, state: 'investigated' }], candidates: [] })],
  });
  t.after(release);
  workId = w.ids[0]!;
  const retro_id = (await w.firstRetro()).retro_id;
  const completed = await w.settled(retro_id, 'completed');
  assert.equal(completed.state, 'completed', 'the Retro concludes even though its report could not be stored');

  // The completion commit only leaves the report pending: the store runs in the pass that follows it, outside that commit.
  const refused = await until('the refused store to be visible', async () => {
    const found = await w.retro(retro_id);
    if (found?.reportCode) return found;
    if (writes === 0) await w.poll();
    return undefined;
  });
  assert.equal(refused.state, 'completed');
  assert.equal(refused.reportCode, 'RETRO_REPORT_WRITE_FAILED', 'factory retro <id> names the refused store');
  assert.equal(refused.report ?? null, null, 'there is no report yet');
  const last = (await w.status()).retro?.repositories.find(item => item.repository === 'acme/project')?.last;
  assert.equal(last?.retro_id, retro_id);
  assert.equal(last?.reportCode, 'RETRO_REPORT_WRITE_FAILED', 'status names the refused store of the last Retro');

  release();
  const stored = await until('a later pass to store the report', async () => {
    const found = await w.retro(retro_id);
    if (found?.report) return found;
    if (!found?.report && writes >= 2) return undefined;
    await w.poll();
    return undefined;
  });
  assert.equal(writes, 2, 'one refused write, then the retry of a later pass');
  assert.equal(stored.reportCode ?? null, null, 'the stored report clears the failure');
  assert.equal(await readFile(join(reportsDir(w.root), `${retro_id}.md`), 'utf8'), stored.report);
  assert.equal((await w.status()).retro?.repositories[0]?.last?.reportCode ?? null, null);
});
