import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ControlStatus, RetroCandidateView, RetroSummaryView, RetrosView, RetroView, RetroWorkView } from '../../src/control/index.js';
import { routes } from '../../src/dashboard/routes.js';
import type { Envelope } from '../../src/protocol/index.js';
import { hostileView, markedView } from './leaf-walk.js';

/** Renders the screen routed at `url`, answering each query with `answer`; returns the HTML and the queries it sent. */
async function render(url: string, answer: unknown, kind: 'view' | 'error' = 'view') {
  const [path = '/', search = ''] = url.split('?', 2);
  const route = routes.map(({ pattern, screen }) => ({ match: path.match(pattern), screen })).find(candidate => candidate.match);
  assert.ok(route?.match, `a route for ${path}`);
  const sent: Envelope['payload'][] = [];
  const text = String(
    await route.screen.render({
      match: route.match,
      query: new URLSearchParams(search),
      status: {} as ControlStatus,
      inspect: async payload => {
        sent.push(payload);
        return {
          protocol_version: 1,
          controller_run_id: 'run-1',
          message_id: 'm',
          reply_to: 'r',
          kind,
          payload: (typeof answer === 'function' ? (answer as (query: Envelope['payload']) => unknown)(payload) : answer) as Envelope['payload'],
        };
      },
    }),
  );
  return { text, sent, screen: route.screen };
}

const candidate = (extra: Partial<RetroCandidateView> = {}): RetroCandidateView => ({
  destination: 'repository',
  audience: null,
  category: 'information-access',
  title: 'Dizer no AGENTS.md onde estão as decisões de banco',
  text: 'O Builder parou para perguntar o banco.',
  works: [{ work_id: 'w-1', ticket: 'acme/project#3', moment: 'Pergunta respondida' }],
  candidate_id: 'c-1',
  publication: { state: 'published', issue: { repository: 'acme/project', number: 10, url: 'https://github.com/acme/project/issues/10' } },
  ...extra,
});

const retro = (retro_id: string, sequence: number, extra: Partial<RetroSummaryView> = {}): RetroSummaryView => ({
  retro_id,
  repository: 'acme/project',
  registeredAt: '2026-12-10T09:00:00.000Z',
  sequence,
  state: 'completed',
  code: null,
  publishingHold: null,
  works: [],
  candidates: [],
  rejectedCandidates: [],
  passed: 0,
  startedAt: '2026-12-10T09:01:00.000Z',
  endedAt: '2026-12-10T09:05:00.000Z',
  costUsd: null,
  leavesReport: false,
  candidateCounts: { published: 0, unpublished: 0 },
  report: null,
  reportPage: null,
  ...extra,
});

const list = (retros: RetroSummaryView[], nextStep = 'Nenhuma Retro registrada ainda.'): RetrosView => ({
  kind: 'retros',
  scope: 'installation',
  retros,
  nextStep,
});

/** The Retro rows of the list, in the order the page shows them. */
const rows = (text: string) => (text.split('<tbody>')[1] ?? '').split('</tbody>')[0]!.split('<tr>').slice(1);

