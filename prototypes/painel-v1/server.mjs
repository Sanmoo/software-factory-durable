// PROTÓTIPO DESCARTÁVEL — não é código de produção, não entra em main.
// Três variantes do Painel v1 (só leitura), nas mesmas rotas, trocadas por `?variant=A|B|C`.
// Dados fictícios em memória, no formato aproximado das consultas `status`, `list`, `show`, `history`, `logs`, `log` e `usage`.
// Rodar: `npm run prototype:painel` e abrir http://127.0.0.1:8421/
// As telas não têm JavaScript (decisão da abordagem de frontend). A barra flutuante do protótipo tem um script
// mínimo só para as setas do teclado; ela não faz parte do desenho avaliado.
import { createServer } from 'node:http';

const PORT = Number(process.env.PORT ?? 8421);
const REFRESH_SECONDS = 5;

// ---------------------------------------------------------------- helpers
const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const hhmmss = d => d.toTimeString().slice(0, 8);
const ago = minutes => new Date(Date.now() - minutes * 60000);
const stamp = d => `${d.toISOString().slice(0, 10)} ${hhmmss(d)}`;
const dur = ms => {
  const s = Math.floor(ms / 1000);
  return s >= 3600 ? `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}min` : s >= 60 ? `${Math.floor(s / 60)}min ${s % 60}s` : `${s}s`;
};
const num = n => n.toLocaleString('pt-BR');

// ---------------------------------------------------------------- fixtures
const EX = n => `ex-${n}`;
const works = [
  {
    id: 'w-0e41', ticket: 'acme/billing#412', title: 'Exportar faturas em CSV', repo: 'acme/billing', branch: 'factory/412-export-csv', cycle: 1,
    result: 'open', admittedMin: 190,
    dependency: { v: 'satisfied', note: 'avaliação completa há 2 min' },
    queue: { v: 'fora da fila', note: 'Slot ocupado por este Trabalho' },
    execution: { v: 'executing', note: 'Builder, Execução ex-7', id: EX(7), runningMin: 23 },
    wait: { v: 'nenhuma', note: '' },
    impediments: [],
    readiness: { internal: 'not-ready', flag: 'draft' },
    pr: { number: 431, draft: true },
    phase: { code: 'BUILDER_RUNNING', waitingFor: null, nextStep: 'Nada a fazer: o Builder está trabalhando.' },
    turn: 'factory',
    lastActivity: { min: 1, event: 'tool-call' },
    executions: [
      { id: EX(5), purpose: 'implementation', state: 'ended', outcome: 'COMPLETED', startedMin: 185, durMs: 41 * 60000, reviews: 'rodada 1: standards aprovado, spec pediu mudanças' },
      { id: EX(7), purpose: 'repair', state: 'started', outcome: null, startedMin: 23, durMs: null, reviews: null },
    ],
  },
  {
    id: 'w-1b07', ticket: 'acme/billing#398', title: 'Arredondamento do imposto por item', repo: 'acme/billing', branch: 'factory/398-tax-rounding', cycle: 1,
    result: 'open', admittedMin: 1500,
    dependency: { v: 'satisfied', note: 'avaliação completa há 2 min' },
    queue: { v: 'fora da fila', note: '' },
    execution: { v: 'nenhuma', note: 'última: ex-3, COMPLETED' },
    wait: { v: 'revisão humana', note: 'PR #427 pronto, checks verdes' },
    impediments: [],
    readiness: { internal: 'ready', flag: 'ready' },
    pr: { number: 427, draft: false },
    phase: { code: 'READY_FOR_HUMAN_REVIEW', waitingFor: 'human-review', nextStep: 'Revisar e fazer merge do PR #427.' },
    turn: 'you',
    lastActivity: { min: 340, event: 'readiness-converted' },
    executions: [{ id: EX(3), purpose: 'implementation', state: 'ended', outcome: 'COMPLETED', startedMin: 1490, durMs: 58 * 60000, reviews: 'rodada 1: standards aprovado, spec aprovado' }],
  },
  {
    id: 'w-2c9a', ticket: 'acme/web#88', title: 'Paginação da lista de clientes', repo: 'acme/web', branch: 'factory/88-pagination', cycle: 1,
    result: 'open', admittedMin: 700,
    dependency: { v: 'satisfied', note: 'avaliação completa há 2 min' },
    queue: { v: 'fora da fila', note: '' },
    execution: { v: 'held', note: 'ex-6 suspensa pela Pergunta' },
    wait: { v: 'resposta a Pergunta', note: 'q-19 publicada no Ticket há 3h' },
    impediments: [],
    readiness: { internal: 'not-ready', flag: 'draft' },
    pr: null,
    phase: { code: 'QUESTION_OPEN', waitingFor: 'answer', nextStep: 'Responder a Pergunta q-19 no Ticket acme/web#88.' },
    turn: 'you',
    lastActivity: { min: 180, event: 'question-published' },
    executions: [{ id: EX(6), purpose: 'implementation', state: 'held', outcome: null, startedMin: 240, durMs: 37 * 60000, reviews: null }],
  },
  {
    id: 'w-3d52', ticket: 'acme/web#91', title: 'Filtro por status na lista de clientes', repo: 'acme/web', branch: null, cycle: 1,
    result: 'open', admittedMin: 400,
    dependency: { v: 'pending', note: 'depende de acme/web#88 (aberto)' },
    queue: { v: 'normal · 2º', note: 'pulado na seleção: dependência pendente' },
    execution: { v: 'nenhuma', note: '' },
    wait: { v: 'dependência', note: '' },
    impediments: [],
    readiness: null,
    pr: null,
    phase: { code: 'DEPENDENCIES_PENDING', waitingFor: 'dependency', nextStep: 'Nada a fazer: aguarda a entrega de acme/web#88.' },
    turn: 'factory',
    lastActivity: { min: 2, event: 'dependencies-evaluated' },
    executions: [],
  },
  {
    id: 'w-4e13', ticket: 'acme/api#230', title: 'Rate limit por chave de API', repo: 'acme/api', branch: 'factory/230-rate-limit', cycle: 2,
    result: 'open', admittedMin: 2900,
    dependency: { v: 'inconclusive', note: 'leitura incompleta há 2 min; última completa há 3h: satisfied' },
    queue: { v: 'reparo · 1º', note: 'retido pelo Bloqueio' },
    execution: { v: 'nenhuma', note: 'última: ex-4, FAILED' },
    wait: { v: 'operador', note: '' },
    impediments: [{ code: 'RECOVERY_BUDGET_EXHAUSTED', since: 95, nextStep: 'factory grant w-4e13 --recoveries 1, ou cancelar o Trabalho.' }],
    readiness: { internal: 'unknown', flag: 'draft' },
    pr: { number: 233, draft: true },
    phase: { code: 'BLOCKED', waitingFor: 'operator', nextStep: 'Conceder orçamento de recuperação pela CLI (o Painel v1 é só leitura).' },
    turn: 'you',
    lastActivity: { min: 95, event: 'execution-ended' },
    executions: [
      { id: EX(1), purpose: 'implementation', state: 'ended', outcome: 'COMPLETED', startedMin: 2880, durMs: 66 * 60000, reviews: 'rodada 2: aprovado' },
      { id: EX(2), purpose: 'recovery', state: 'ended', outcome: 'FAILED', startedMin: 300, durMs: null, durState: 'lower-bound', reviews: null },
      { id: EX(4), purpose: 'recovery', state: 'ended', outcome: 'FAILED', startedMin: 110, durMs: 14 * 60000, reviews: null },
    ],
  },
  {
    id: 'w-5f77', ticket: 'acme/api#221', title: 'Cabeçalho de correlação nos logs', repo: 'acme/api', branch: 'factory/221-correlation-id', cycle: 1,
    result: 'delivered', admittedMin: 4400,
    dependency: { v: 'satisfied', note: '' },
    queue: { v: 'fora da fila', note: '' },
    execution: { v: 'nenhuma', note: '' },
    wait: { v: 'nenhuma', note: '' },
    impediments: [],
    readiness: { internal: 'ready', flag: 'ready' },
    pr: { number: 224, draft: false, merged: true },
    cleanup: 'pending: 1 recurso (ambiente) ainda não removido',
    phase: { code: 'DELIVERED_CLEANUP_PENDING', waitingFor: null, nextStep: 'Nada a fazer: o cleanup é repetido pela fábrica.' },
    turn: 'done',
    lastActivity: { min: 800, event: 'delivery-confirmed' },
    executions: [{ id: EX(0), purpose: 'implementation', state: 'ended', outcome: 'COMPLETED', startedMin: 4380, durMs: 49 * 60000, reviews: 'rodada 1: aprovado' }],
  },
  {
    id: 'w-6a20', ticket: 'acme/web#70', title: 'Tema escuro (cancelado)', repo: 'acme/web', branch: 'factory/70-dark-theme', cycle: 1,
    result: 'cancelled', admittedMin: 9000,
    dependency: { v: 'satisfied', note: '' },
    queue: { v: 'fora da fila', note: '' },
    execution: { v: 'nenhuma', note: '' },
    wait: { v: 'nenhuma', note: '' },
    impediments: [],
    readiness: null,
    pr: null,
    phase: { code: 'CANCELLED', waitingFor: null, nextStep: 'Encerrado pelo operador.' },
    turn: 'done',
    lastActivity: { min: 8000, event: 'cancelled' },
    executions: [],
  },
];
const status = {
  paused: false, dispatch: 'open', slots: { capacity: 2, held: 1 }, queues: { normal: 1, repair: 1 },
  works: { total: 7, open: 5, cancelled: 1 }, delivery: { delivered: 1, cleanup: { waiting: 0, pending: 1, complete: 0 } },
  impediments: { works: 1, codes: { RECOVERY_BUDGET_EXHAUSTED: 1 } },
  questions: { open: 1, answered: 4, unpublished: 0 },
  dependencies: { satisfied: 5, pending: 1, inconclusive: 1, notEvaluated: 0 },
  consumption: { executions: { total: 8, active: 1 }, time: { measuredMs: 265 * 60000, lowerBoundMs: 20 * 60000, unknown: 0, measurement: 'partial' } },
  polling: { state: 'sleeping', intervalSeconds: 120, lastCycleMin: 2 },
  selection: { next: null, why: 'w-3d52 pulado (dependência pendente); w-4e13 retido (Bloqueio)' },
};
const ROLES = ['builder', 'standards', 'spec'];
const historyOf = w => {
  const out = [{ event: 'admitted', role: null, ex: null, min: w.admittedMin, detail: `origem github-polling, ciclo ${w.cycle}` }];
  for (const e of w.executions) {
    out.push({ event: 'execution-reserved', role: null, ex: e.id, min: e.startedMin + 1, detail: `Slot reservado, ${e.purpose}` });
    out.push({ event: 'execution-started', role: 'builder', ex: e.id, min: e.startedMin, detail: 'boot e sessão iniciados' });
    for (let i = 0; i < 9; i++) out.push({ event: 'progress', role: ROLES[i % 3], ex: e.id, min: Math.max(1, e.startedMin - 2 - i * 2), detail: `marco ${i + 1} registrado` });
    if (e.state === 'ended') out.push({ event: 'execution-ended', role: 'builder', ex: e.id, min: Math.max(1, e.startedMin - 30), detail: e.outcome });
  }
  return out.map((h, i) => ({ ...h, sequence: i }));
};
const capturesOf = w =>
  w.executions.flatMap((e, i) => [
    { capture: `c-${e.id}-b1`, ex: e.id, role: 'builder', callId: 'npm test', state: i === 0 ? 'truncated' : 'complete', bytes: i === 0 ? 4812330 : 18220 },
    { capture: `c-${e.id}-b2`, ex: e.id, role: 'builder', callId: 'git push', state: e.outcome === 'FAILED' ? 'partial' : 'complete', bytes: 2210 },
    { capture: `c-${e.id}-s1`, ex: e.id, role: 'standards', callId: 'eslint .', state: w.result === 'delivered' ? 'expired' : 'complete', bytes: 9120 },
  ]);
