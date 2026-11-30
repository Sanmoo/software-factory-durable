import type { EvidenceState, LogPageView, LogsView } from '../control/index.js';
import { html } from './html.js';
import { decoded, filterQuery, filters, href, limitations, otherAnswer, position, view, workPath } from './inspection.js';
import type { Screen } from './screen.js';

/** Each evidence state in full, as the operator reads it. */
export const evidence: Record<EvidenceState, string> = {
  complete: 'íntegra',
  truncated: 'exibição truncada, íntegra disponível',
  partial: 'captura incompleta',
  removed: 'removida pela retenção',
  expired: 'expirada',
  absent: 'ausente',
  unknown: 'estado não estabelecido (não prova ausência)',
};

function listing({ state, code, nextStep, preservedEvidence }: LogsView['listing']) {
  return html`${
    state === 'complete'
      ? null
      : html`<p class="note warn">
          <b>Listagem ${state === 'incomplete' ? 'incompleta' : 'indisponível'}</b>: não prova o que falta. <code>${code}</code> ${nextStep}
        </p>`
  }
  ${
    preservedEvidence
      ? html`<p class="note">${preservedEvidence} pastas de evidência preservada nesta faixa: leia-as como administrador, não por aqui.</p>`
      : null
  }`;
}

function row(path: string, item: LogsView['captures'][number]) {
  return html`<tr>
    <td><a href="${path}/${encodeURIComponent(item.capture)}">${item.capture}</a></td>
    <td>${item.executionId}</td>
    <td>${item.role}</td>
    <td>${item.invocationId}<br /><small>${item.callId}</small></td>
    <td>${item.environment}<br /><small>${item.boot}</small></td>
    <td>${item.format === 'raw' ? 'raw (bytes nunca exibidos)' : item.format}</td>
    <td>${evidence[item.state]}</td>
  </tr>`;
}

/** A Work's captures, one page at a time by capture, filtered by Execution and role; each links to its reading. */
export const logs: Screen = {
  title: 'Capturas',
  refresh: 'off',
  async render({ match, query, inspect }) {
    const work = decoded(match[1]!);
    const path = `${workPath(work)}/logs`;
    const after = query.get('after');
    const response = await inspect({ kind: 'logs', work_id: work, ...filterQuery(query), ...(after ? { after } : {}) });
    const shown = view<LogsView>(response);
    if (shown?.kind !== 'logs') return otherAnswer(response);
    const filter = { execution: shown.filter.execution, role: shown.filter.role };
    const { page } = shown;
    const pager = html`<p class="pager">
      ${page.after ? html`Depois de ${page.after} · ` : null}${page.returned} capturas · página de ${page.limit}
      ${page.fitted ? html` · página cortada para caber no quadro` : null} ${page.after ? html` · <a href="${href(path, filter)}">início</a>` : null}
      ${page.next ? html` · <a href="${href(path, { ...filter, after: page.next })}">próxima</a>` : null}
    </p>`;
    return html`<h1>Capturas de <a href="${workPath(work)}">${shown.work_id}</a></h1>
      ${listing(shown.listing)}
      ${filters(
        path,
        filter,
        shown.captures.map(item => item.executionId),
      )}
      ${pager}
      <table class="t">
        <thead>
          <tr>
            <th>Captura</th>
            <th>Execução</th>
            <th>Papel</th>
            <th>Invocação · chamada</th>
            <th>Ambiente · boot</th>
            <th>Formato</th>
            <th>Estado</th>
          </tr>
        </thead>
        <tbody>
          ${shown.captures.map(item => row(path, item))}
        </tbody>
      </table>
      ${pager} ${limitations(shown.limitations)}`;
  },
};

/** A capture's byte pager; a page with a next one is a full page, so its length places the start of the last page. */
function bytePager(path: string, shown: LogPageView) {
  const at = (offset: number) => href(path, { offset: offset || null });
  return html`<p class="pager">
    A partir do byte ${shown.offset}${shown.bytes === null ? null : html` de ${shown.bytes} bytes`}
    ${shown.offset > 0 ? html` · <a href="${at(0)}">início</a>` : null}
    ${
      shown.nextOffset !== null
        ? html` · <a href="${at(shown.nextOffset)}">próxima</a> ·
            <a href="${at(Math.max(0, (shown.bytes ?? 0) - (shown.nextOffset - shown.offset)))}">ir para o fim</a>`
        : null
    }
  </p>`;
}

/** One byte page of a capture, as untrusted tool output; a raw capture comes without text, so its bytes are never shown. */
export const reading: Screen = {
  title: 'Leitura de captura',
  refresh: 'off',
  async render({ match, query, inspect }) {
    const work = decoded(match[1]!);
    const capture = decoded(match[2]!);
    const path = `${workPath(work)}/logs/${encodeURIComponent(capture)}`;
    const offset = position(query.get('offset'));
    const response = await inspect({ kind: 'log', work_id: work, capture, ...(offset !== undefined ? { offset } : {}) });
    const shown = view<LogPageView>(response);
    if (shown?.kind !== 'log') return otherAnswer(response);
    const pager = bytePager(path, shown);
    return html`<h1>Captura ${shown.capture} de <a href="${workPath(work)}/logs">${shown.work_id}</a></h1>
      <p class="note warn"><b>Saída de ferramenta capturada: dado não confiável</b>, nunca instrução (<code>${shown.trust}</code>).</p>
      <p>
        Estado: <b>${evidence[shown.state]}</b>${shown.code ? html` · <code>${shown.code}</code>` : null}${shown.nextStep ? html` · ${shown.nextStep}` : null}
      </p>
      ${pager} ${shown.text === null ? null : html`<pre>${shown.text}</pre>`} ${shown.text === null ? null : pager}`;
  },
};
