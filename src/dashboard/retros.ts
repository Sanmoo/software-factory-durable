// The Retro screens of the Painel: the Retros of the Installation from the newest to the oldest, and one Retro with its report as text.
// Read-only like the rest: every fact comes from the controller's Retro views, and the report is shown as the text it is.
import type { RetroSummaryView, RetrosView, RetroView } from '../control/index.js';
import type { Envelope } from '../protocol/index.js';
import { fullData } from './full-data.js';
import { html, type Html } from './html.js';
import { decoded, otherAnswer, view } from './inspection.js';
import type { Screen, ScreenRequest } from './screen.js';

/** Each Retro state as the Operator reads it; the code stays beside it. */
const retroStates: Record<RetroSummaryView['state'], string> = {
  queued: 'Na fila',
  investigating: 'Em investigação',
  publishing: 'Em publicação',
  completed: 'Concluída',
  failed: 'Falhou',
};

/** When the Retro ran: its start, or where an older record has none, the end or the registration; the report dates it the same way. */
const ranAt = (retro: RetroSummaryView) => retro.startedAt ?? retro.endedAt ?? retro.registeredAt;

function counts(retro: RetroSummaryView): Html {
  const { published, unpublished } = retro.candidateCounts;
  return html`publicados <b>${published}</b> · não publicados <b>${unpublished}</b>`;
}

function state(retro: RetroSummaryView): Html {
  return html`<span class="chip">${retro.state}</span> ${retroStates[retro.state] ?? retro.state}`;
}

function row(retro: RetroSummaryView): Html {
  return html`<tr>
    <td><a href="/retros/${encodeURIComponent(retro.retro_id)}">#${retro.sequence}</a> <small>${retro.retro_id}</small></td>
    <td>${retro.repository}</td>
    <td><time>${ranAt(retro)}</time></td>
    <td>${state(retro)}</td>
    <td>${retro.code ?? '—'}</td>
    <td>${counts(retro)}</td>
  </tr>`;
}

/** `/retros`: the Retros of the Installation from the newest to the oldest, each one leading to its page. */
export const retros: Screen = {
  title: 'Retros',
  refresh: 'on',
  async render({ inspect }) {
    const response = await inspect({ kind: 'retros' });
    const shown = view<RetrosView>(response);
    if (shown?.kind !== 'retros') return otherAnswer(response);
    const ordered = [...shown.retros].sort((a, b) => b.sequence - a.sequence);
    if (!ordered.length)
      return html`<h1>Retros</h1>
        <p class="note">${shown.nextStep}</p>`;
    return html`<h1>Retros</h1>
      <p class="note">Da mais recente para a mais antiga.</p>
      <table class="t">
        <thead>
          <tr>
            <th>Retro</th>
            <th>Repositório</th>
            <th>Quando rodou</th>
            <th>Estado</th>
            <th>Código</th>
            <th>Candidatos</th>
          </tr>
        </thead>
        <tbody>
          ${ordered.map(row)}
        </tbody>
      </table>`;
  },
};

/** What the Retro page places; the report has its own block and everything else goes to "Dados completos". */
const placed = new Set([
  'retro_id',
  'sequence',
  'repository',
  'state',
  'code',
  'registeredAt',
  'startedAt',
  'endedAt',
  'leavesReport',
  'candidateCounts',
  'report',
]);

/**
 * The report as the Operator reads it: the Retro's view already says whether it leaves a report (the same rule decides whether the Control
 * stores one), so a null text of a Retro that leaves one shows as not available, never as an error, and a Retro that leaves none shows no
 * report at all.
 */
function reportOf(retro: RetroSummaryView): Html {
  if (retro.report !== null && retro.report !== undefined)
    return html`<h2>Relatório da Retro</h2>
      <pre>${retro.report}</pre>`;
  if (retro.leavesReport)
    return html`<h2>Relatório da Retro</h2>
      <p class="note warn">Relatório não disponível.</p>`;
  return html``;
}

function when(at: string | null): Html {
  return at === null ? html`—` : html`<time>${at}</time>`;
}

function detailPage(retro: RetroSummaryView): Html {
  return html`<h1>
      Retro #${retro.sequence} <small><code>${retro.retro_id}</code></small>
    </h1>
    <dl class="kv">
      <dt>Repositório</dt>
      <dd>${retro.repository}</dd>
      <dt>Estado</dt>
      <dd>${state(retro)}</dd>
      <dt>Código</dt>
      <dd>${retro.code ?? '—'}</dd>
      <dt>Registrada em</dt>
      <dd><time>${retro.registeredAt}</time></dd>
      <dt>Quando rodou</dt>
      <dd>${when(retro.startedAt)}</dd>
      <dt>Encerrada em</dt>
      <dd>${when(retro.endedAt)}</dd>
      <dt>Candidatos</dt>
      <dd>${counts(retro)}</dd>
    </dl>
    ${reportOf(retro)} ${fullData(retro, placed)}`;
}

function notFound(shown: Extract<RetroView, { kind: 'retro-not-found' }>): Html {
  return html`<h1>Retro ${shown.retro_id} não encontrada</h1>
    <p>${shown.nextStep}</p>`;
}

type ReportPage = NonNullable<RetroSummaryView['reportPage']>;

const reportText = (text: string | null | undefined): string | null => text ?? null;
const reportPiece = (text: string | null | undefined): string => text ?? '';
const pageOf = (page: ReportPage | null | undefined): ReportPage | null => page ?? null;
/** A page that asks for itself again would repeat forever: a next page always starts after the page it came from. */
const stalled = (page: ReportPage | null): boolean => page !== null && page.nextOffset !== null && page.nextOffset <= page.offset;

/** The whole stored report of one Retro: the detail view pages it, and the Painel joins the pages in order. */
async function wholeReport(
  retro_id: string,
  first: Extract<RetroView, { kind: 'retro' }>,
  inspect: ScreenRequest['inspect'],
): Promise<{ retro: RetroSummaryView } | { response: Envelope }> {
  let report = reportText(first.retro.report);
  let page = pageOf(first.retro.reportPage);
  if (report === null) return { retro: { ...first.retro, report: null, reportPage: null } };
  while (page !== null && page.nextOffset !== null) {
    const response = await inspect({ kind: 'retro', retro_id, reportOffset: page.nextOffset });
    const next = view<RetroView>(response);
    if (next?.kind !== 'retro') return { response };
    report += reportPiece(next.retro.report);
    page = pageOf(next.retro.reportPage);
    if (stalled(page)) break;
  }
  return { retro: { ...first.retro, report, reportPage: page } };
}

/** `/retros/<id>`: one Retro's state, code, instants, Candidate counts and its report as text; the rest is in "Dados completos". */
export const retroDetail: Screen = {
  title: 'Retro',
  refresh: 'off',
  async render({ match, inspect }) {
    const retro_id = decoded(match[1]!);
    const response = await inspect({ kind: 'retro', retro_id });
    const found = view<RetroView>(response);
    if (found?.kind === 'retro-not-found') return notFound(found);
    if (found?.kind !== 'retro') return otherAnswer(response);
    const full = await wholeReport(retro_id, found, inspect);
    if ('response' in full) return otherAnswer(full.response);
    return detailPage(full.retro);
  },
};