const EVIDENCE = {
  complete: 'íntegra legível',
  truncated: 'exibição truncada; a íntegra está disponível por página',
  partial: 'captura incompleta: a saída foi cortada na origem',
  expired: 'removida pela retenção',
  removed: 'removida por cleanup',
  absent: 'comprovadamente ausente',
  unknown: 'não foi possível estabelecer (não é ausência)',
};
const usageOf = w => {
  const acts = w.executions.flatMap((e, i) => [
    { ex: e.id, role: 'builder', measurement: e.outcome === 'FAILED' ? 'partial' : 'complete', tokens: 412000 + i * 91000, cost: 3.1 + i * 0.7, code: e.outcome === 'FAILED' ? 'SESSION_TAIL_LOST' : null },
    { ex: e.id, role: 'standards', measurement: e.state === 'ended' ? 'complete' : 'unavailable', tokens: e.state === 'ended' ? 58000 : null, cost: e.state === 'ended' ? 0.41 : null, code: e.state === 'ended' ? null : 'SESSION_NOT_READABLE' },
    { ex: e.id, role: 'spec', measurement: e.state === 'ended' ? 'complete' : 'unavailable', tokens: e.state === 'ended' ? 61000 : null, cost: e.state === 'ended' ? 0.44 : null, code: e.state === 'ended' ? null : 'SESSION_NOT_READABLE' },
  ]);
  const measured = acts.filter(a => a.tokens !== null);
  const total = {
    measurement: !acts.length ? 'unavailable' : acts.every(a => a.measurement === 'complete') ? 'complete' : measured.length ? 'partial' : 'unavailable',
    tokens: measured.length ? measured.reduce((s, a) => s + a.tokens, 0) : null,
    cost: measured.length ? measured.reduce((s, a) => s + a.cost, 0) : null,
    activities: acts.length, measured: measured.length,
  };
  return { acts, total };
};
// Computação do sandbox: forma de `usage.works[].boots` (BootConsumptionView) e `usage.environmentBuilds`.
// ⚠ O TIPO do sandbox não vem em nenhuma consulta: o contrato fala "em termos que não nomeiam serviço". Aqui ele é fictício.
const SIZE = '4096 MiB / 2 vCPU (baseline 2048 MiB)';
const SANDBOX = { lambda: 'Lambda MicroVM', local: 'VM local (Gondolin)' };
const bootsOf = w => {
  if (w.id === 'w-5f77' || w.id === 'w-6a20') return { sandboxes: w.executions.length ? ['local'] : [], unit: null, measurement: 'unavailable', code: w.executions.length ? 'BOOT_USAGE_NOT_MEASURED' : null, items: [] };
  const items = w.executions.flatMap((e, i) => {
    const one = (n, begin, end, state, seconds, startMin) => ({ boot: `b-${e.id.slice(3)}${n}`, ex: e.id, begin, end, size: SIZE, startMin, state, seconds });
    if (e.state === 'started') return [one('a', 'start', 'planned-swap', 'measured', 780, e.startedMin), one('b', 'planned-swap', null, 'running', null, e.startedMin - 13)];
    if (e.durState === 'lower-bound') return [one('a', 'start', 'loss', 'unknown', null, e.startedMin)];
    if (e.outcome === 'FAILED') return [one('a', 'start', null, 'not-run', 0, e.startedMin), one('b', 'start', 'end', 'measured', 840, e.startedMin - 1)];
    return [one('a', 'start', 'end', 'measured', Math.round(e.durMs / 1000) + i * 7, e.startedMin)];
  });
  const measured = items.filter(b => b.state === 'measured');
  const open = items.filter(b => b.state === 'running' || b.state === 'unknown').length;
  return {
    sandboxes: items.length ? (w.id === 'w-4e13' ? ['local', 'lambda'] : ['lambda']) : [], unit: 'microvm-seconds', items, code: null,
    seconds: measured.length ? measured.reduce((t, b) => t + b.seconds, 0) : null, measured: measured.length, open,
    measurement: !items.length ? 'unavailable' : open ? 'partial' : 'complete',
  };
};
const builds = [
  { key: 'k-7f3a', name: 'node-22-postgres', builds: 3, works: 4, last: { min: 190, outcome: 'created' } },
  { key: 'k-91c0', name: 'python-3.13', builds: 2, works: 1, last: { min: 2890, outcome: 'failed' } },
];
const BOOT_STATE = { measured: ['medido', 'good'], running: ['em curso', 'run'], unknown: ['desconhecido', 'warn'], 'not-run': ['não rodou', 'mute'] };
const bootSeconds = b => (b.measurement === 'unavailable' ? '<span class="m unavailable">indisponível</span>' : b.seconds === null ? '<span class="m partial">desconhecido</span>' : b.measurement === 'partial' ? `<span class="m partial">≥ ${dur(b.seconds * 1000)}</span> <small>parcial</small>` : `<span class="m">${dur(b.seconds * 1000)}</span>`);
const sandboxNames = b => (b.sandboxes.length ? b.sandboxes.map(k => SANDBOX[k]).join(' + ') : '—');
function computeSection(w) {
  const b = bootsOf(w);
  if (!b.sandboxes.length) return '<h2>Computação do sandbox</h2><p class="note">Nenhum boot ainda: consumo <b>indisponível</b> (não é zero).</p>';
  const head = `<h2>Computação do sandbox</h2><dl class="kv"><dt>Sandbox usado</dt><dd>${esc(sandboxNames(b))}</dd><dt>Tempo de boot</dt><dd>${bootSeconds(b)}${b.items.length ? ` · ${b.measured} de ${b.items.length} boots medidos` : ''}</dd>${b.unit ? `<dt>Unidade</dt><dd><code>${esc(b.unit)}</code></dd>` : ''}</dl>`;
  if (b.measurement === 'unavailable') return `${head}<p class="note">Este sandbox não mede boots (<code>${esc(b.code)}</code>): indisponível, nunca zero.</p>`;
  return `${head}<table class="t"><thead><tr><th>Boot</th><th>Execução</th><th>Início</th><th>Começou por</th><th>Terminou por</th><th>Tamanho</th><th>Estado</th><th class="r">Tempo</th></tr></thead><tbody>
  ${b.items.map(x => `<tr><td>${esc(x.boot)}</td><td>${esc(x.ex)}</td><td>${x.state === 'not-run' ? '—' : stamp(ago(x.startMin))}</td><td><code>${esc(x.begin)}</code></td><td>${x.end ? `<code>${esc(x.end)}</code>` : '—'}</td><td>${esc(x.size)}</td><td>${chip(BOOT_STATE[x.state][0], BOOT_STATE[x.state][1])}</td><td class="r">${x.state === 'measured' ? dur(x.seconds * 1000) : x.state === 'not-run' ? '0s <small>(nada rodou)</small>' : `<span class="m partial">${x.state === 'running' ? 'em curso' : 'desconhecido'}</span>`}</td></tr>`).join('')}
  </tbody></table>
  <p class="note">Soma só dos boots medidos; um boot em curso ou desconhecido nunca conta como zero, por isso o total é um limite inferior. Não é valor monetário${b.sandboxes.length > 1 ? '. O boot do sandbox local não é medido' : ''}.</p>`;
}
const MEASURE = { complete: 'completo', partial: 'parcial (pelo menos)', unavailable: 'indisponível' };

