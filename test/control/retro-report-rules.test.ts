import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  retroHasReport,
  retroReportCandidateCounts,
  retroReportSlice,
  retroReportText,
  retroReportsToRemove,
  type RetroReportCandidate,
  type RetroReportFacts,
  type RetroReportWork,
} from '../../src/control/rules/retro-report.js';
import { retroAudiences } from '../../src/control/rules/retro-result.js';

// The Retro report as the Operator reads it: the Markdown with the header, the handed Works, the published and unpublished Candidates, the
// rejected ones and the Factory Candidates by audience, each citing the Works with their dates; and the retention rule that keeps the
// last report of each repository. Pure: no storage, clock or agent.
const work = (patch: Partial<RetroReportWork> = {}): RetroReportWork => ({
  work_id: 'w-1',
  ticket: 'acme/project#1',
  state: 'investigated',
  reference: null,
  admittedAt: '2026-01-02T00:00:00.000Z',
  endedAt: '2026-01-05T00:00:00.000Z',
  ...patch,
});
const candidate = (patch: Partial<RetroReportCandidate> = {}): RetroReportCandidate => ({
  destination: 'factory',
  audience: 'operator',
  category: 'tool-economy',
  title: 'A ferramenta certa',
  text: 'O Builder gastou chamadas repetindo a leitura.',
  works: [{ work_id: 'w-1', ticket: 'acme/project#1', moment: 'Correção c-1' }],
  publication: null,
  ...patch,
});
const facts = (patch: Partial<RetroReportFacts> = {}): RetroReportFacts => ({
  retro_id: '0b9c6a52-3d3e-4c8f-9a51-000000000001',
  repository: 'acme/project',
  date: '2026-01-10T10:00:00.000Z',
  completedAt: '2026-01-10T10:05:00.000Z',
  release: 'release-under-test',
  works: [work()],
  candidates: [],
  rejected: [],
  ...patch,
});

test('the report has the five parts: header with the release, Works, published, unpublished with reason, and Factory Candidates by audience', () => {
  const reference = 'a'.repeat(40);
  const text = retroReportText(
    facts({
      works: [
        work(),
        work({ work_id: 'w-2', ticket: 'acme/project#2', state: 'addressed', reference }),
        work({ work_id: 'w-3', ticket: 'acme/project#3', state: 'not-reached' }),
      ],
      candidates: [
        candidate({
          destination: 'repository',
          audience: null,
          category: 'automated-check',
          title: 'Um check para o total',
          text: 'O mesmo erro voltou duas vezes.',
          publication: { state: 'published', issue: { url: 'https://github.com/acme/project/issues/9' } },
        }),
        candidate({
          destination: 'repository',
          audience: null,
          title: 'Sobra do teto',
          publication: { state: 'not-published', code: 'RETRO_TICKETS_CEILING', reason: 'The Retro already reaches the ceiling of 3 Tickets.' },
        }),
        candidate(),
        candidate({
          audience: 'maintainer',
          category: 'information-access',
          title: 'O índice não traz o histórico',
          text: 'O pedido da fábrica não recebeu o histórico do clone.',
        }),
      ],
      rejected: [
        { position: 4, reason: 'RETRO_CANDIDATE_TOO_LONG', title: 'Longo demais', message: 'Candidate 4 is longer than the 10000 characters.' },
        { position: 5, reason: 'RETRO_CANDIDATE_CONTAINS_SECRET', title: null, message: 'Candidate 5 carries a known secret; its text was withheld.' },
      ],
    }),
  );
  for (const rule of [
    '# Relatório da Retro',
    `- Retro: \`${facts().retro_id}\``,
    '- Repositório: `acme/project`',
    `- Data: ${facts().date}`,
    `- Concluída em: ${facts().completedAt}`,
    '- Release: release-under-test',
    '## Works da Retro',
    'acme/project#1 — `investigated`',
    `acme/project#2 — \`addressed\` — \`${reference}\``,
    'acme/project#3 — `not-reached`',
    '## Candidatos publicados',
    '[Um check para o total](https://github.com/acme/project/issues/9)',
    '## Candidatos não publicados',
    'Sobra do teto — `RETRO_TICKETS_CEILING` — The Retro already reaches the ceiling of 3 Tickets. — O Builder gastou chamadas repetindo a leitura.',
    'Longo demais — `RETRO_CANDIDATE_TOO_LONG`',
    'Candidato 5 — `RETRO_CANDIDATE_CONTAINS_SECRET`',
    '## Candidatos da fábrica',
    ...retroAudiences.flatMap(audience => [`### ${audience}`]),
    '**A ferramenta certa** — `tool-economy`',
    '**O índice não traz o histórico** — `information-access`',
    'acme/project#1 (admitido em 2026-01-02T00:00:00.000Z; encerrado em 2026-01-05T00:00:00.000Z) — Correção c-1',
  ])
    assert.ok(text.includes(rule), rule);
  const operatorAt = text.indexOf('### operator');
  const maintainerAt = text.indexOf('### maintainer');
  const toolAt = text.indexOf('**A ferramenta certa**');
  const informationAt = text.indexOf('**O índice não traz o histórico**');
  assert.ok(operatorAt < toolAt && toolAt < maintainerAt && maintainerAt < informationAt, 'the Factory Candidates are grouped by audience');
});