test('the Retros list shows each Retro from the newest to the oldest with the repository, when it ran, the state, the failure code and the Candidate counts, and links to its page', async () => {
  const newest = retro('00000000-0000-4000-8000-000000000002', 2, {
    repository: 'acme/project',
    startedAt: '2026-12-12T10:00:00.000Z',
    candidates: [
      candidate({ candidate_id: 'c-1' }),
      candidate({ candidate_id: 'c-2', publication: { state: 'not-published', code: 'RETRO_TICKETS_CEILING', reason: 'O teto de Tickets.' } }),
      candidate({ candidate_id: 'c-3', destination: 'factory', audience: 'operator', publication: null }),
    ],
    rejectedCandidates: [{ position: 4, reason: 'RETRO_CANDIDATE_TOO_LONG', title: 'Grande', message: 'Longo demais.' }],
    candidateCounts: { published: 1, unpublished: 2 },
  });
  const oldest = retro('00000000-0000-4000-8000-000000000001', 1, {
    repository: 'acme/other',
    state: 'failed',
    code: 'RETRO_RESULT_NOT_RECORDED',
    startedAt: '2026-12-05T08:00:00.000Z',
  });
  const { text, sent } = await render('/retros', list([oldest, newest]));
  assert.deepEqual(sent, [{ kind: 'retros' }]);
  const shown = rows(text);
  assert.equal(shown.length, 2);
  assert.ok(shown[0]!.includes('acme/project') && shown[1]!.includes('acme/other'), 'the newest first');
  for (const part of [
    'href="/retros/00000000-0000-4000-8000-000000000002"',
    'acme/project',
    '2026-12-12T10:00:00.000Z',
    'completed',
    'Concluída',
    'publicados <b>1</b>',
    'não publicados <b>2</b>',
  ])
    assert.ok(shown[0]!.includes(part), part);
  assert.ok(!shown[0]!.includes('RETRO_TICKETS_CEILING'), 'the failure code is the Retro code, not a Candidate publication code');
  for (const part of ['href="/retros/00000000-0000-4000-8000-000000000001"', 'acme/other', '2026-12-05T08:00:00.000Z', 'failed', 'RETRO_RESULT_NOT_RECORDED'])
    assert.ok(shown[1]!.includes(part), part);
  assert.ok(shown[1]!.includes('publicados <b>0</b>') && shown[1]!.includes('não publicados <b>0</b>'));
  assert.ok(!/<form|action=|<script/i.test(text), 'no form, action or script');
});

test('an installation with no Retro shows the controller next step instead of an empty table', async () => {
  const { text } = await render('/retros', list([], 'No Retro was registered yet: `factory retro run <owner/repo>` queues one now.'));
  assert.ok(!text.includes('<table'), text);
  assert.ok(text.includes('factory retro run'), text);
});

test('a query the controller refuses shows its code and next step', async () => {
  const { text } = await render('/retros', { code: 'DIAGNOSTIC_UNAVAILABLE', nextStep: 'Retry the query.' }, 'error');
  assert.ok(text.includes('DIAGNOSTIC_UNAVAILABLE') && text.includes('Retry the query.'), text);
});

test('no text of the Retros list reaches the page unescaped', async () => {
  const view = list([
    retro('00000000-0000-4000-8000-000000000002', 2, {
      candidates: [candidate()],
      rejectedCandidates: [{ position: 1, reason: 'RETRO_CANDIDATE_TOO_LONG', title: 'T', message: 'M' }],
    }),
  ]);
  const { text } = await render('/retros', hostileView(view, new Set(['kind', 'scope', 'state', 'destination', 'audience', 'category'])));
  assert.ok(!text.includes('<script>') && !/<script/i.test(text), text);
});

const work = (work_id: string, extra: Partial<RetroWorkView> = {}): RetroWorkView => ({
  work_id,
  ticket: 'acme/project#3',
  signals: ['question'],
  costUsd: 1.5,
  state: 'investigated',
  reference: null,
  admittedAt: '2026-12-09T10:00:00.000Z',
  endedAt: '2026-12-09T12:00:00.000Z',
  ...extra,
});

const report = '# Relatório da Retro\n\n- Retro: `00000000-0000-4000-8000-000000000002`\n\n## Works entregues\n\n- acme/project#3 — `investigated`\n';

const detail = (extra: Partial<RetroSummaryView> = {}, id = '00000000-0000-4000-8000-000000000002'): Extract<RetroView, { kind: 'retro' }> => ({
  kind: 'retro',
  retro: retro(id, 2, {
    works: [work('w-1')],
    report,
    leavesReport: true,
    reportPage: { offset: 0, length: report.length, nextOffset: null },
    ...extra,
  }),
});