// ---------------------------------------------------------------- request context
function context(url) {
  const q = url.searchParams;
  const variant = ['A', 'B', 'C'].includes(q.get('variant')) ? q.get('variant') : 'A';
  const state = ['ok', 'restarted', 'down', 'incompatible', 'never'].includes(q.get('state')) ? q.get('state') : 'ok';
  const path = url.pathname.replace(/\/$/, '') || '/';
  const noAuto = /\/(history|logs)(\/|$)/.test(path);
  const refresh = q.get('refresh') === 'off' ? false : q.get('refresh') === 'on' ? true : !noAuto;
  const link = (to, extra = {}) => {
    const p = new URLSearchParams({ variant, ...(state !== 'ok' ? { state } : {}), ...(q.get('refresh') ? { refresh: q.get('refresh') } : {}) });
    for (const [k, v] of Object.entries(extra)) v === null ? p.delete(k) : p.set(k, v);
    return `${to}?${p}`;
  };
  const self = extra => {
    const p = new URLSearchParams(q);
    p.set('variant', variant);
    for (const [k, v] of Object.entries(extra)) v === null ? p.delete(k) : p.set(k, v);
    return `${path}?${p}`;
  };
  return { q, variant, state, path, refresh, link, self, now: new Date(), queries: [] };
}

// ---------------------------------------------------------------- shared pieces (deliberately small: each variant owns its layout)
function freshness(c) {
  const now = hhmmss(c.now);
  const toggle = c.refresh
    ? `atualiza a cada ${REFRESH_SECONDS}s · <a href="${esc(c.self({ refresh: 'off' }))}">pausar</a>`
    : `atualização automática desligada · <a href="${esc(c.self({ refresh: null }))}">atualizar agora</a> · <a href="${esc(c.self({ refresh: 'on' }))}">ligar</a>`;
  if (c.state === 'ok') return `<div class="fresh ok">Observado às <b>${now}</b> · ${toggle}</div>`;
  if (c.state === 'restarted')
    return `<div class="fresh warn">Controlador reiniciado às <b>${hhmmss(ago(1))}</b>. Observado às <b>${now}</b> · ${toggle}</div>`;
  if (c.state === 'down')
    return `<div class="fresh bad"><b>Controlador indisponível desde ${hhmmss(ago(4))}.</b> O que está abaixo é a última observação, das <b>${hhmmss(ago(4))}</b> (antiga, há 4 min). Última tentativa às ${now} · ${toggle}</div>`;
  if (c.state === 'incompatible')
    return `<div class="fresh bad"><b>Controlador incompatível ou caiu durante a consulta.</b> Reinicie o <code>factory web</code> da release atual. Última observação: <b>${hhmmss(ago(9))}</b> (antiga) · ${toggle}</div>`;
  return `<div class="fresh bad"><b>Controlador indisponível desde ${hhmmss(ago(0.2))}.</b> O Painel ainda não fez nenhuma observação desde que iniciou; não há dado para mostrar. Última tentativa às ${now} · ${toggle}</div>`;
}
const stale = c => c.state === 'down' || c.state === 'incompatible';
const queriesFooter = c =>
  `<footer class="q">Consultas deste ciclo: <code>${c.queries.map(esc).join('</code> → <code>')}</code>. Dados fictícios.</footer>`;
const tone = { satisfied: 'good', pending: 'wait', inconclusive: 'warn', executing: 'run', held: 'wait', ready: 'good', 'not-ready': 'mute', unknown: 'warn' };
const chip = (text, t = 'mute') => `<span class="chip ${t}">${esc(text)}</span>`;
const ticketLink = w => `<a class="ext" href="#">${esc(w.ticket)}</a>`;
const prCell = w => (w.pr ? `PR #${w.pr.number} ${w.pr.merged ? 'merged' : w.pr.draft ? 'draft' : 'ready'}` : 'sem PR');
const review = w =>
  w.result !== 'open'
    ? { text: '—', t: 'mute' }
    : w.readiness?.internal === 'ready' && w.readiness.flag === 'ready'
      ? { text: 'Pronto para revisão humana', t: 'good' }
      : w.readiness
        ? { text: `interno ${w.readiness.internal} · PR ${w.readiness.flag}`, t: tone[w.readiness.internal] }
        : { text: 'não avaliado', t: 'mute' };
const resultText = { open: 'aberto', delivered: 'Entregue', cancelled: 'cancelado', 'closed-unmerged': 'PR fechado sem merge' };
const dims = w => [
  ['Dependência', w.dependency.v, tone[w.dependency.v] ?? 'mute', w.dependency.note],
  ['Fila', w.queue.v, w.queue.v.startsWith('fora') ? 'mute' : 'wait', w.queue.note],
  ['Execução', w.execution.v, tone[w.execution.v] ?? 'mute', w.execution.note],
  ['Espera', w.wait.v, w.wait.v === 'nenhuma' ? 'mute' : 'wait', w.wait.note],
  ['Bloqueio', w.impediments.length ? w.impediments.map(i => i.code).join(', ') : 'nenhum', w.impediments.length ? 'bad' : 'mute', w.impediments[0]?.nextStep ?? ''],
  ['Revisão humana', review(w).text, review(w).t, w.pr ? prCell(w) : ''],
];
function page(c, title, body, bodyClass = '') {
  const order = ['A', 'B', 'C'];
  const names = { A: 'Páginas por comando', B: 'De quem é a vez', C: 'Mestre e detalhe' };
  const i = order.indexOf(c.variant);
  const prev = order[(i + 2) % 3];
  const next = order[(i + 1) % 3];
  const states = { ok: 'ok', restarted: 'reiniciado', down: 'indisponível', incompatible: 'incompatível', never: 'sem observação' };
  return `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><title>${esc(title)} · Painel (protótipo)</title>
<meta name="viewport" content="width=device-width,initial-scale=1">
${c.refresh ? `<meta http-equiv="refresh" content="${REFRESH_SECONDS}">` : ''}
<style>${CSS}</style></head><body class="v${c.variant} ${bodyClass} ${stale(c) ? 'stale' : ''}">
${body}
<div class="protobar" title="Barra do protótipo: não faz parte do desenho">
  <a id="pv" href="${esc(c.self({ variant: prev }))}">←</a>
  <span><b>${c.variant}</b> (${names[c.variant]})</span>
  <a id="nx" href="${esc(c.self({ variant: next }))}">→</a>
  <span class="sep">controlador:</span>
  ${Object.entries(states).map(([k, v]) => `<a class="${c.state === k ? 'on' : ''}" href="${esc(c.self({ state: k === 'ok' ? null : k }))}">${v}</a>`).join('')}
</div>
<script>addEventListener('keydown',e=>{if(e.target.closest('input,textarea,[contenteditable]'))return;const a=e.key==='ArrowLeft'?'pv':e.key==='ArrowRight'?'nx':null;if(a)location.href=document.getElementById(a).href})</script>
</body></html>`;
}