test('an empty report keeps the five parts, and a null release says it was not recorded', () => {
  const text = retroReportText(facts({ works: [], candidates: [], rejected: [], release: null, completedAt: null }));
  for (const heading of [
    '## Works da Retro',
    '## Candidatos publicados',
    '## Candidatos não publicados',
    '## Candidatos da fábrica',
    '### operator',
    '### maintainer',
  ])
    assert.ok(text.includes(heading), heading);
  assert.match(text, /- Release: não registrada/);
  assert.ok(!text.includes('- Concluída em:'), 'a date equal to the Retro date is not repeated');
  assert.ok(text.includes('- nenhum'));
});

test('no path of the Host reaches the report, whatever the Candidate or the reference carries', () => {
  const text = retroReportText(
    facts({
      works: [work({ reference: '/workspace/checkout/src/x.ts' })],
      candidates: [
        candidate({
          title: 'O log em /home/builder/out.txt',
          text: 'O índice /repos/index/a.md confundiu o agente.',
          works: [{ work_id: 'w-1', ticket: 'acme/project#1', moment: 'o log /var/tmp/a.log' }],
        }),
      ],
    }),
  );
  assert.doesNotMatch(text, /\/workspace|\/home\/builder|\/repos|\/var\/tmp/);
  assert.ok(text.includes('<path>'));
});

test('the Candidate counts follow the report sections: published, and not published plus the rejected ones', () => {
  const counted = retroReportCandidateCounts(
    facts({
      candidates: [
        candidate({
          destination: 'repository',
          audience: null,
          publication: { state: 'published', issue: { url: 'https://github.com/acme/project/issues/9' } },
        }),
        candidate({ destination: 'repository', audience: null, publication: { state: 'not-published', code: 'RETRO_TICKETS_CEILING', reason: 'Teto.' } }),
        candidate({ destination: 'repository', audience: null, publication: { state: 'pending' } }),
        candidate({ destination: 'repository', audience: null, publication: null }),
        candidate({ destination: 'factory', audience: 'operator', publication: null }),
      ],
      rejected: [
        { position: 6, reason: 'RETRO_CANDIDATE_TOO_LONG', title: 'Longo', message: 'Longo demais.' },
        { position: 7, reason: 'RETRO_CANDIDATE_CONTAINS_SECRET', title: null, message: 'Segredo retido.' },
      ],
    }),
  );
  assert.deepEqual(counted, { published: 1, unpublished: 5 }, 'a Factory Candidate is neither; rejected ones are not published');
  const text = retroReportText(
    facts({
      candidates: [
        candidate({
          destination: 'repository',
          audience: null,
          publication: { state: 'published', issue: { url: 'https://github.com/acme/project/issues/9' } },
        }),
        candidate({ destination: 'repository', audience: null, publication: null }),
      ],
      rejected: [{ position: 3, reason: 'RETRO_CANDIDATE_TOO_LONG', title: 'Longo', message: 'Longo demais.' }],
    }),
  );
  const publishedSection = text.split('## Candidatos publicados\n\n')[1]!.split('\n## ')[0]!;
  const unpublishedSection = text.split('## Candidatos não publicados\n\n')[1]!.split('\n## ')[0]!;
  assert.equal(publishedSection.split('\n').filter(line => line.startsWith('- ')).length, 1, 'one published line');
  assert.equal(unpublishedSection.split('\n').filter(line => line.startsWith('- ')).length, 2, 'the unpublished and the rejected');
});

