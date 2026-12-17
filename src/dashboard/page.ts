import type { ControlStatus } from '../control/index.js';
import { instant, isImpediment } from './dimensions.js';
import { html, type Html } from './html.js';

/**
 * What this request learned from the controller, at the instant of the request: `status` when it answered (and `restartedAt` when
 * this very cycle saw a new run replace another), otherwise why not, since when, and the last good `status` if there ever was one.
 */
export type Observation =
  | { state: 'available'; status: ControlStatus; observedAt: Date; restartedAt?: Date }
  | { state: 'unavailable' | 'incompatible'; observedAt: Date; since: Date; last?: { status: ControlStatus; observedAt: Date } };

export const refreshSeconds = 10;

/** The impediments of the open Works, each one counted (a Work with two counts twice); an open Question counts among the open Questions instead. */
const impedimentCount = (status: ControlStatus) =>
  Object.entries(status.impediments.codes).reduce((total, [code, count]) => total + (isImpediment(code) ? count : 0), 0);

function strip(status: ControlStatus): Html {
  return html`<span class="chip ${status.paused ? 'bad' : 'good'}"
      >${status.paused ? 'pausado' : `despacho ${status.dispatch === 'open' ? 'aberto' : 'fechado'}`}${
        status.dispatchReason ? html` <code>${status.dispatchReason}</code>` : null
      }</span
    >
    <span
      >Slots <b>${status.slots.held}/${status.slots.capacity}</b>${status.slots.adapters.map(
        item => html` · ${item.adapter} <b>${item.held}/${item.capacity}</b>`,
      )}</span
    >
    <span>Fila <b>${status.queues.normal}</b> normal · <b>${status.queues.repair}</b> reparo</span>
    <span>Bloqueios <b>${impedimentCount(status)}</b></span>
    <span>Perguntas abertas <b>${status.questions.open}</b></span>
    <span>Cleanup pendente <b>${status.delivery.cleanup.pending}</b></span>`;
}

/** This page with its query kept and `refresh` set, so a toggle never loses a filter or a page position. */
function withRefresh(path: string, query: URLSearchParams, refresh: 'on' | 'off'): string {
  const kept = new URLSearchParams(query);
  kept.set('refresh', refresh);
  return `${path}?${kept}`;
}

function freshness(observation: Observation, path: string, query: URLSearchParams, refresh: 'on' | 'off'): Html {
  const toggle =
    refresh === 'on'
      ? html`atualiza a cada ${refreshSeconds} s · <a href="${withRefresh(path, query, 'off')}">pausar</a>`
      : html`atualização automática desligada · <a href="${withRefresh(path, query, 'off')}">atualizar agora</a> ·
          <a href="${withRefresh(path, query, 'on')}">ligar</a>`;
  if (observation.state === 'available')
    return html`<div class="fresh">
      Observado às <b>${instant(observation.observedAt)}</b>
      ${observation.restartedAt ? html` · controlador reiniciado às <b>${instant(observation.restartedAt)}</b>` : null} · ${toggle}
    </div>`;
  const why =
    observation.state === 'unavailable'
      ? html`<b>Controlador indisponível</b> desde <b>${instant(observation.since)}</b>`
      : html`<b>Controlador incompatível ou caiu durante a consulta; reinicie o <code>factory web</code> da release atual</b>`;
  const last = observation.last
    ? html`mostrando a última observação, de <b>${instant(observation.last.observedAt)}</b>`
    : html`<b>Sem observação</b>: nenhuma resposta do controlador desde que o Painel iniciou`;
  return html`<div class="fresh bad">${why} · ${last} · ${toggle}</div>`;
}

export interface PageInput {
  title: string;
  path: string;
  /** The request's query string, kept by the refresh toggles. */
  query?: URLSearchParams;
  refresh: 'on' | 'off';
  observation: Observation;
  content: Html;
}
/** Every screen: the global strip from `status`, the controller's state and observation instant, and the content when there is one. */
export function page({ title, path, query = new URLSearchParams(), refresh, observation, content }: PageInput): Html {
  // While the controller is out, the last good copy is shown dimmed; the server passes content only for the screen that keeps one.
  const shown =
    observation.state === 'available' ? { status: observation.status, stale: false } : observation.last && { status: observation.last.status, stale: true };
  return html`<!doctype html>
    <html lang="pt-BR">
      <head>
        <meta charset="utf-8" />
        <title>${title} · Painel</title>
        <meta name="viewport" content="width=device-width,initial-scale=1" />
        ${refresh === 'on' ? html`<meta http-equiv="refresh" content="${refreshSeconds}" />` : null}
        <link rel="stylesheet" href="/style.css" />
      </head>
      <body${shown?.stale ? html` class="stale"` : null}>
        <header class="strip">
          <a class="brand" href="/">Painel</a>
          ${shown ? strip(shown.status) : null}
          <a href="/retros">Retros</a>
          <a href="/usage">Uso</a>
        </header>
        ${freshness(observation, path, query, refresh)}
        <main>${shown ? content : null}</main>
      </body>
    </html>`;
}