// history / logs / usage tables are the same data in every variant; the layouts around them differ
function historyTable(c, w, base) {
  const all = historyOf(w);
  const ex = c.q.get('execution');
  const role = c.q.get('role');
  const filtered = all.filter(h => (!ex || h.ex === ex) && (!role || h.role === role));
  const limit = 10;
  const cursor = Number(c.q.get('cursor') ?? 0);
  const rows = filtered.slice(cursor, cursor + limit);
  c.queries.push(`history ${w.id}${ex ? ` --execution ${ex}` : ''}${role ? ` --role ${role}` : ''} --cursor ${cursor} --limit ${limit}`);
  const f = (label, key, value, current) =>
    `<a class="${current === value ? 'on' : ''}" href="${esc(c.self({ [key]: value, cursor: null }))}">${esc(label)}</a>`;
  return `<div class="filters"><span>Execução:</span>${f('todas', 'execution', null, ex)}${w.executions.map(e => f(e.id, 'execution', e.id, ex)).join('')}
  <span>Papel:</span>${f('todos', 'role', null, role)}${ROLES.map(r => f(r, 'role', r, role)).join('')}</div>
  <table class="t"><thead><tr><th>#</th><th>Quando</th><th>Evento</th><th>Execução</th><th>Papel</th><th>Detalhe</th></tr></thead><tbody>
  ${rows.map(h => `<tr><td>${h.sequence}</td><td>${stamp(ago(h.min))}</td><td><code>${esc(h.event)}</code></td><td>${esc(h.ex ?? '—')}</td><td>${esc(h.role ?? 'Trabalho')}</td><td>${esc(h.detail)}</td></tr>`).join('') || '<tr><td colspan="6">Nenhuma entrada com este filtro.</td></tr>'}
  </tbody></table>
  <div class="pager">${cursor}–${cursor + rows.length} de ${filtered.length} filtradas (${all.length} no total) ·
  ${cursor > 0 ? `<a href="${esc(c.self({ cursor: Math.max(0, cursor - limit) }))}">← mais antigas</a>` : '<span class="off">← mais antigas</span>'}
  ${cursor + limit < filtered.length ? `<a href="${esc(c.self({ cursor: cursor + limit }))}">mais recentes →</a>` : '<span class="off">mais recentes →</span>'}</div>`;
}
function logsTable(c, w, base) {
  const ex = c.q.get('execution');
  const role = c.q.get('role');
  const caps = capturesOf(w).filter(k => (!ex || k.ex === ex) && (!role || k.role === role));
  c.queries.push(`logs ${w.id}${ex ? ` --execution ${ex}` : ''}${role ? ` --role ${role}` : ''}`);
  const f = (label, key, value, current) => `<a class="${current === value ? 'on' : ''}" href="${esc(c.self({ [key]: value }))}">${esc(label)}</a>`;
  const expired = w.result === 'delivered';
  return `<div class="filters"><span>Execução:</span>${f('todas', 'execution', null, ex)}${w.executions.map(e => f(e.id, 'execution', e.id, ex)).join('')}
  <span>Papel:</span>${f('todos', 'role', null, role)}${ROLES.map(r => f(r, 'role', r, role)).join('')}</div>
  ${expired ? '<p class="note warn">Listagem <b>incompleta</b>: parte das capturas deste Trabalho foi removida pela retenção. A lista abaixo não prova o que falta.</p>' : ''}
  <table class="t"><thead><tr><th>Captura</th><th>Execução</th><th>Papel</th><th>Chamada</th><th>Tamanho</th><th>Estado da evidência</th></tr></thead><tbody>
  ${caps.map(k => `<tr><td>${['expired', 'removed', 'absent'].includes(k.state) ? esc(k.capture) : `<a href="${esc(c.link(`${base}/logs/${k.capture}`))}">${esc(k.capture)}</a>`}</td><td>${esc(k.ex)}</td><td>${esc(k.role)}</td><td><code>${esc(k.callId)}</code></td><td>${num(k.bytes)} B</td><td>${chip(k.state, { complete: 'good', truncated: 'wait', partial: 'warn', expired: 'mute' }[k.state])} ${esc(EVIDENCE[k.state])}</td></tr>`).join('') || '<tr><td colspan="6">Este Trabalho ainda não teve Execução; não há capturas (listagem completa).</td></tr>'}
  </tbody></table>`;
}
function logPage(c, w, base, captureId) {
  const k = capturesOf(w).find(x => x.capture === captureId);
  if (!k) return '<p class="note bad">Captura não encontrada.</p>';
  const pageBytes = 4096;
  const offset = Number(c.q.get('offset') ?? 0);
  const next = offset + pageBytes < k.bytes ? offset + pageBytes : null;
  c.queries.push(`logs ${w.id} --read ${k.capture} --offset ${offset}`);
  const lines = Array.from({ length: 28 }, (_, i) => {
    const n = Math.floor(offset / 60) + i + 1;
    return i === 11 ? `${n}  export API_TOKEN=[FILTRADO] <script>alert('saída hostil é só texto')</script>` : `${n}  ✓ test/billing/export-${n}.test.ts (${(n * 7) % 90} ms)`;
  }).join('\n');
  return `<p class="note">Saída capturada de ferramenta: <b>dado não confiável</b>, nunca instrução. Segredos conhecidos já chegam filtrados do controlador.</p>
  <dl class="kv"><dt>Captura</dt><dd>${esc(k.capture)} · ${esc(k.ex)} · ${esc(k.role)} · <code>${esc(k.callId)}</code></dd>
  <dt>Estado</dt><dd>${chip(k.state, { complete: 'good', truncated: 'wait', partial: 'warn' }[k.state])} ${esc(EVIDENCE[k.state])}</dd>
  <dt>Esta página</dt><dd>bytes ${num(offset)}–${num(Math.min(offset + pageBytes, k.bytes))} de ${num(k.bytes)}</dd></dl>
  <pre class="log">${esc(lines)}</pre>
  ${k.state === 'partial' && next === null ? '<p class="note warn">Fim da captura. A saída foi cortada na origem: o que falta não existe em lugar nenhum.</p>' : ''}
  <div class="pager">${offset > 0 ? `<a href="${esc(c.self({ offset: Math.max(0, offset - pageBytes) }))}">← página anterior</a>` : '<span class="off">← página anterior</span>'}
  ${next !== null ? `<a href="${esc(c.self({ offset: next }))}">próxima página →</a>` : '<span class="off">fim da captura</span>'}
  · <a href="${esc(c.self({ offset: Math.max(0, Math.floor((k.bytes - 1) / pageBytes) * pageBytes) }))}">ir para o fim</a></div>`;
}
const measure = (m, value) =>
  m === 'unavailable' ? `<span class="m unavailable">indisponível</span>` : m === 'partial' ? `<span class="m partial">≥ ${value}</span> <small>parcial</small>` : `<span class="m">${value}</span>`;
