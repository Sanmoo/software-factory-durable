import type { ControlStatus } from '../control/index.js';
import { html, type Html } from './html.js';

type Repository = ControlStatus['polling']['repositories'][number];
type RefusedTicket = NonNullable<Repository['refusals']>['tickets'][number];

/** A link to GitHub; anything that is not an https address stays plain text, so a stored address never runs as a script. */
const external = (url: string | null, text: Html | string): Html => (url?.startsWith('https://') ? html`<a href="${url}">${text}</a>` : html`${text}`);

function pullRequests({ pullRequests, morePullRequests }: RefusedTicket): Html {
  return html` · PRs
  ${pullRequests.map(pull => html` ${external(pull.url, `#${pull.number}`)} <span class="chip">${pull.state}${pull.merged ? ', mergeado' : null}</span>`)}
  ${morePullRequests > 0 ? html` e mais ${morePullRequests}` : null}`;
}

function row(repository: string, refused: RefusedTicket): Html {
  const { ticket, notice } = refused;
  return html`<li>
    <b>${refused.nextStep}</b> <span class="chip">${refused.code}</span> ${external(ticket.url, `${repository}#${ticket.number}`)}
    <small>admissão recusada desde <span>${refused.since}</span>, lida em <span>${refused.observedAt}</span></small>
    ${pullRequests(refused)} · Aviso ${notice ? external(notice.url, html`<b>${notice.state}</b>`) : html`<b>não registrado</b>`}
  </li>`;
}

/**
 * The Tickets whose admission `status` lists as refused, by repository, as rows of the operator's turn. `status` bounds the list, never the
 * total: the Tickets it leaves out are counted, and `status` stays the whole list.
 */
export function refusedTickets(status: ControlStatus): Html[] {
  return (status.polling?.repositories ?? []).flatMap(({ repository, refusals }) => {
    if (!refusals) return [];
    const left = refusals.total - refusals.tickets.length;
    return [
      ...refusals.tickets.map(refused => row(repository, refused)),
      ...(left > 0
        ? [
            html`<li class="note warn">
              Esta lista mostra ${refusals.tickets.length} de ${refusals.total} Tickets recusados de ${repository}: ${left} ficaram de fora, e a lista completa
              está em <code>./factory status --json</code>.
            </li>`,
          ]
        : []),
    ];
  });
}
