import type { ListView, ListWorkSummary } from '../control/index.js';
import { dimensions } from './dimensions.js';
import { fullData } from './full-data.js';
import { githubUsage } from './github.js';
import { html, type Html } from './html.js';
import { otherAnswer, unpublishedClaim, workPath } from './inspection.js';
import { refusedTickets } from './refusals.js';
import type { Screen, ScreenRequest } from './screen.js';

type ListWork = ListView<ListWorkSummary>['works'][number];
type Turn = 'Sua vez' | 'Vez da fábrica' | 'Encerrados';

/** Whose turn a Work is, by its result and the phase `list` gives, evaluated in this order. */
export function turn({ result, phase }: ListWork): Turn {
  if (result === 'delivered' || result === 'cancelled') return 'Encerrados';
  if (result === 'closed-unmerged' || phase.code === 'awaiting-answer' || phase.code === 'blocked') return 'Sua vez';
  return phase.code === 'awaiting-human' ? 'Sua vez' : 'Vez da fábrica';
}

const labels: Record<string, string> = {
  executing: 'Executando',
  reviewing: 'Em review',
  queued: 'Na fila',
  'queued-repair': 'Na fila de reparo',
  'awaiting-answer': 'Aguardando resposta',
  'awaiting-human': 'Aguardando revisão humana',
  'awaiting-readiness': 'Aguardando prontidão',
  blocked: 'Bloqueado',
  idle: 'Parado',
  delivered: 'Entregue',
};
const results: Record<string, string> = { cancelled: 'Cancelado', 'closed-unmerged': 'PR fechado sem merge' };

/** The row title: the controller's next step, otherwise a label of the result or of the phase (the code itself when unknown). */
const title = ({ result, phase }: ListWork) => phase.nextStep ?? results[result] ?? labels[phase.code] ?? phase.code;

function row(work: ListWork): Html {
  return html`<li>
    <b>${title(work)}</b> <span class="chip">${work.phase.code}</span> <a href="${workPath(work.work_id)}">${work.work_id}</a>
    <small>${work.ticket.repository}#${work.ticket.number}</small>
    ${dimensions(work, work.phase)
      .filter(dimension => !dimension.neutral)
      .map(dimension => html` · ${dimension.name} <b>${dimension.value}</b>`)}
    ${work.unpublishedClaim ? html` · ${unpublishedClaim(work.unpublishedClaim)}` : null}
  </li>`;
}

export const maxPages = 10;

/** Why nothing is dispatched while the controller applies a Factory definition: the commit and the Slots it still waits for. */
function application(status: ScreenRequest['status']): Html | null {
  const applying = status.factoryDefinitionApplication;
  if (!applying) return null;
  const slots = applying.heldSlots === 1 ? '1 Slot ocupado' : `${applying.heldSlots} Slots ocupados`;
  return html`<p class="note warn">Aplicando a Definição da fábrica ${applying.commit}: a fábrica espera ${slots} e então reinicia.</p>`;
}

/** What the main screen shows of `status` and `list` in its designed place; everything else goes to "Instalação". */
const placed = new Set([
  ...[
    'paused',
    'factoryDefinitionApplication',
    'dispatch',
    'dispatchReason',
    'slots',
    'queues',
    'questions.open',
    'delivery.cleanup.pending',
    'github',
    'polling.repositories.*.refusals',
  ].map(path => `status.${path}`),
  ...['kind', 'paused', 'dispatch', 'dispatchReason', 'slots', 'queues', 'works', 'page'].map(path => `list.${path}`),
]);

/**
 * `/`: the Works by whose turn it is, from `list` followed up to ten pages, with the Tickets whose admission `status` lists as refused in the
 * operator's turn, then the "Instalação" block.
 */
export const home: Screen = {
  title: 'De quem é a vez',
  refresh: 'on',
  async render({ status, inspect }) {
    const pages: ListView<ListWorkSummary>[] = [];
    for (let cursor: number | null = 0; cursor !== null && pages.length < maxPages;) {
      const response = await inspect(cursor ? { kind: 'list', cursor } : { kind: 'list' });
      if (response.kind !== 'view') return otherAnswer(response);
      pages.push(response.payload as unknown as ListView<ListWorkSummary>);
      cursor = pages.at(-1)!.page.nextCursor;
    }
    const [first, last] = [pages[0]!, pages.at(-1)!];
    const works = pages.flatMap(page => page.works);
    const groups: Turn[] = ['Sua vez', 'Vez da fábrica', 'Encerrados'];
    return html`${application(status)}${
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
            ${works.filter(work => turn(work) === group).map(row)} ${group === 'Sua vez' ? refusedTickets(status) : null}
          </ul>`,
    )}
    ${githubUsage(status.github)} ${fullData({ status, list: first }, placed, 'Instalação')}`;
  },
};