const usd = v => `US$ ${v.toFixed(2)}`;
function usageWorkTable(c, w) {
  const u = usageOf(w);
  c.queries.push(`usage ${w.id}`);
  if (!u.acts.length) return `<h2>Modelos</h2><p class="note">Sem Execuções: consumo <b>indisponível</b> (não é zero).</p>${computeSection(w)}`;
  return `<h2>Modelos</h2><table class="t"><thead><tr><th>Execução</th><th>Papel</th><th>Medição</th><th class="r">Tokens</th><th class="r">Custo estimado</th><th>Código</th></tr></thead><tbody>
  ${u.acts.map(a => `<tr><td>${esc(a.ex)}</td><td>${esc(a.role)}</td><td>${chip(MEASURE[a.measurement], { complete: 'good', partial: 'warn', unavailable: 'mute' }[a.measurement])}</td><td class="r">${measure(a.measurement, a.tokens === null ? '' : num(a.tokens))}</td><td class="r">${measure(a.measurement, a.cost === null ? '' : usd(a.cost))}</td><td>${a.code ? `<code>${esc(a.code)}</code>` : ''}</td></tr>`).join('')}
  </tbody><tfoot><tr><td colspan="2">Total do Trabalho (${u.total.measured} de ${u.total.activities} atividades medidas)</td><td>${chip(MEASURE[u.total.measurement], { complete: 'good', partial: 'warn', unavailable: 'mute' }[u.total.measurement])}</td><td class="r">${measure(u.total.measurement, u.total.tokens === null ? '' : num(u.total.tokens))}</td><td class="r">${measure(u.total.measurement, u.total.cost === null ? '' : usd(u.total.cost))}</td><td></td></tr></tfoot></table>
  <p class="note">Custo é estimativa do SDK pelo preço de catálogo do modelo; <b>não é fatura</b>.</p>${computeSection(w)}`;
}
function usageInstallation(c) {
  c.queries.push('usage --cursor 0 --limit 20');
  const rows = works.map(w => ({ w, u: usageOf(w).total }));
  const measured = rows.filter(r => r.u.tokens !== null);
  return `<table class="t"><thead><tr><th>Trabalho</th><th>Ticket</th><th>Medição</th><th class="r">Tokens</th><th class="r">Custo estimado</th><th>Sandbox</th><th class="r">Tempo de boot</th></tr></thead><tbody>
  ${rows.map(({ w, u }) => `<tr><td><a href="${esc(c.link(`/works/${w.id}/usage`))}">${esc(w.id)}</a></td><td>${esc(w.ticket)}</td><td>${chip(MEASURE[u.measurement], { complete: 'good', partial: 'warn', unavailable: 'mute' }[u.measurement])}</td><td class="r">${measure(u.measurement, u.tokens === null ? '' : num(u.tokens))}</td><td class="r">${measure(u.measurement, u.cost === null ? '' : usd(u.cost))}</td><td>${esc(sandboxNames(bootsOf(w)))}</td><td class="r">${bootSeconds(bootsOf(w))}</td></tr>`).join('')}
  </tbody><tfoot><tr><td colspan="2">Total desta página (${measured.length} de ${rows.length} Trabalhos com medição)</td><td>${chip(MEASURE.partial, 'warn')}</td><td class="r">${measure('partial', num(measured.reduce((s, r) => s + r.u.tokens, 0)))}</td><td class="r">${measure('partial', usd(measured.reduce((s, r) => s + r.u.cost, 0)))}</td><td></td><td class="r"><span class="m partial">≥ ${dur(works.reduce((t, w) => t + (bootsOf(w).seconds ?? 0), 0) * 1000)}</span> <small>parcial</small></td></tr></tfoot></table>
  <p class="note">Custo é estimativa do SDK, <b>não é fatura</b>. Trabalhos esquecidos (<code>forget</code>) não entram: o total não representa toda a vida da instalação. RAM, CPU e disco do sandbox não são observados nesta release. Tempo de boot não é valor monetário.</p>
  <h2>Builds de base de ambiente</h2>
  <table class="t"><thead><tr><th>Ambiente</th><th>Chave</th><th class="r">Builds</th><th class="r">Trabalhos que usam</th><th>Último build</th></tr></thead><tbody>
  ${builds.map(k => `<tr><td>${esc(k.name)}</td><td><code>${esc(k.key)}</code></td><td class="r">${k.builds}</td><td class="r">${k.works}</td><td>${stamp(ago(k.last.min))} ${chip(k.last.outcome, k.last.outcome === 'failed' ? 'bad' : 'good')}</td></tr>`).join('')}
  </tbody><tfoot><tr><td colspan="2">Total</td><td class="r">${builds.reduce((t, k) => t + k.builds, 0)}</td><td></td><td></td></tr></tfoot></table>
  <p class="note">Uma nova tentativa de build que falhou conta como outro build.</p>`;
}
const executionsTable = (c, w, base) =>
  w.executions.length
    ? `<table class="t"><thead><tr><th>Execução</th><th>Propósito</th><th>Estado</th><th>Resultado</th><th>Início</th><th>Duração</th><th>Reviews</th><th></th></tr></thead><tbody>
  ${w.executions.map(e => `<tr><td>${esc(e.id)}</td><td>${esc(e.purpose)}</td><td>${chip(e.state, e.state === 'started' ? 'run' : e.state === 'held' ? 'wait' : 'mute')}</td><td>${e.outcome ? chip(e.outcome, e.outcome === 'FAILED' ? 'bad' : 'good') : '—'}</td><td>${stamp(ago(e.startedMin))}</td><td>${e.state === 'started' ? `${dur(e.startedMin * 60000 + c.now.getSeconds() * 1000)} (em curso)` : e.durState === 'lower-bound' ? '≥ 9min (limite inferior)' : dur(e.durMs)}</td><td>${esc(e.reviews ?? '—')}</td><td><a href="${esc(c.link(`${base}/history`, { execution: e.id }))}">histórico</a> · <a href="${esc(c.link(`${base}/logs`, { execution: e.id }))}">logs</a></td></tr>`).join('')}
  </tbody></table>`
    : '<p class="note">Nenhuma Execução ainda.</p>';
const never = c => c.state === 'never';
const emptyBody = '<p class="note bad big">Sem observação. O Painel mostrará o estado assim que o controlador responder.</p>';

// ================================================================ VARIANTE A — páginas por comando
// Cada comando de leitura da CLI vira uma página. Dimensões: uma coluna por dimensão na tabela de Trabalhos.
const A = {
  shell(c, title, active, main) {
    const tab = (to, label, key) => `<a class="${active === key ? 'on' : ''}" href="${esc(c.link(to))}">${label}</a>`;
    return page(c, title, `<header class="top"><b>Painel</b><nav>${tab('/', 'Fábrica', 'status')}${tab('/works', 'Trabalhos', 'works')}${tab('/usage', 'Uso', 'usage')}</nav></header>
    ${freshness(c)}<main>${never(c) ? emptyBody : main}</main>${queriesFooter(c)}`);
  },
  home(c) {
    c.queries.push('status');
    const s = status;
    const card = (label, value, sub, t = '') => `<div class="card ${t}"><span>${label}</span><b>${value}</b><small>${sub}</small></div>`;
    return A.shell(c, 'Fábrica', 'status', `<h1>Fábrica</h1><div class="cards">
    ${card('Despacho', s.paused ? 'pausado' : 'ativo', `polling ${s.polling.state}, último ciclo há ${s.polling.lastCycleMin} min`)}
    ${card('Slots', `${s.slots.held} de ${s.slots.capacity}`, 'ocupados')}
    ${card('Filas', `${s.queues.normal} normal · ${s.queues.repair} reparo`, `próximo: ${s.selection.next ?? 'nenhum elegível'}`)}
    ${card('Bloqueios', s.impediments.works, Object.entries(s.impediments.codes).map(([k, v]) => `${k} × ${v}`).join(', '), 'bad')}
    ${card('Perguntas', `${s.questions.open} aberta`, `${s.questions.answered} respondidas`, 'wait')}
    ${card('Cleanup', `${s.delivery.cleanup.pending} pendente`, `${s.delivery.delivered} Entregue`)}
    ${card('Trabalhos', `${s.works.open} abertos`, `${s.works.total} no total, ${s.works.cancelled} cancelado`)}
    ${card('Tempo de Execução', `≥ ${dur(s.consumption.time.measuredMs)}`, `parcial: ${s.consumption.executions.total} Execuções, ${s.consumption.executions.active} ativa`, 'warn')}
    </div>
    <p class="note">Por que nada é selecionado agora: ${esc(s.selection.why)}. <a href="${esc(c.link('/works'))}">Ver Trabalhos</a> · tokens e custo em <a href="${esc(c.link('/usage'))}">Uso</a>.</p>
    <h2>Dependências dos Trabalhos abertos</h2><p>${chip(`${s.dependencies.satisfied} satisfied`, 'good')} ${chip(`${s.dependencies.pending} pending`, 'wait')} ${chip(`${s.dependencies.inconclusive} inconclusive`, 'warn')}</p>`);
  },
  works(c) {
    c.queries.push('status', 'list --cursor 0 --limit 50');
    return A.shell(c, 'Trabalhos', 'works', `<h1>Trabalhos</h1>
    <table class="t dims"><thead><tr><th>Trabalho</th><th>Resultado</th><th>Dependência</th><th>Fila</th><th>Execução</th><th>Espera</th><th>Bloqueio</th><th>Revisão humana</th><th>Última atividade</th></tr></thead><tbody>
    ${works.map(w => `<tr><td><a href="${esc(c.link(`/works/${w.id}`))}"><b>${esc(w.id)}</b></a><br>${esc(w.ticket)}<br><small>${esc(w.title)}</small></td><td>${esc(resultText[w.result])}</td>
    ${dims(w).map(([, v, t, note]) => `<td>${chip(v, t)}${note ? `<br><small>${esc(note)}</small>` : ''}</td>`).join('')}
    <td>há ${w.lastActivity.min} min<br><small><code>${esc(w.lastActivity.event)}</code></small></td></tr>`).join('')}
    </tbody></table><div class="pager">1–${works.length} de ${works.length}</div>`);
  },
  work(c, w, section, captureId) {
    const base = `/works/${w.id}`;
    const tab = (key, label) => `<a class="${section === key ? 'on' : ''}" href="${esc(c.link(key === 'show' ? base : `${base}/${key}`))}">${label}</a>`;
    let body;
    if (section === 'show') {
      c.queries.push('status', `show ${w.id}`);
      body = `<div class="next ${w.turn}"><b>Próximo passo:</b> ${esc(w.phase.nextStep)} <code>${esc(w.phase.code)}</code></div>
      <h2>Dimensões</h2><table class="t"><tbody>${dims(w).map(([k, v, t, note]) => `<tr><th>${k}</th><td>${chip(v, t)}</td><td>${esc(note)}</td></tr>`).join('')}</tbody></table>
      <h2>Identidade</h2><dl class="kv"><dt>Ticket</dt><dd>${ticketLink(w)} — ${esc(w.title)}</dd><dt>Repositório</dt><dd>${esc(w.repo)}</dd><dt>Branch</dt><dd>${esc(w.branch ?? 'ainda não criada')}</dd><dt>PR</dt><dd>${esc(prCell(w))}</dd><dt>Resultado</dt><dd>${esc(resultText[w.result])}</dd><dt>Admitido</dt><dd>${stamp(ago(w.admittedMin))} · ciclo ${w.cycle}</dd>${w.cleanup ? `<dt>Cleanup</dt><dd>${esc(w.cleanup)}</dd>` : ''}</dl>
      <h2>Execuções</h2>${executionsTable(c, w, base)}`;
    } else if (section === 'history') body = historyTable(c, w, base);
    else if (section === 'logs') body = captureId ? `<p><a href="${esc(c.link(`${base}/logs`))}">← capturas</a></p>${logPage(c, w, base, captureId)}` : logsTable(c, w, base);
    else body = usageWorkTable(c, w);
    return A.shell(c, w.id, 'works', `<p class="crumb"><a href="${esc(c.link('/works'))}">Trabalhos</a> /</p><h1>${esc(w.id)} <small>${esc(w.ticket)} — ${esc(w.title)}</small></h1>
    <nav class="tabs">${tab('show', 'Resumo')}${tab('history', 'Histórico')}${tab('logs', 'Logs')}${tab('usage', 'Uso')}</nav>${body}`);
  },
  usage(c) {
    return A.shell(c, 'Uso', 'usage', `<h1>Uso e custo</h1>${usageInstallation(c)}`);
  },
};