test('the page of a completed Retro with a Retrospector shows the state and the whole report as text', async () => {
  const shown = detail();
  const { text, sent, screen } = await render('/retros/00000000-0000-4000-8000-000000000002', shown);
  assert.deepEqual(sent, [{ kind: 'retro', retro_id: '00000000-0000-4000-8000-000000000002' }]);
  assert.equal(screen.refresh, 'off');
  for (const part of ['acme/project', 'completed', 'Concluída', 'Relatório da Retro', `<pre>${report}</pre>`, 'publicados <b>0</b>'])
    assert.ok(text.includes(part), part);
  assert.ok(!/<form|action=/i.test(text) && !/<script/i.test(text), 'no form, action or script');
});

test('a report with markup in it is shown as text, never interpreted', async () => {
  const hostile = '# Relatório\n\n<script>alert("x")</script> & <b>forte</b>\n';
  const { text } = await render('/retros/00000000-0000-4000-8000-000000000002', detail({ report: hostile }));
  assert.ok(text.includes('<pre># Relatório\n\n&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &amp; &lt;b&gt;forte&lt;/b&gt;\n</pre>'), text);
  assert.ok(!/<script/i.test(text));
});

test('the page reads the whole report in pages and joins them in order as text', async () => {
  const pages = [
    { text: '# Relatório da Retro\n\n', offset: 0, nextOffset: 21 },
    { text: '## Works da Retro\n\n', offset: 21, nextOffset: 41 },
    { text: '## Candidatos publicados\n\n- nenhum\n', offset: 41, nextOffset: null },
  ];
  const whole = pages.map(page => page.text).join('');
  const answer = (query: Envelope['payload']) => {
    const offset = (query as { reportOffset?: number }).reportOffset ?? 0;
    const page = pages.find(item => item.offset === offset);
    assert.ok(page, `a página do relatório em ${offset}`);
    return detail({
      report: page.text,
      reportPage: { offset: page.offset, length: whole.length, nextOffset: page.nextOffset },
    });
  };
  const { text, sent } = await render('/retros/00000000-0000-4000-8000-000000000002', answer);
  assert.deepEqual(sent, [
    { kind: 'retro', retro_id: '00000000-0000-4000-8000-000000000002' },
    { kind: 'retro', retro_id: '00000000-0000-4000-8000-000000000002', reportOffset: 21 },
    { kind: 'retro', retro_id: '00000000-0000-4000-8000-000000000002', reportOffset: 41 },
  ]);
  assert.ok(text.includes(`<pre>${whole}</pre>`), 'the whole report is shown as text');
});

test('a later report page the controller answers differently shows that answer, without half a report', async () => {
  const first = detail({ report: '# Relatório\n', reportPage: { offset: 0, length: 40, nextOffset: 13 } });
  const answer = (query: Envelope['payload']) =>
    (query as { reportOffset?: number }).reportOffset === undefined
      ? first
      : { kind: 'retro-not-found', retro_id: '00000000-0000-4000-8000-000000000002', nextStep: 'No Retro with this identity.' };
  const { text } = await render('/retros/00000000-0000-4000-8000-000000000002', answer);
  assert.ok(text.includes('No Retro with this identity.'), text);
  assert.ok(!text.includes('<pre>'), 'no partial report is shown when a page could not be read');
});

test('the Candidate counts come from the Retro view, even when the bounded detail omits Candidates', async () => {
  const view = {
    ...detail({ candidates: [candidate()], candidateCounts: { published: 2, unpublished: 5 } }),
    omitted: { candidates: 4, rejectedCandidates: 1 },
  };
  const { text } = await render('/retros/00000000-0000-4000-8000-000000000002', view);
  assert.ok(text.includes('publicados <b>2</b> · não publicados <b>5</b>'), text);
});

test('a Retro completed without investigation, or one that failed, shows the state and the code without a report', async () => {
  const completed = await render('/retros/00000000-0000-4000-8000-000000000002', detail({ works: [], report: null, leavesReport: false }));
  for (const part of ['completed', 'Concluída', 'Código</dt>']) assert.ok(completed.text.includes(part), part);
  assert.ok(!completed.text.includes('<pre') && !completed.text.includes('Relatório'), 'no report is shown');
  const failed = await render(
    '/retros/00000000-0000-4000-8000-000000000002',
    detail({
      state: 'failed',
      code: 'RETRO_RESULT_NOT_RECORDED',
      works: [work('w-1')],
      report: null,
      leavesReport: false,
      endedAt: '2026-12-10T09:05:00.000Z',
    }),
  );
  for (const part of ['failed', 'Falhou', 'RETRO_RESULT_NOT_RECORDED']) assert.ok(failed.text.includes(part), part);
  assert.ok(!failed.text.includes('<pre') && !failed.text.includes('Relatório'), 'no report is shown');
});

