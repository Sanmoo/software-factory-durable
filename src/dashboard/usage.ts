import type { UsageView } from '../control/index.js';
import type { Envelope } from '../protocol/index.js';
import { fullData } from './full-data.js';
import { html, type Html } from './html.js';
import { decoded } from './inspection.js';

/** The part of a route's request these screens read (the route table imports the screens, so they cannot import its types). */
interface UsageRequest {
  match: RegExpMatchArray;
  query: URLSearchParams;
  inspect(query: Envelope['payload']): Promise<Envelope>;
}
interface UsageScreen {
  title: string;
  refresh: 'on';
  render(request: UsageRequest): Promise<Html>;
}

type WorkUsage = UsageView['works'][number];
type Aggregate = WorkUsage['total'];
type Activity = WorkUsage['activities'][number];
type Boots = NonNullable<WorkUsage['boots']>;
type Builds = NonNullable<UsageView['environmentBuilds']>;
type Measurement = Aggregate['measurement'];

const measurements: Record<string, string> = { complete: 'completo', partial: 'parcial', unavailable: 'indisponível' };
const bootStates: Record<string, string> = { measured: 'medido', running: 'em execução', unknown: 'desconhecido', 'not-run': 'não rodou' };
const unavailable = 'indisponível';

/** An observed quantity: unavailable is never a zero, and a partial one is a lower bound. */
const amount = (value: number | null | undefined, measurement: Measurement) =>
  measurement === 'unavailable' || value === null || value === undefined ? unavailable : measurement === 'partial' ? `≥ ${value}` : String(value);

function readable(seconds: number): string {
  const whole = Math.round(seconds);
  const [hours, minutes, rest] = [Math.floor(whole / 3600), Math.floor((whole % 3600) / 60), whole % 60];
  return hours ? `${hours}h ${minutes}min` : minutes ? `${minutes}min ${rest}s` : `${rest}s`;
}
const span = (seconds: number, raw: string, prefix = '') => html`<span title="${raw}">${prefix}${readable(seconds)}</span>`;

const tokenColumns = html`<th class="r">Entrada</th>
  <th class="r">Saída</th>
  <th class="r">Cache lido</th>
  <th class="r">Cache escrito</th>
  <th class="r">Total</th>
  <th class="r">Custo (estimativa do SDK, não fatura)</th>`;
function tokenCells({ tokens, cost, measurement }: Pick<Aggregate, 'tokens' | 'cost' | 'measurement'>): Html {
  const cell = (value: number | undefined) => html`<td class="r">${amount(value, measurement)}</td>`;
  return html`${cell(tokens?.input)}${cell(tokens?.output)}${cell(tokens?.cacheRead)}${cell(tokens?.cacheWrite)}${cell(tokens?.total)}
    <td class="r" title="${cost?.unit}">${amount(cost?.total, measurement)} ${cost?.currency}</td>`;
}

const activityRow = (item: Activity) =>
  html`<tr>
    <td>${item.executionId}</td>
    <td>${item.role}</td>
    <td>${item.round}</td>
    <td>${item.attempt}</td>
    <td>${measurements[item.measurement] ?? item.measurement}</td>
    ${tokenCells(item)}
  </tr>`;
const aggregateRow = (name: string, item: Aggregate) =>
  html`<tr>
    <td>${name}</td>
    <td>${measurements[item.measurement] ?? item.measurement}</td>
    <td>${item.measured} de ${item.activities} medidas · ${item.unavailable} indisponíveis</td>
    ${tokenCells(item)}
  </tr>`;

function tokensOf(work: WorkUsage): Html {
  return html`<table class="t">
      <thead>
        <tr>
          <th>Execução</th>
          <th>Papel</th>
          <th>Rodada</th>
          <th>Tentativa</th>
          <th>Medição</th>
          ${tokenColumns}
        </tr>
      </thead>
      <tbody>
        ${work.activities.map(activityRow)}
      </tbody>
    </table>
    <table class="t">
      <thead>
        <tr>
          <th>Papel</th>
          <th>Medição</th>
          <th>Atividades</th>
          ${tokenColumns}
        </tr>
      </thead>
      <tbody>
        ${Object.entries(work.byRole).map(([role, item]) => aggregateRow(role, item))}
      </tbody>
      <tfoot>
        ${aggregateRow('Total', work.total)}
      </tfoot>
    </table>`;
}