// ================================================================ VARIANTE B — de quem é a vez
// Uma página só para a fábrica: faixa fixa com o estado global e os Trabalhos agrupados por quem precisa agir.
// O detalhe é uma linha do tempo de Execuções; histórico e logs são alcançados a partir de cada Execução.
const B = {
  strip(c) {
    const s = status;
    return `<header class="strip"><a class="brand" href="${esc(c.link('/'))}">Painel</a>
    <span>${s.paused ? chip('pausado', 'bad') : chip('despacho ativo', 'good')}</span>
    <span>Slots <b>${s.slots.held}/${s.slots.capacity}</b></span><span>Fila <b>${s.queues.normal}</b> normal · <b>${s.queues.repair}</b> reparo</span>
    <span>Bloqueios <b>${s.impediments.works}</b></span><span>Perguntas abertas <b>${s.questions.open}</b></span><span>Cleanup pendente <b>${s.delivery.cleanup.pending}</b></span>
    <a href="${esc(c.link('/usage'))}">Uso e custo</a></header>`;
  },
  shell(c, title, main) {
    return page(c, title, `${B.strip(c)}${freshness(c)}<main>${never(c) ? emptyBody : main}</main>${queriesFooter(c)}`);
  },
  home(c) {
    c.queries.push('status', 'list --cursor 0 --limit 50', '⚠ show × N (o próximo passo só existe em `show`)');
    const group = (key, title, hint) => {
      const rows = works.filter(w => w.turn === key);
      return `<section class="grp ${key}"><h2>${title} <small>${rows.length} · ${hint}</small></h2>
      ${rows.map(w => `<a class="row" href="${esc(c.link(`/works/${w.id}`))}"><div class="what"><b>${esc(w.phase.nextStep)}</b><span>${esc(w.id)} · ${esc(w.ticket)} · ${esc(w.title)}</span></div>
      <div class="chips">${dims(w).filter(([, , t]) => t !== 'mute').map(([k, v, t]) => `<span class="chip ${t}"><i>${k}</i> ${esc(v)}</span>`).join('') || chip(resultText[w.result])}</div>
      <div class="when">há ${w.lastActivity.min} min</div></a>`).join('') || '<p class="note">Nenhum.</p>'}</section>`;
    };
    return B.shell(c, 'Fábrica', `${group('you', 'Sua vez', 'a fábrica espera uma ação humana')}${group('factory', 'Vez da fábrica', 'executando ou esperando sozinha')}${group('done', 'Encerrados', 'Entregues e cancelados')}
    <p class="note">Só aparecem as dimensões fora do neutro; o detalhe mostra as seis. Seleção: ${esc(status.selection.why)}.</p>`);
  },
  work(c, w, section, captureId) {
    const base = `/works/${w.id}`;
    const head = `<p class="crumb"><a href="${esc(c.link('/'))}">← Fábrica</a></p>
    <h1>${esc(w.title)} <small>${esc(w.id)} · ${ticketLink(w)} · ${esc(prCell(w))}</small></h1>`;
    if (section === 'history') return B.shell(c, w.id, `${head}<p><a href="${esc(c.link(base))}">← linha do tempo</a></p><h2>Histórico</h2>${historyTable(c, w, base)}`);
    if (section === 'logs')
      return B.shell(c, w.id, `${head}<p><a href="${esc(c.link(captureId ? `${base}/logs` : base))}">← ${captureId ? 'capturas' : 'linha do tempo'}</a></p><h2>Logs</h2>${captureId ? logPage(c, w, base, captureId) : logsTable(c, w, base)}`);
    if (section === 'usage') return B.shell(c, w.id, `${head}<p><a href="${esc(c.link(base))}">← linha do tempo</a></p><h2>Uso</h2>${usageWorkTable(c, w)}`);
    c.queries.push('status', `show ${w.id}`, `usage ${w.id}`, `logs ${w.id}`);
    const u = usageOf(w);
    const caps = capturesOf(w);
    const step = (cls, when, title, inner) => `<li class="${cls}"><time>${when}</time><div><b>${title}</b>${inner}</div></li>`;
    const timeline = [
      step('', stamp(ago(w.admittedMin)), 'Admitido', `<p>Ticket ${ticketLink(w)}, ciclo ${w.cycle}, repositório ${esc(w.repo)}.</p>`),
      ...w.executions.map(e => {
        const acts = u.acts.filter(a => a.ex === e.id);
        const tok = acts.filter(a => a.tokens !== null).reduce((s, a) => s + a.tokens, 0);
        const m = acts.every(a => a.measurement === 'complete') ? 'complete' : tok ? 'partial' : 'unavailable';
        return step(e.state === 'started' ? 'run' : e.outcome === 'FAILED' ? 'bad' : '', stamp(ago(e.startedMin)), `Execução ${esc(e.id)} · ${esc(e.purpose)}`,
          `<p>${chip(e.state, e.state === 'started' ? 'run' : 'mute')} ${e.outcome ? chip(e.outcome, e.outcome === 'FAILED' ? 'bad' : 'good') : ''} duração ${e.state === 'started' ? `${dur(e.startedMin * 60000 + c.now.getSeconds() * 1000)} (em curso)` : e.durState === 'lower-bound' ? '≥ 9min (limite inferior)' : dur(e.durMs)} · tokens ${measure(m, num(tok))} · boot ${(() => { const bs = bootsOf(w).items.filter(x => x.ex === e.id); const ms = bs.filter(x => x.state === 'measured'); return !bs.length ? '<span class="m unavailable">indisponível</span>' : (ms.length < bs.filter(x => x.state !== 'not-run').length ? '<span class="m partial">≥ ' : '<span class="m">') + dur(ms.reduce((t, x) => t + x.seconds, 0) * 1000) + '</span>'; })()}</p>
          ${e.reviews ? `<p>Reviews: ${esc(e.reviews)}</p>` : ''}
          <p class="caps">${caps.filter(k => k.ex === e.id).map(k => `<a href="${esc(c.link(`${base}/logs/${k.capture}`))}">${esc(k.role)}: <code>${esc(k.callId)}</code></a> ${chip(k.state, { complete: 'good', truncated: 'wait', partial: 'warn', expired: 'mute' }[k.state])}`).join(' · ')}</p>
          <p><a href="${esc(c.link(`${base}/history`, { execution: e.id }))}">histórico desta Execução</a></p>`);
      }),
      step(`now ${w.turn}`, 'agora', esc(w.phase.nextStep), `<p><code>${esc(w.phase.code)}</code>${w.cleanup ? ` · cleanup ${esc(w.cleanup)}` : ''}</p>`),
    ];
    return B.shell(c, w.id, `${head}
    <div class="dimgrid">${dims(w).map(([k, v, t, note]) => `<div class="${t}"><span>${k}</span><b>${esc(v)}</b><small>${esc(note)}</small></div>`).join('')}</div>
    <ol class="tl">${timeline.join('')}</ol>
    <p><a href="${esc(c.link(`${base}/history`))}">Histórico completo</a> · <a href="${esc(c.link(`${base}/logs`))}">Todas as capturas</a> · <a href="${esc(c.link(`${base}/usage`))}">Uso por papel</a></p>`);
  },
  usage(c) {
    return B.shell(c, 'Uso', `<p class="crumb"><a href="${esc(c.link('/'))}">← Fábrica</a></p><h1>Uso e custo</h1>${usageInstallation(c)}`);
  },
};
B.works = B.home;

