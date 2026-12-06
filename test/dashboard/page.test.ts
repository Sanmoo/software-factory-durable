import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ControlStatus } from '../../src/control/index.js';
import { html } from '../../src/dashboard/html.js';
import { page } from '../../src/dashboard/page.js';

test('the html template escapes every interpolation and keeps nested Html as it is', () => {
  const hostile = `<script>alert("x")</script> & 'y'`;
  const fragment = html`<b>${hostile}</b>`;
  assert.equal(String(fragment), '<b>&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &amp; &#39;y&#39;</b>');
  assert.equal(String(html`<p>${fragment}${[html`<i>${1}</i>`, html`<i>${'<'}</i>`]}${null}${undefined}${false}</p>`), `<p>${fragment}<i>1</i><i>&lt;</i></p>`);
});

const status = {
  controller_run_id: 'run-1',
  paused: false,
  dispatch: 'open',
  dispatchReason: null,
  slots: {
    capacity: 3,
    held: 2,
    adapters: [
      { adapter: 'gondolin', capacity: 2, held: 1 },
      { adapter: 'lambda', capacity: 1, held: 1 },
    ],
  },
  queues: { normal: 5, repair: 1 },
  impediments: { works: 10, codes: { RECOVERY_BLOCKED: 4, QUESTION_PENDING: 6 } },
  questions: { open: 6, answered: 0, unpublished: 0 },
  delivery: { delivered: 0, cleanup: { waiting: 0, pending: 7, complete: 0 } },
} as unknown as ControlStatus;
const observedAt = new Date('2026-11-29T12:34:56Z');

test('the global strip shows dispatch, the Slots of the installation and of each adapter, queues, the impediments that are not Questions, open Questions, pending cleanup and the observation instant', () => {
  const text = String(page({ title: 'Trabalhos', path: '/', refresh: 'on', observation: { state: 'available', status, observedAt }, content: html`` }));
  for (const shown of [
    'despacho aberto',
    'Slots <b>2/3</b>',
    'gondolin <b>1/2</b>',
    'lambda <b>1/1</b>',
    '<b>5</b> normal',
    '<b>1</b> reparo',
    'Bloqueios <b>4</b>',
    'Perguntas abertas <b>6</b>',
    'Cleanup pendente <b>7</b>',
    '2026-11-29 12:34:56',
    'href="/usage"',
    'href="/style.css"',
  ])
    assert.ok(text.includes(shown), shown);
  assert.ok(text.includes('<meta http-equiv="refresh" content="10" />'));
  assert.ok(text.includes('href="/?refresh=off"'), 'the automatic refresh can be paused');
  assert.ok(!/<script/i.test(text));
});

test('a closed dispatch shows the reason the controller gives', () => {
  const closed = { ...status, dispatch: 'closed', dispatchReason: 'RECONCILIATION_REQUIRED' } as ControlStatus;
  const text = String(page({ title: 'Trabalhos', path: '/', refresh: 'on', observation: { state: 'available', status: closed, observedAt }, content: html`` }));
  assert.ok(text.includes('despacho fechado') && text.includes('RECONCILIATION_REQUIRED'), text);
});

test('a paused dispatch and a paused refresh are shown as such', () => {
  const paused = { ...status, paused: true, dispatch: 'closed' } as ControlStatus;
  const text = String(
    page({ title: 'Trabalhos', path: '/', refresh: 'off', observation: { state: 'available', status: paused, observedAt }, content: html`` }),
  );
  assert.ok(text.includes('pausado'));
  assert.ok(!text.includes('http-equiv="refresh"'));
  assert.ok(text.includes('href="/"') && text.includes('atualizar agora'), 'a paused refresh offers to refresh now and to turn it back on');
});

test('with no good answer since start the strip says there is no observation and the page carries no content', () => {
  for (const state of ['unavailable', 'incompatible'] as const) {
    const text = String(
      page({ title: 'Trabalhos', path: '/', refresh: 'on', observation: { state, observedAt, since: observedAt }, content: html`<p>conteúdo</p>` }),
    );
    assert.ok(text.includes('Sem observação'), text);
    assert.ok(!text.includes('conteúdo') && !text.includes('Slots'));
  }
});

test('each state of the controller says so in the strip, the last good status dimmed and dated while it is out', () => {
  const since = new Date('2026-11-29T12:40:00Z');
  const last = { status, observedAt };
  const unavailable = String(
    page({
      title: 'Trabalhos',
      path: '/',
      refresh: 'on',
      observation: { state: 'unavailable', observedAt: since, since, last },
      content: html`<p>lista guardada</p>`,
    }),
  );
  for (const shown of [
    'Controlador indisponível</b> desde <b>2026-11-29 12:40:00 UTC</b>',
    'última observação, de <b>2026-11-29 12:34:56 UTC</b>',
    'Slots <b>2/3</b>',
    'gondolin <b>1/2</b>',
    'lambda <b>1/1</b>',
    '<main><p>lista guardada</p>',
  ])
    assert.ok(unavailable.includes(shown), `${shown}\n${unavailable}`);
  assert.match(
    unavailable,
    /<body class="stale">\s*<header[\s\S]*<main><p>lista guardada<\/p><\/main>\s*<\/body>\s*<\/html>$/,
    'the dimmed body holds the content',
  );
  const incompatible = String(
    page({ title: 'Trabalhos', path: '/', refresh: 'on', observation: { state: 'incompatible', observedAt: since, since, last }, content: html`` }),
  );
  assert.ok(incompatible.includes('Controlador incompatível ou caiu durante a consulta; reinicie o <code>factory web</code> da release atual'), incompatible);
  const restarted = String(
    page({
      title: 'Trabalhos',
      path: '/',
      refresh: 'on',
      observation: { state: 'available', status, observedAt: since, restartedAt: since },
      content: html`<p>nova</p>`,
    }),
  );
  assert.ok(restarted.includes('controlador reiniciado às <b>2026-11-29 12:40:00 UTC</b>') && restarted.includes('<main><p>nova</p>'), restarted);
  assert.ok(!restarted.includes('stale'));
});
