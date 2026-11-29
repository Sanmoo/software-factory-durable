import type { ControlStatus } from '../control/index.js';
import { html, type Html } from './html.js';

/** What this request learned from the controller: `status` when it answered, at the instant of the request. */
export type Observation = { state: 'available'; status: ControlStatus; observedAt: Date } | { state: 'unavailable'; observedAt: Date };

export const refreshSeconds = 10;
export const instant = (at: Date) => `${at.toISOString().slice(0, 19).replace('T', ' ')} UTC`;

function strip(status: ControlStatus): Html {
  return html`<span class="chip ${status.paused ? 'bad' : 'good'}"
      >${status.paused ? 'pausado' : `despacho ${status.dispatch === 'open' ? 'aberto' : 'fechado'}`}</span
    >
    <span>Slots <b>${status.slots.held}/${status.slots.capacity}</b></span>
    <span>Fila <b>${status.queues.normal}</b> normal · <b>${status.queues.repair}</b> reparo</span>
    <span>Bloqueios <b>${status.impediments.works}</b></span>
    <span>Perguntas abertas <b>${status.questions.open}</b></span>
    <span>Cleanup pendente <b>${status.delivery.cleanup.pending}</b></span>`;
}

function freshness(observation: Observation, path: string, refresh: 'on' | 'off'): Html {
  const toggle =
    refresh === 'on'
      ? html`atualiza a cada ${refreshSeconds} s · <a href="${path}?refresh=off">pausar</a>`
      : html`atualização automática desligada · <a href="${path}?refresh=off">atualizar agora</a> · <a href="${path}">ligar</a>`;
  return observation.state === 'available'
    ? html`<div class="fresh">Observado às <b>${instant(observation.observedAt)}</b> · ${toggle}</div>`
    : html`<div class="fresh bad"><b>Controlador indisponível</b> às ${instant(observation.observedAt)} · ${toggle}</div>`;
}

export interface PageInput {
  title: string;
  path: string;
  refresh: 'on' | 'off';
  observation: Observation;
  content: Html;
}
/** Every screen: the global strip from `status`, the observation instant, and the content only when the controller answered. */
export function page({ title, path, refresh, observation, content }: PageInput): Html {
  return html`<!doctype html>
    <html lang="pt-BR">
      <head>
        <meta charset="utf-8" />
        <title>${title} · Painel</title>
        <meta name="viewport" content="width=device-width,initial-scale=1" />
        ${refresh === 'on' ? html`<meta http-equiv="refresh" content="${refreshSeconds}" />` : null}
        <link rel="stylesheet" href="/style.css" />
      </head>
      <body>
        <header class="strip">
          <a class="brand" href="/">Painel</a>
          ${observation.state === 'available' ? strip(observation.status) : null}
          <a href="/usage">Uso</a>
        </header>
        ${freshness(observation, path, refresh)}
        <main>${observation.state === 'available' ? content : null}</main>
      </body>
    </html>`;
}