// ================================================================ VARIANTE C — mestre e detalhe
// A lista de Trabalhos fica sempre à esquerda, com uma faixa fixa de seis células (uma por dimensão).
// O painel da direita mostra a fábrica ou o Trabalho escolhido, numa página rolável com seções.
const C = {
  shell(c, title, selected, main) {
    c.queries.unshift('status', 'list --cursor 0 --limit 50');
    const letters = ['D', 'F', 'E', 'W', 'B', 'R'];
    const side = `<aside><a class="brand ${selected === null ? 'on' : ''}" href="${esc(c.link('/'))}"><b>Painel</b><small>Slots ${status.slots.held}/${status.slots.capacity} · fila ${status.queues.normal}+${status.queues.repair} · ${status.paused ? 'pausado' : 'ativo'}</small></a>
    <div class="legend">${letters.map((l, i) => `<span><b>${l}</b> ${dims(works[0])[i][0]}</span>`).join('')}</div>
    ${works.map(w => `<a class="item ${selected === w.id ? 'on' : ''}" href="${esc(c.link(`/works/${w.id}`))}"><div><b>${esc(w.id)}</b> <span>${esc(w.ticket)}</span></div><small>${esc(w.title)}</small>
    <div class="cells">${dims(w).map(([k, v, t], i) => `<span class="${t}" title="${k}: ${esc(v)}">${letters[i]}</span>`).join('')}<em>${esc(resultText[w.result])}</em></div></a>`).join('')}
    <a class="item ${selected === 'usage' ? 'on' : ''}" href="${esc(c.link('/usage'))}"><b>Uso e custo</b></a></aside>`;
    return page(c, title, `<div class="split">${never(c) ? '<aside><a class="brand"><b>Painel</b></a></aside>' : side}<main>${freshness(c)}${never(c) ? emptyBody : main}${queriesFooter(c)}</main></div>`);
  },
  home(c) {
    const s = status;
    return C.shell(c, 'Fábrica', null, `<h1>Fábrica</h1>
    <table class="t"><tbody>
    <tr><th>Despacho</th><td>${s.paused ? chip('pausado', 'bad') : chip('ativo', 'good')}</td><td>polling ${s.polling.state}, último ciclo há ${s.polling.lastCycleMin} min</td></tr>
    <tr><th>Slots</th><td>${s.slots.held} de ${s.slots.capacity}</td><td>w-0e41 ocupa um</td></tr>
    <tr><th>Filas</th><td>${s.queues.normal} normal · ${s.queues.repair} reparo</td><td>${esc(s.selection.why)}</td></tr>
    <tr><th>Bloqueios</th><td>${chip(String(s.impediments.works), 'bad')}</td><td>${Object.entries(s.impediments.codes).map(([k, v]) => `<code>${k}</code> × ${v}`).join(', ')}</td></tr>
    <tr><th>Perguntas</th><td>${s.questions.open} aberta</td><td>${s.questions.answered} respondidas, ${s.questions.unpublished} não publicadas</td></tr>
    <tr><th>Cleanup</th><td>${s.delivery.cleanup.pending} pendente</td><td>${s.delivery.delivered} Trabalho Entregue</td></tr>
    <tr><th>Tempo de Execução</th><td>${measure('partial', dur(s.consumption.time.measuredMs))}</td><td>${s.consumption.executions.total} Execuções, ${s.consumption.executions.active} ativa; tokens e custo em Uso</td></tr>
    </tbody></table>`);
  },
  work(c, w, section, captureId) {
    const base = `/works/${w.id}`;
    const sub = (key, label) => `<a class="${section === key ? 'on' : ''}" href="${esc(c.link(key === 'show' ? base : `${base}/${key}`))}">${label}</a>`;
    let body;
    if (section === 'show') {
      c.queries.push(`show ${w.id}`);
      body = `<div class="next ${w.turn}"><b>Próximo passo:</b> ${esc(w.phase.nextStep)} <code>${esc(w.phase.code)}</code></div>
      <div class="dimgrid">${dims(w).map(([k, v, t, note]) => `<div class="${t}"><span>${k}</span><b>${esc(v)}</b><small>${esc(note)}</small></div>`).join('')}</div>
      <dl class="kv"><dt>Ticket</dt><dd>${ticketLink(w)}</dd><dt>Branch</dt><dd>${esc(w.branch ?? 'ainda não criada')}</dd><dt>PR</dt><dd>${esc(prCell(w))}</dd><dt>Admitido</dt><dd>${stamp(ago(w.admittedMin))} · ciclo ${w.cycle}</dd>${w.cleanup ? `<dt>Cleanup</dt><dd>${esc(w.cleanup)}</dd>` : ''}</dl>
      <h2>Execuções</h2>${executionsTable(c, w, base)}`;
    } else if (section === 'history') body = historyTable(c, w, base);
    else if (section === 'logs') body = captureId ? `<p><a href="${esc(c.link(`${base}/logs`))}">← capturas</a></p>${logPage(c, w, base, captureId)}` : logsTable(c, w, base);
    else body = usageWorkTable(c, w);
    return C.shell(c, w.id, w.id, `<h1>${esc(w.title)} <small>${esc(w.id)} · ${esc(w.ticket)}</small></h1>
    <nav class="tabs">${sub('show', 'Resumo')}${sub('history', 'Histórico')}${sub('logs', 'Logs')}${sub('usage', 'Uso')}</nav>${body}`);
  },
  usage(c) {
    return C.shell(c, 'Uso', 'usage', `<h1>Uso e custo</h1>${usageInstallation(c)}`);
  },
};
C.works = C.home;

