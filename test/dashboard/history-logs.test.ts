import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ControlStatus, HistoryView, LogPageView, LogsView } from '../../src/control/index.js';
import { html } from '../../src/dashboard/html.js';
import { page } from '../../src/dashboard/page.js';
import { routes } from '../../src/dashboard/routes.js';
import type { Envelope } from '../../src/protocol/index.js';

/** Renders the screen routed at `url`, answering its one query with `answer`; returns the HTML and the query it sent. */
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
        return { protocol_version: 1, controller_run_id: 'run-1', message_id: 'm', reply_to: 'r', kind, payload: answer as Envelope['payload'] };
      },
    }),
  );
  return { text, sent, screen: route.screen };
}

const history: HistoryView = {
  kind: 'history',
  work_id: 'work-7',
  filter: { execution: 'exec-1', role: 'builder' },
  page: { cursor: 50, limit: 50, returned: 2, filtered: 180, total: 190, nextCursor: 52, fitted: false },
  entries: [
    {
      sequence: 50,
      role: 'builder',
      executionId: 'exec-1',
      links: { executionId: 'exec-1' },
      entry: { at: '2026-11-29T10:00:00Z', event: 'execution-started', executionId: 'exec-1', origin: 'controller-dispatch', detail: 'started' },
    },
    { sequence: 51, role: null, executionId: null, links: {}, entry: { at: '2026-11-29T10:05:00Z', event: 'admitted', origin: 'github-polling', sequence: 0 } },
  ] as unknown as HistoryView['entries'],
  limitations: ['History is the append-only record.'],
};

test('the history screen queries one page of a Work and shows its entries, filters and cursor pages', async () => {
  const { text, sent, screen } = await render('/works/work-7/history?execution=exec-1&role=builder&cursor=50', history);
  assert.deepEqual(sent, [{ kind: 'history', work_id: 'work-7', execution: 'exec-1', role: 'builder', cursor: 50 }]);
  assert.equal(screen.refresh, 'off');
  for (const shown of ['execution-started', 'controller-dispatch', 'admitted', 'History is the append-only record.', 'exec-1'])
    assert.ok(text.includes(shown), shown);
  const href = (query: string) => `href="/works/work-7/history${query.replaceAll('&', '&amp;')}"`;
  assert.ok(text.includes(href('?execution=exec-1&role=standards')), 'another role, keeping the Execution');
  assert.ok(text.includes(href('?execution=exec-1')), 'every role');
  assert.ok(text.includes(href('?role=builder')), 'every Execution');
  assert.ok(text.includes(href('?execution=exec-1&role=builder&cursor=52')), 'the next page keeps the filters');
  assert.ok(text.includes(href('?execution=exec-1&role=builder&cursor=130')) && text.includes('ir para o fim'), 'the last page');
  assert.ok(text.includes(href('?execution=exec-1&role=builder')), 'the first page');
});

const capture = (id: string, state: LogsView['captures'][number]['state'], format: 'text' | 'raw' = 'text'): LogsView['captures'][number] => ({
  capture: id,
  executionId: 'exec-1',
  invocationId: `invocation-${id}`,
  role: 'standards',
  callId: `call-${id}`,
  environment: 'env-1',
  boot: 'boot-1',
  format,
  state,
});
const logs: LogsView = {
  kind: 'logs',
  work_id: 'work-7',
  filter: { execution: 'exec-1', role: null },
  listing: { state: 'complete', code: null, nextStep: null, preservedEvidence: 0 },
  page: { after: 'cap-0', limit: 50, returned: 2, next: 'cap-2', fitted: false },
  captures: [capture('cap-1', 'complete'), capture('cap-2', 'partial', 'raw')],
  limitations: ['A listing that is not complete never proves absence.'],
};

test('the logs screen lists the captures of a page, links each to its reading and pages by capture', async () => {
  const { text, sent, screen } = await render('/works/work-7/logs?execution=exec-1&after=cap-0', logs);
  assert.deepEqual(sent, [{ kind: 'logs', work_id: 'work-7', execution: 'exec-1', after: 'cap-0' }]);
  assert.equal(screen.refresh, 'off');
  for (const shown of ['invocation-cap-1', 'call-cap-2', 'env-1', 'boot-1', 'standards', 'A listing that is not complete never proves absence.'])
    assert.ok(text.includes(shown), shown);
  assert.ok(text.includes('href="/works/work-7/logs/cap-1"'), 'a capture links to its reading');
  assert.ok(text.includes('href="/works/work-7/logs?execution=exec-1&amp;after=cap-2"'), 'the next page keeps the filter');
  assert.ok(text.includes('href="/works/work-7/logs?execution=exec-1&amp;role=spec"'), 'a role filter');
  assert.ok(text.includes('href="/works/work-7/logs?execution=exec-1"'), 'the first page');
  assert.ok(text.includes('bytes nunca exibidos'), 'a raw capture is marked as never displayed');
  assert.ok(!text.includes('não prova'), 'a complete listing carries no warning');
});