function budgetOf({ budget, time }: WorkUsage): Html {
  const counter = (name: string, item: WorkUsage['budget']['corrections'] | undefined) =>
    html`<dt>${name}</dt>
      <dd>${item ? html`${item.consumed} de ${item.effectiveLimit}` : 'sem orçamento'}</dd>`;
  return html`<dl class="kv">
    ${counter('Correções', budget.corrections)}${counter('Recuperações', budget.recoveries)}${counter('Continuações', budget.continuations)}
    <dt>Concessões</dt>
    <dd>${budget.grants}</dd>
    <dt>Execuções</dt>
    <dd>${time.executions} · ${measurements[time.measurement] ?? time.measurement}</dd>
    <dt>Tempo medido</dt>
    <dd>${span(time.measuredMs / 1000, `${time.measuredMs} ms`)}</dd>
    <dt>Limite inferior</dt>
    <dd>${span(time.lowerBoundMs / 1000, `${time.lowerBoundMs} ms`, '≥ ')} a mais · ${time.unknown} sem duração conhecida</dd>
  </dl>`;
}

const bootRow = (boot: Boots['items'][number]) =>
  html`<tr>
    <td>${boot.boot}</td>
    <td>${boot.begin}</td>
    <td>${boot.end ?? '—'}</td>
    <td>${boot.size}</td>
    <td>${boot.startedAt ?? '—'}</td>
    <td>${boot.endedAt ?? '—'}</td>
    <td>${bootStates[boot.state] ?? boot.state} ${boot.code}</td>
    <td>${boot.seconds === null ? unavailable : span(boot.seconds, `${boot.seconds} s`)}</td>
  </tr>`;
function computeOf(boots: Boots | undefined): Html {
  if (!boots) return html`<p class="note">O sandbox desta instalação não reporta boots.</p>`;
  const total =
    boots.seconds === null ? html`${unavailable} ${boots.code}` : span(boots.seconds, `${boots.seconds} ${boots.unit}`, boots.lowerBound ? '≥ ' : '');
  return html`<dl class="kv">
      <dt>Sandbox</dt>
      <dd>${boots.sandboxes.join(', ')}</dd>
      <dt>Tempo de boot</dt>
      <dd>${total} <small>(${boots.unit}; ${measurements[boots.measurement] ?? boots.measurement})</small></dd>
      <dt>Boots</dt>
      <dd>${boots.measured} medidos · ${boots.running} em execução · ${boots.unknown} desconhecidos · ${boots.notRun} sem rodar</dd>
    </dl>
    ${boots.omitted ? html`<p class="note">${boots.omitted} boots anteriores omitidos.</p>` : null}
    <table class="t">
      <thead>
        <tr>
          <th>Boot</th>
          <th>Por que começou</th>
          <th>Por que terminou</th>
          <th>Tamanho</th>
          <th>Início</th>
          <th>Fim</th>
          <th>Estado</th>
          <th>Tempo</th>
        </tr>
      </thead>
      <tbody>
        ${boots.items.map(bootRow)}
      </tbody>
    </table>`;
}

function workOf(work: WorkUsage): Html {
  return html`<h2><a href="/works/${encodeURIComponent(work.work_id)}">${work.ticket}</a> <small>${work.work_id}</small></h2>
    ${tokensOf(work)}${budgetOf(work)}
    <h2>Computação do sandbox</h2>
    ${computeOf(work.boots)}`;
}