// ---------------------------------------------------------------- styles
const CSS = `
:root{--bg:#fafaf9;--fg:#1c1917;--mut:#78716c;--line:#e7e5e4;--panel:#fff;--good:#15803d;--goodbg:#dcfce7;--wait:#1d4ed8;--waitbg:#dbeafe;--warn:#a16207;--warnbg:#fef9c3;--bad:#b91c1c;--badbg:#fee2e2;--run:#7e22ce;--runbg:#f3e8ff}
@media(prefers-color-scheme:dark){:root{--bg:#1c1917;--fg:#e7e5e4;--mut:#a8a29e;--line:#44403c;--panel:#292524;--good:#86efac;--goodbg:#14532d;--wait:#93c5fd;--waitbg:#1e3a8a;--warn:#fde047;--warnbg:#713f12;--bad:#fca5a5;--badbg:#7f1d1d;--run:#d8b4fe;--runbg:#581c87}}
*{box-sizing:border-box}body{margin:0 0 5rem;font:14px/1.45 system-ui,sans-serif;background:var(--bg);color:var(--fg)}
a{color:inherit}code,pre{font:12px/1.5 ui-monospace,monospace}h1{font-size:1.35rem;margin:.8rem 0}h1 small{font-weight:400;color:var(--mut);font-size:.9rem}h2{font-size:1rem;margin:1.4rem 0 .5rem}h2 small{font-weight:400;color:var(--mut)}
main{padding:0 1.25rem;max-width:1400px}small{color:var(--mut)}
.fresh{padding:.45rem 1.25rem;border-bottom:1px solid var(--line);font-size:13px}.fresh.warn{background:var(--warnbg);color:var(--warn)}.fresh.bad{background:var(--badbg);color:var(--bad)}
.stale main>*:not(.fresh):not(footer),.stale aside .item{opacity:.55}
.chip{display:inline-block;padding:0 .45rem;border-radius:99px;font-size:12px;white-space:nowrap;border:1px solid var(--line);color:var(--mut)}.chip i{font-style:normal;opacity:.75}
.good{color:var(--good)}.wait{color:var(--wait)}.warn{color:var(--warn)}.bad{color:var(--bad)}.run{color:var(--run)}
.chip.good{background:var(--goodbg);border-color:transparent}.chip.wait{background:var(--waitbg);border-color:transparent}.chip.warn{background:var(--warnbg);border-color:transparent}.chip.bad{background:var(--badbg);border-color:transparent}.chip.run{background:var(--runbg);border-color:transparent}
.t{border-collapse:collapse;width:100%;background:var(--panel);border:1px solid var(--line)}.t th,.t td{text-align:left;padding:.4rem .6rem;border-bottom:1px solid var(--line);vertical-align:top}.t thead th{font-size:12px;color:var(--mut);font-weight:600}.t tfoot td{font-weight:600}.r{text-align:right!important}
.m.partial{color:var(--warn)}.m.unavailable{color:var(--mut);font-style:italic}
.note{color:var(--mut);margin:.6rem 0}.note.warn{color:var(--warn)}.note.bad{color:var(--bad)}.note.big{font-size:1.1rem;margin:3rem 0}
.kv{display:grid;grid-template-columns:9rem 1fr;gap:.25rem .75rem;margin:.5rem 0}.kv dt{color:var(--mut)}.kv dd{margin:0}
.filters{display:flex;flex-wrap:wrap;gap:.35rem;align-items:center;margin:.75rem 0}.filters span{color:var(--mut);margin-left:.6rem}.filters a,.tabs a{padding:.1rem .55rem;border:1px solid var(--line);border-radius:4px;text-decoration:none}.filters a.on,.tabs a.on{background:var(--fg);color:var(--bg)}
.tabs{display:flex;gap:.35rem;margin:.75rem 0 1rem}.pager{margin:.6rem 0;color:var(--mut)}.pager .off{opacity:.45}
.log{background:var(--panel);border:1px solid var(--line);padding:.75rem;overflow:auto;max-height:60vh}
.next{padding:.6rem .8rem;border-left:4px solid var(--mut);background:var(--panel);margin:.6rem 0}.next.you{border-color:var(--bad)}.next.factory{border-color:var(--run)}
.dimgrid{display:grid;grid-template-columns:repeat(6,1fr);gap:1px;background:var(--line);border:1px solid var(--line);margin:.75rem 0}.dimgrid div{background:var(--panel);padding:.5rem .6rem;display:flex;flex-direction:column}.dimgrid span{font-size:11px;color:var(--mut);text-transform:uppercase;letter-spacing:.04em}
footer.q{margin:2rem 1.25rem 0;padding-top:.6rem;border-top:1px dashed var(--line);color:var(--mut);font-size:12px}.crumb{margin:.8rem 0 0;color:var(--mut)}
.protobar{position:fixed;bottom:.8rem;left:50%;transform:translateX(-50%);background:#111;color:#fff;border-radius:99px;padding:.4rem 1rem;display:flex;gap:.7rem;align-items:center;box-shadow:0 4px 16px #0006;font-size:13px;white-space:nowrap}.protobar a{color:#fff;text-decoration:none;opacity:.7}.protobar a.on,.protobar a:hover{opacity:1;text-decoration:underline}.protobar .sep{opacity:.5;margin-left:.5rem}
/* A */
.vA .top{display:flex;gap:1.5rem;align-items:center;padding:.6rem 1.25rem;background:var(--panel);border-bottom:1px solid var(--line)}.vA .top nav{display:flex;gap:.25rem}.vA .top nav a{padding:.25rem .7rem;border-radius:4px;text-decoration:none}.vA .top nav a.on{background:var(--fg);color:var(--bg)}
.cards{display:grid;grid-template-columns:repeat(auto-fill,minmax(210px,1fr));gap:.75rem}.card{background:var(--panel);border:1px solid var(--line);padding:.7rem .8rem;display:flex;flex-direction:column}.card span{font-size:12px;color:var(--mut)}.card b{font-size:1.25rem;color:inherit}
/* B */
.vB .strip{position:sticky;top:0;display:flex;flex-wrap:wrap;gap:1.2rem;align-items:center;padding:.55rem 1.25rem;background:var(--fg);color:var(--bg)}.vB .strip a{color:inherit}.vB .strip .brand{font-weight:700;text-decoration:none}
.grp h2{border-bottom:2px solid var(--line);padding-bottom:.3rem}.grp.you h2{border-color:var(--bad)}.grp.factory h2{border-color:var(--run)}
.row{display:grid;grid-template-columns:minmax(0,5fr) minmax(0,4fr) 6rem;gap:1rem;align-items:center;padding:.6rem .8rem;background:var(--panel);border:1px solid var(--line);margin-bottom:-1px;text-decoration:none}.row:hover{outline:1px solid var(--fg);position:relative}.row .what b{display:block}.row .what span,.row .when{color:var(--mut);font-size:13px}.row .chips{display:flex;flex-wrap:wrap;gap:.3rem}.row .when{text-align:right}
.tl{list-style:none;padding:0;margin:1rem 0;border-left:2px solid var(--line);margin-left:.5rem}.tl li{position:relative;padding:0 0 1.1rem 1.2rem}.tl li:before{content:'';position:absolute;left:-7px;top:.3rem;width:12px;height:12px;border-radius:50%;background:var(--mut)}.tl li.run:before{background:var(--run)}.tl li.bad:before{background:var(--bad)}.tl li.now:before{background:var(--fg);outline:3px solid var(--bg)}.tl li.now.you b{color:var(--bad)}.tl time{font-size:12px;color:var(--mut)}.tl p{margin:.2rem 0}
/* C */
.split{display:grid;grid-template-columns:330px 1fr;min-height:100vh}.vC aside{border-right:1px solid var(--line);background:var(--panel);position:sticky;top:0;height:100vh;overflow:auto}.vC aside a{display:block;padding:.55rem .8rem;border-bottom:1px solid var(--line);text-decoration:none}.vC aside a.on{background:var(--bg);box-shadow:inset 4px 0 var(--fg)}.vC aside small{display:block}.vC aside .item span{color:var(--mut);font-size:12px}
.legend{display:flex;flex-wrap:wrap;gap:.2rem .7rem;padding:.4rem .8rem;font-size:11px;color:var(--mut);border-bottom:1px solid var(--line)}
.cells{display:flex;gap:2px;margin-top:.3rem;align-items:center}.cells span{width:1.35rem;height:1.2rem;font-size:11px;font-weight:700;display:grid;place-items:center;border:1px solid var(--line);color:var(--line) !important}.cells .good{background:var(--goodbg);color:var(--good)!important}.cells .wait{background:var(--waitbg);color:var(--wait)!important}.cells .warn{background:var(--warnbg);color:var(--warn)!important}.cells .bad{background:var(--badbg);color:var(--bad)!important}.cells .run{background:var(--runbg);color:var(--run)!important}.cells em{font-style:normal;font-size:11px;color:var(--mut);margin-left:.4rem}
.vC main .fresh{margin:0 -1.25rem}
`;

// ---------------------------------------------------------------- routes
createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  const c = context(url);
  const V = { A, B, C }[c.variant];
  const m = c.path.match(/^\/works\/([^/]+)(?:\/(history|logs|usage)(?:\/([^/]+))?)?$/);
  const w = m && works.find(x => x.id === m[1]);
  const html =
    c.path === '/' ? V.home(c)
    : c.path === '/works' ? V.works(c)
    : c.path === '/usage' ? V.usage(c)
    : w ? V.work(c, w, m[2] ?? 'show', m[3])
    : page(c, 'Não encontrado', '<main><h1>Trabalho não encontrado</h1><p><a href="/">voltar</a></p></main>');
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }).end(html);
}).listen(PORT, process.env.HOST ?? '127.0.0.1', () => console.log(`Protótipo do Painel v1: http://${process.env.HOST ?? '127.0.0.1'}:${PORT}/?variant=A  (B e C pela barra inferior)`));