for (const url of ['/works/%E0%A4%A', '/works/%E0%A4%A/history', '/works/%E0%A4%A/logs', '/works/%E0%A4%A/logs/%ZZ', '/works/%E0%A4%A/usage'])
  test(`${url}, malformed, asks the controller for the Work as written and shows its answer`, async () => {
    const { text, sent } = await render(url, { kind: 'work-not-found', work_id: '%E0%A4%A', nextStep: 'use `factory list`' });
    assert.equal((sent[0] as { work_id?: string }).work_id, '%E0%A4%A');
    assert.ok(text.includes('use `factory list`'), text);
  });

for (const [state, label] of [
  ['complete', 'íntegra'],
  ['truncated', 'exibição truncada, íntegra disponível'],
  ['partial', 'captura incompleta'],
  ['removed', 'removida pela retenção'],
  ['expired', 'expirada'],
  ['absent', 'ausente'],
  ['unknown', 'estado não estabelecido (não prova ausência)'],
] as const)
  test(`a ${state} capture is listed as ${label}`, async () => {
    const { text } = await render('/works/work-7/logs', { ...logs, captures: [capture('cap-1', state)] });
    assert.ok(text.includes(`<td>${label}</td>`), text);
  });

for (const state of ['incomplete', 'unavailable'] as const)
  test(`an ${state} listing warns that it does not prove what is missing`, async () => {
    const listing = { state, code: 'RECORDS_LISTING_INCOMPLETE', nextStep: 'Inspect the Records directory.' };
    const { text } = await render('/works/work-7/logs', { ...logs, listing, captures: [] });
    for (const shown of ['não prova o que falta', 'RECORDS_LISTING_INCOMPLETE', 'Inspect the Records directory.']) assert.ok(text.includes(shown), shown);
  });

const reading: LogPageView = {
  kind: 'log',
  work_id: 'work-7',
  capture: 'cap-1',
  state: 'truncated',
  code: null,
  text: 'npm test\n<b>ok</b>',
  offset: 16384,
  nextOffset: 32768,
  bytes: 100000,
  nextStep: 'Part of the output; read on with `--offset 32768`.',
  trust: 'untrusted-captured-output',
};

test('a capture reading shows one byte page as untrusted tool output and pages by offset to the end', async () => {
  const { text, sent, screen } = await render('/works/work-7/logs/cap-1?offset=16384', reading);
  assert.deepEqual(sent, [{ kind: 'log', work_id: 'work-7', capture: 'cap-1', offset: 16384 }]);
  assert.equal(screen.refresh, 'off');
  assert.ok(text.includes('npm test\n&lt;b&gt;ok&lt;/b&gt;'), 'the text, escaped');
  for (const shown of ['não confiável', 'untrusted-captured-output', 'exibição truncada, íntegra disponível', 'read on with', '100000'])
    assert.ok(text.includes(shown), shown);
  assert.ok(text.includes('href="/works/work-7/logs/cap-1?offset=32768"'), 'the next page');
  assert.ok(text.includes('href="/works/work-7/logs/cap-1?offset=83616"') && text.includes('ir para o fim'), 'the last page');
  assert.ok(text.includes('href="/works/work-7/logs/cap-1"'), 'the first page');
});

test('a raw capture reading never shows bytes', async () => {
  const raw = {
    ...reading,
    state: 'complete',
    code: 'RAW_CAPTURE_NOT_DISPLAYED',
    text: null,
    offset: 0,
    nextOffset: null,
    bytes: null,
    nextStep: 'Never displayed.',
  };
  const { text } = await render('/works/work-7/logs/cap-1', raw);
  assert.ok(text.includes('RAW_CAPTURE_NOT_DISPLAYED') && text.includes('Never displayed.'));
  assert.ok(!text.includes('<pre'));
});