function buildsOf(builds: Builds | undefined): Html | null {
  if (!builds) return null;
  if (builds.status !== 'reported')
    return html`<h2>Builds de base de ambiente</h2>
      <p class="note">${unavailable} <code>${builds.code}</code></p>`;
  return html`<h2>Builds de base de ambiente</h2>
    <p class="note">${builds.builds} builds${builds.omitted ? html` · ${builds.omitted} chaves anteriores omitidas` : null}</p>
    <table class="t">
      <thead>
        <tr>
          <th>Ambiente</th>
          <th>Chave</th>
          <th class="r">Builds</th>
          <th class="r">Trabalhos</th>
          <th>Último pedido</th>
          <th>Concluído</th>
          <th>Resultado</th>
        </tr>
      </thead>
      <tbody>
        ${builds.keys.map(
          item =>
            html`<tr>
              <td>${item.name}</td>
              <td><code>${item.key}</code></td>
              <td class="r">${item.builds}</td>
              <td class="r">${item.works}</td>
              <td>${item.last.requestedAt}</td>
              <td>${item.last.settledAt ?? '—'}</td>
              <td>${item.last.outcome}</td>
            </tr>`,
        )}
      </tbody>
    </table>`;
}

function pagerOf({ page }: UsageView): Html {
  return html`<p class="pager">
    ${page.returned} de ${page.filtered} Trabalhos (${page.total} no total), a partir de ${page.cursor}, até ${page.limit} por página
    ${page.fitted ? '· página cortada para caber numa resposta' : null} · <a href="/usage">início</a>
    ${page.nextCursor === null ? null : html` · <a href="/usage?cursor=${page.nextCursor}">próxima</a>`}
  </p>`;
}

// Everything the screen draws; the Slots repeat `status` and Triages are not shown by the Painel.
const counters = ['corrections', 'recoveries', 'continuations'].flatMap(name => [`works.*.budget.${name}.consumed`, `works.*.budget.${name}.effectiveLimit`]);
const placed = new Set([
  ...[
    'work_id',
    'ticket',
    'byRole',
    'total',
    'time',
    'boots',
    'budget.grants',
    ...['executionId', 'role', 'round', 'attempt', 'measurement', 'tokens', 'cost'].map(key => `activities.*.${key}`),
  ].map(key => `works.*.${key}`),
  ...counters,
  ...['total', 'page', 'resources', 'environmentBuilds', 'at', 'limitations', 'slots', 'triage'],
]);

function usageOf(view: UsageView): Html {
  return html`<h1>${view.scope === 'installation' ? 'Uso da instalação' : 'Uso do Trabalho'}</h1>
    <p class="note">Uso observado às ${view.at}. Custo: estimativa do SDK, não fatura.</p>
    ${view.works.map(workOf)}
    <h2>Total desta página</h2>
    <table class="t">
      <thead>
        <tr>
          <th></th>
          <th>Medição</th>
          <th>Atividades</th>
          ${tokenColumns}
        </tr>
      </thead>
      <tbody>
        ${aggregateRow('Total', view.total)}
      </tbody>
    </table>
    ${buildsOf(view.environmentBuilds)}
    <p class="note">Recursos do adapter: não observado · <code>${view.resources.code}</code> ${view.resources.state} · ${view.resources.note}</p>
    ${pagerOf(view)}
    <ul class="note">
      ${view.limitations.map(item => html`<li>${item}</li>`)}
    </ul>
    ${fullData(view, placed)}`;
}

async function answer(request: UsageRequest, query: Envelope['payload']): Promise<Html> {
  const response = await request.inspect(query);
  const payload = response.payload as Record<string, unknown>;
  if (response.kind === 'view' && payload.kind === 'usage') return usageOf(payload as unknown as UsageView);
  return html`<p class="note bad"><code>${String(payload.code ?? payload.kind)}</code> ${String(payload.nextStep ?? '')}</p>`;
}

export const workUsage: UsageScreen = {
  title: 'Uso do Trabalho',
  refresh: 'on',
  render: request => answer(request, { kind: 'usage', work_id: decoded(request.match[1]!) }),
};

export const installationUsage: UsageScreen = {
  title: 'Uso da instalação',
  refresh: 'on',
  render: request => {
    const cursor = request.query.get('cursor') ?? '';
    return answer(request, { kind: 'usage', ...(/^\d+$/.test(cursor) ? { cursor: Number(cursor) } : {}) });
  },
};