test('a report the Retro leaves whose text is gone, as the retention removes it, shows as not available, with no error', async () => {
  const { text } = await render('/retros/00000000-0000-4000-8000-000000000002', detail({ report: null }));
  assert.ok(text.includes('Relatório não disponível'), text);
  assert.ok(!text.includes('retenção'), 'the note names no cause the view cannot establish');
  assert.ok(!text.includes('<pre') && !text.includes('class="note bad"'), 'no report and no error');
});

test('the page follows the report fact of the controller view, not the state and the Works', async () => {
  const leaves = await render('/retros/00000000-0000-4000-8000-000000000002', detail({ report: null, leavesReport: false }));
  assert.ok(!leaves.text.includes('Relatório') && !leaves.text.includes('<pre'), 'a Retro the view says leaves no report shows none');
  const gone = await render('/retros/00000000-0000-4000-8000-000000000002', detail({ report: null, leavesReport: true }));
  assert.ok(gone.text.includes('Relatório não disponível'), gone.text);
});

test('a Retro the controller does not have shows its answer and next step, and a refused query its code', async () => {
  const missing = await render('/retros/00000000-0000-4000-8000-000000000009', {
    kind: 'retro-not-found',
    retro_id: '00000000-0000-4000-8000-000000000009',
    nextStep: 'No Retro with this identity; list them with `factory retros`.',
  });
  assert.ok(missing.text.includes('não encontrada') && missing.text.includes('factory retros'), missing.text);
  const refused = await render('/retros/%E0%A4%A', { code: 'INVALID_QUERY', nextStep: 'Fix the query arguments.' }, 'error');
  assert.equal((refused.sent[0] as { retro_id?: string }).retro_id, '%E0%A4%A', 'the id is asked for as written');
  assert.ok(refused.text.includes('INVALID_QUERY') && refused.text.includes('Fix the query arguments.'), refused.text);
});

test('no text of a Retro view reaches its page unescaped', async () => {
  const view = detail({
    code: 'C',
    candidates: [candidate()],
    rejectedCandidates: [{ position: 1, reason: 'RETRO_CANDIDATE_TOO_LONG', title: 'T', message: 'M' }],
  });
  const { text } = await render('/retros/00000000-0000-4000-8000-000000000002', view);
  assert.ok(!text.includes('<script>') && !/<script/i.test(text), text);
});

test('every field of the Retro view appears on its page or in its full data', async () => {
  const view = detail({
    code: null,
    candidates: [candidate(), candidate({ candidate_id: 'c-2', destination: 'factory', audience: 'operator', publication: null })],
    rejectedCandidates: [{ position: 2, reason: 'RETRO_CANDIDATE_TOO_LONG', title: 'Grande', message: 'Longo demais.' }],
  });
  const shown = hostileView(view.retro, new Set(['destination', 'audience', 'category', 'state', 'reason']));
  // The hostile walk proves every leaf rendered through full data still goes through the escaping template.
  const hostileRendered = await render('/retros/00000000-0000-4000-8000-000000000002', { kind: 'retro', retro: shown });
  assert.ok(!/<script/i.test(hostileRendered.text));
  const { view: marked, markers } = markedView(view.retro, new Set(['destination', 'audience', 'category', 'state', 'reason']));
  const { text } = await render('/retros/00000000-0000-4000-8000-000000000002', { kind: 'retro', retro: marked });
  const missing = [...markers].filter(([marker]) => !text.includes(marker)).map(([, path]) => path);
  assert.deepEqual(missing, []);
});
