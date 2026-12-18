import type { UsageView } from '../control/index.js';
import type { Envelope } from '../protocol/index.js';
import { fullData } from './full-data.js';
import { html, type Html } from './html.js';
import { decoded, otherAnswer, position, readable, view, workPath } from './inspection.js';
import type { Screen, ScreenRequest } from './screen.js';

type WorkUsage = UsageView['works'][number];
type Aggregate = WorkUsage['total'];
type Activity = WorkUsage['activities'][number];
type Boots = NonNullable<WorkUsage['boots']>[number];
type Builds = NonNullable<UsageView['environmentBuilds']>[number];
type Measurement = Aggregate['measurement'];

const measurements: Record<string, string> = { complete: 'completo', partial: 'parcial', unavailable: 'indisponível' };
const bootStates: Record<string, string> = { measured: 'medido', running: 'em execução', unknown: 'desconhecido', 'not-run': 'não rodou' };
const unavailable = 'indisponível';

/** An observed quantity: unavailable is never a zero, and a partial one is a lower bound. */
const amount = (value: number | null | undefined, measurement: Measurement) =>
  measurement === 'unavailable' || value === null || value === undefined ? unavailable : measurement === 'partial' ? `≥ ${value}` : String(value);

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
    <td>${item.activation ?? '—'}</td>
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
          <th>Ativação</th>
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

/** Whole cents, as the operator who pays them reads them. */
const dollars = (value: number) => `US$ ${(Math.round(value * 100) / 100).toFixed(2)}`;

/** The cost ceiling of a Work, with what it covers and the mark of the ceiling that does not protect it. */
function costCeiling(item: WorkUsage['budget']['cost']): Html {
  if (!item) return html`sem teto`;
  const shown: Html[] = [
    html`${dollars(item.spentUsd)} de ${dollars(item.ceilingUsd)} consumido`,
    html`concedido ${dollars(item.grantedUsd)}`,
    html`disponível ${dollars(item.availableUsd)}`,
    html`limite ${dollars(item.limitUsd)}`,
    html`${measurements[item.measurement] ?? item.measurement}`,
  ];
  if (item.ceilingWithoutMeasurement) shown.push(html`<b>teto sem medição</b>`);
  return html`${shown.map((part, at) => (at ? html` · ${part}` : part))}`;
}

function budgetOf({ budget, time }: WorkUsage): Html {
  const counter = (name: string, item: WorkUsage['budget']['corrections'] | undefined) =>
    html`<dt>${name}</dt>
      <dd>${item ? html`${item.consumed} de ${item.effectiveLimit}` : 'sem orçamento'}</dd>`;
  return html`<dl class="kv">
    ${counter('Correções', budget.corrections)}${counter('Recuperações', budget.recoveries)}${counter('Continuações', budget.continuations)}
    <dt>Teto de custo</dt>
    <dd>${costCeiling(budget.cost)}</dd>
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
/** One section per adapter that reports boots, each in its own unit. */
function computeOf(boots: Boots[] | undefined): Html {
  if (!boots)
    return html`<h2>Computação do sandbox</h2>
      <p class="note">Nenhum adapter de Sandbox desta instalação reporta boots.</p>`;
  return html`${boots.map(
    item =>
      html`<h2>Computação do sandbox · ${item.adapter ?? 'adapter não registrado'}</h2>
        ${adapterCompute(item)}`,
  )}`;
}
function adapterCompute(boots: Boots): Html {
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
  return html`<h2><a href="${workPath(work.work_id)}">${work.ticket}</a> <small>${work.work_id}</small></h2>
    ${tokensOf(work)}${budgetOf(work)} ${computeOf(work.boots)}`;
}

function buildsOf(builds: Builds): Html {
  if (builds.status !== 'reported')
    return html`<h2>Builds de base de ambiente · ${builds.adapter}</h2>
      <p class="note">${unavailable} <code>${builds.code}</code></p>`;
  return html`<h2>Builds de base de ambiente · ${builds.adapter}</h2>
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
    // The cost ceiling is drawn whole by the budget block above (its spend, its ceiling, its grant and its mark).
    'budget.cost',
    ...['executionId', 'role', 'activation', 'round', 'attempt', 'measurement', 'tokens', 'cost'].map(key => `activities.*.${key}`),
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
    ${view.environmentBuilds?.map(buildsOf)}
    <p class="note">Recursos do adapter: não observado · <code>${view.resources.code}</code> ${view.resources.state} · ${view.resources.note}</p>
    ${pagerOf(view)}
    <ul class="note">
      ${view.limitations.map(item => html`<li>${item}</li>`)}
    </ul>
    ${fullData(view, placed)}`;
}

async function answer(request: ScreenRequest, query: Envelope['payload']): Promise<Html> {
  const response = await request.inspect(query);
  const usage = view<UsageView>(response);
  return usage?.kind === 'usage' ? usageOf(usage) : otherAnswer(response);
}

export const workUsage: Screen = {
  title: 'Uso do Trabalho',
  refresh: 'on',
  render: request => answer(request, { kind: 'usage', work_id: decoded(request.match[1]!) }),
};

export const installationUsage: Screen = {
  title: 'Uso da instalação',
  refresh: 'on',
  render: request => {
    const cursor = position(request.query.get('cursor'));
    return answer(request, { kind: 'usage', ...(cursor !== undefined ? { cursor } : {}) });
  },
};
