import type { HistoryView } from '../control/index.js';
import { html } from './html.js';
import { decoded, filterQuery, filters, href, limitations, otherAnswer, position, workPath, type Params } from './inspection.js';
import type { Screen } from './screen.js';

type Entry = HistoryView['entries'][number];
const value = (item: unknown) => (typeof item === 'object' && item !== null ? JSON.stringify(item) : String(item));

function row(path: string, filter: Params, { sequence, role, executionId, entry }: Entry) {
  const { at, event, ...rest } = entry as Record<string, unknown>;
  return html`<tr>
    <td class="r">${sequence}</td>
    <td>${String(at)}</td>
    <td><code>${String(event)}</code></td>
    <td>${role ?? 'Trabalho'}</td>
    <td>${executionId ? html`<a href="${href(path, { execution: executionId, role: filter.role })}">${executionId}</a>` : null}</td>
    <td>${Object.entries(rest).map(([key, item]) => html`<small>${key}</small> ${value(item)}<br />`)}</td>
  </tr>`;
}

function pager(path: string, filter: Params, page: HistoryView['page']) {
  const at = (cursor: number | null) => href(path, { ...filter, cursor: cursor || null });
  return html`<p class="pager">
    Posição ${page.cursor} · ${page.returned} entradas de ${page.filtered} filtradas · ${page.total} no histórico · página de ${page.limit}
    ${page.fitted ? html` · página cortada para caber no quadro` : null} ${page.cursor > 0 ? html` · <a href="${at(0)}">início</a>` : null}
    ${
      page.nextCursor !== null
        ? html` · <a href="${at(page.nextCursor)}">próxima</a> · <a href="${at(Math.max(0, page.filtered - page.limit))}">ir para o fim</a>`
        : null
    }
  </p>`;
}

/** A Work's history, one cursor page at a time, filtered by Execution and role. */
export const history: Screen = {
  title: 'Histórico',
  refresh: 'off',
  async render({ match, query, inspect }) {
    const work = decoded(match[1]!);
    const path = `${workPath(work)}/history`;
    const cursor = position(query.get('cursor'));
    const response = await inspect({ kind: 'history', work_id: work, ...filterQuery(query), ...(cursor !== undefined ? { cursor } : {}) });
    const view = response.payload as unknown as HistoryView;
    if (response.kind !== 'view' || view.kind !== 'history') return otherAnswer(response);
    const filter = { execution: view.filter.execution, role: view.filter.role };
    const executions = view.entries.flatMap(entry => (entry.executionId ? [entry.executionId] : []));
    return html`<h1>Histórico de <a href="${workPath(work)}">${view.work_id}</a></h1>
      ${filters(path, filter, executions)} ${pager(path, filter, view.page)}
      <table class="t">
        <thead>
          <tr>
            <th class="r">#</th>
            <th>Instante</th>
            <th>Evento</th>
            <th>Papel</th>
            <th>Execução</th>
            <th>Detalhe</th>
          </tr>
        </thead>
        <tbody>
          ${view.entries.map(entry => row(path, filter, entry))}
        </tbody>
      </table>
      ${pager(path, filter, view.page)} ${limitations(view.limitations)}`;
  },
};