test('a Retro leaves a report only when it launched the Retrospector and completed', () => {
  assert.equal(retroHasReport({ state: 'completed', works: [work()] }), true);
  assert.equal(retroHasReport({ state: 'completed', works: [] }), false, 'completed without investigation has no report');
  assert.equal(retroHasReport({ state: 'failed', works: [work()] }), false, 'a failed Retro has no report');
  assert.equal(retroHasReport({ state: 'investigating', works: [work()] }), false);
  assert.equal(retroHasReport({ state: 'publishing', works: [work()] }), false);
});

test('the retention removes old reports and preserves the last report of each repository, even when it is old', () => {
  const day = 86_400_000;
  const at = (days: number) => day * days;
  const records = [
    { retro_id: 'r-1', repository: 'acme/project', sequence: 1, atMs: at(1) },
    { retro_id: 'r-2', repository: 'acme/project', sequence: 2, atMs: at(2) },
    { retro_id: 'r-3', repository: 'acme/project', sequence: 3, atMs: at(3) },
    { retro_id: 'r-4', repository: 'acme/other', sequence: 4, atMs: at(1) },
    { retro_id: 'r-5', repository: 'acme/other', sequence: 5, atMs: at(50) },
  ];
  assert.deepEqual(retroReportsToRemove(records, { days: 30, nowMs: at(40) }), ['r-1', 'r-2', 'r-4'], 'r-3 and r-5 are the last of their repositories');
  assert.deepEqual(
    retroReportsToRemove(records, { days: 30, nowMs: at(31) }),
    ['r-1', 'r-4'],
    'only what passed the retention and is not the last of its repository leaves',
  );
  assert.deepEqual(retroReportsToRemove(records, { days: 30, nowMs: at(30) }), [], 'the retention boundary itself is still kept');
  assert.deepEqual(
    retroReportsToRemove([{ retro_id: 'r-x', repository: 'acme/project', sequence: 1, atMs: Number.NaN }], { days: 1, nowMs: at(999) }),
    [],
    'a report without a readable instant is kept',
  );
});

test('a report that fits the budget is one page with no next page', () => {
  assert.deepEqual(retroReportSlice('# Relatório\n- linha\n', 0, 1000), { text: '# Relatório\n- linha\n', offset: 0, length: 20, nextOffset: null });
});

test('a report larger than the budget comes in pages that end after a whole line, fit the encoded budget and give back the report', () => {
  const report = Array.from({ length: 50 }, (_, index) => `- linha ${index} com "aspas" e ção\n`).join('');
  const pages: string[] = [];
  let offset: number | null = 0;
  while (offset !== null) {
    const page = retroReportSlice(report, offset, 200);
    assert.ok(Buffer.byteLength(JSON.stringify(page.text)) <= 200, 'the encoded page fits the budget');
    assert.ok(page.nextOffset === null || page.text.endsWith('\n'), 'a page that goes on ends after a whole line');
    pages.push(page.text);
    offset = page.nextOffset;
  }
  assert.ok(pages.length > 1);
  assert.equal(pages.join(''), report);
});

test('a line longer than the budget is cut at the budget without splitting a character', () => {
  const report = '😀'.repeat(100);
  const page = retroReportSlice(report, 0, 41);
  assert.ok(Buffer.byteLength(JSON.stringify(page.text)) <= 41);
  assert.equal(page.text.length % 2, 0, 'no surrogate pair is split');
  assert.equal(page.nextOffset, page.text.length);
  assert.deepEqual(retroReportSlice(report, report.length + 10, 41), { text: '', offset: report.length, length: report.length, nextOffset: null });
});