for (const [state, code, label] of [
  ['partial', 'CAPTURE_INCOMPLETE', 'captura incompleta'],
  ['removed', 'CAPTURE_REMOVED_BY_EXPLICIT_CLEANUP', 'removida pela retenção'],
  ['expired', 'CAPTURE_EXPIRED_BY_RETENTION', 'expirada'],
  ['absent', 'CAPTURE_NOT_FOUND', 'ausente'],
] as const)
  test(`a ${state} capture reads as ${label} with its code`, async () => {
    const { text } = await render('/works/work-7/logs/cap-1', { ...reading, state, code, text: null, nextOffset: null });
    assert.ok(text.includes(`<b>${label}</b>`) && text.includes(code));
  });

// Closed vocabularies the screens translate (covered by the case tables above), so a walk leaves them as they are.
const vocabularies = new Set(['kind', 'state', 'format']);
/** The view with every other string and number leaf replaced by `leaf`; `skip` names keys left out entirely. */
function walk(value: unknown, leaf: (value: string | number) => string | number, skip: Set<string> = new Set(), key = ''): unknown {
  if (Array.isArray(value)) return value.map(item => walk(item, leaf, skip, key));
  if (value && typeof value === 'object')
    return Object.fromEntries(Object.entries(value).flatMap(([name, item]) => (skip.has(name) ? [] : [[name, walk(item, leaf, skip, name)]])));
  return (typeof value === 'string' && !vocabularies.has(key)) || typeof value === 'number' ? leaf(value) : value;
}

const screens = [
  // `links` repeats the entry's own identities (executionId, questionId...), which the entry's detail already shows.
  { url: '/works/work-7/history', view: history, omitted: new Set(['links']) },
  {
    url: '/works/work-7/logs',
    view: { ...logs, listing: { state: 'incomplete', code: 'C', nextStep: 'N', preservedEvidence: 3 } },
    omitted: new Set<string>(),
  },
  { url: '/works/work-7/logs/cap-1', view: reading, omitted: new Set<string>() },
];

for (const { url, view } of screens)
  test(`${url} never lets a hostile text out unescaped`, async () => {
    const hostile = `<script>alert("x")</script>&'`;
    const { text } = await render(
      url,
      walk(view, leaf => (typeof leaf === 'string' ? hostile : leaf)),
    );
    assert.ok(!text.includes('<script>') && !text.includes(`"x"`), text);
  });

for (const { url, view, omitted } of screens)
  test(`${url} shows every field of its view`, async () => {
    const marks: string[] = [];
    const marked = walk(
      view,
      leaf => {
        const mark = typeof leaf === 'string' ? `m${marks.length}q` : 70001 + marks.length;
        marks.push(String(mark));
        return mark;
      },
      omitted,
    );
    const { text } = await render(url, marked);
    for (const mark of marks) assert.ok(text.includes(mark), `${mark} of ${JSON.stringify(marked)}`);
  });

test('a page whose refresh is off offers to refresh now and to turn it on, keeping its filters and position', () => {
  const observation = {
    state: 'available',
    status: { slots: {}, queues: {}, impediments: {}, questions: {}, delivery: { cleanup: {} } },
    observedAt: new Date(),
  } as const;
  const text = String(
    page({
      title: 'Histórico',
      path: '/works/w/history',
      query: new URLSearchParams('execution=e&cursor=50'),
      refresh: 'off',
      observation: observation as never,
      content: html``,
    }),
  );
  assert.ok(text.includes('href="/works/w/history?execution=e&amp;cursor=50&amp;refresh=off">atualizar agora'));
  assert.ok(text.includes('href="/works/w/history?execution=e&amp;cursor=50&amp;refresh=on">ligar'));
});

test('an answer that is not the view shows its code or the missing Work with the next step', async () => {
  const refused = await render('/works/work-7/history?role=nobody', { code: 'INVALID_QUERY', nextStep: 'Use a known role.' }, 'error');
  assert.ok(refused.text.includes('INVALID_QUERY') && refused.text.includes('Use a known role.'));
  const missing = await render('/works/work-9/logs', { kind: 'work-not-found', work_id: 'work-9', nextStep: 'List the Works.' });
  assert.ok(missing.text.includes('Trabalho não encontrado') && missing.text.includes('List the Works.'));
  const forgotten = await render('/works/work-9/logs/cap-1', { kind: 'work-forgotten', work_id: 'work-9', nextStep: 'Its history was deleted.' });
  assert.ok(forgotten.text.includes('Trabalho esquecido') && !forgotten.text.includes('não encontrado'));
});
