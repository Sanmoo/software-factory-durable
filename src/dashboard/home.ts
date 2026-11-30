import type { ControlStatus, ListView } from '../control/index.js';
import type { Envelope } from '../protocol/index.js';
import { dimensions } from './dimensions.js';
import { fullData } from './full-data.js';
import { html, type Html } from './html.js';

type ListWork = ListView['works'][number];
type Turn = 'Sua vez' | 'Vez da fábrica' | 'Encerrados';

/** Whose turn a Work is, by its result and the phase `list` gives, evaluated in this order. */
export function turn({ result, phase }: ListWork): Turn {
  if (result === 'delivered' || result === 'cancelled') return 'Encerrados';
  if (result === 'closed-unmerged' || phase.code === 'awaiting-answer' || phase.code === 'blocked') return 'Sua vez';
  return phase.code === 'awaiting-human' && phase.waitingFor === 'human-review-and-merge' ? 'Sua vez' : 'Vez da fábrica';
}

const labels: Record<string, string> = {
  executing: 'Executando',
  reviewing: 'Em review',
  queued: 'Na fila',
  'queued-repair': 'Na fila de reparo',
  'awaiting-answer': 'Aguardando resposta',
  'awaiting-human': 'Aguardando revisão humana',
  blocked: 'Bloqueado',
  idle: 'Parado',
  delivered: 'Entregue',
};
const results: Record<string, string> = { cancelled: 'Cancelado', 'closed-unmerged': 'PR fechado sem merge' };

/** The row title: the controller's next step, otherwise a label of the result or of the phase (the code itself when unknown). */
const title = ({ result, phase }: ListWork) => phase.nextStep ?? results[result] ?? labels[phase.code] ?? phase.code;

function row(work: ListWork): Html {
  return html`<li>
    <b>${title(work)}</b> <span class="chip">${work.phase.code}</span> <a href="/works/${encodeURIComponent(work.work_id)}">${work.work_id}</a>
    <small>${work.ticket.repository}#${work.ticket.number}</small>
    ${dimensions(work, work.phase)
      .filter(dimension => !dimension.neutral)
      .map(dimension => html` · ${dimension.name} <b>${dimension.value}</b>`)}
  </li>`;
}

export const maxPages = 10;

/** What the main screen shows of `status` and `list` in its designed place; everything else goes to "Instalação". */
const placed = new Set([
  ...['paused', 'dispatch', 'dispatchReason', 'slots', 'queues', 'impediments.works', 'questions.open', 'delivery.cleanup.pending'].map(path => `status.${path}`),
  ...['kind', 'paused', 'dispatch', 'dispatchReason', 'slots', 'queues', 'works', 'page'].map(path => `list.${path}`),
]);

// Typed by its place in `routes`, which imports it: importing `Screen` back would be a cycle.
/** `/`: the Works by whose turn it is, from `list` followed up to ten pages, then the "Instalação" block. */
export const home = {
  title: 'De quem é a vez',
  refresh: 'on' as const,
  async render({ status, inspect }: { status: ControlStatus; inspect(query: Envelope['payload']): Promise<Envelope> }): Promise<Html> {
    const pages: ListView[] = [];
    for (let cursor: number | null = 0; cursor !== null && pages.length < maxPages;) {
      const response = await inspect(cursor ? { kind: 'list', cursor } : { kind: 'list' });
      if (response.kind !== 'view') return html`<p class="note bad">${String(response.payload.code)}: ${String(response.payload.nextStep)}</p>`;
      pages.push(response.payload as unknown as ListView);
      cursor = pages.at(-1)!.page.nextCursor;
    }
    const [first, last] = [pages[0]!, pages.at(-1)!];
    const works = pages.flatMap(page => page.works);
    const groups: Turn[] = ['Sua vez', 'Vez da fábrica', 'Encerrados'];
    return html`${
      last.page.nextCursor !== null
        ? html`<p class="note warn">
            Esta lista incompleta mostra ${works.length} de ${last.page.total} Trabalhos: ${maxPages} páginas não chegaram ao fim, e os mais recentes ficaram de
            fora.
          </p>`
        : null
    }
    ${groups.map(
      group =>
        html`<h2>${group}</h2>
          <ul>
            ${works.filter(work => turn(work) === group).map(row)}
          </ul>`,
    )}
    ${fullData({ status, list: first }, placed, 'Instalação')}`;
  },
};
