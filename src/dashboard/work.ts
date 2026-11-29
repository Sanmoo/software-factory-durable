import type { LogsView, ShowView, UsageView } from '../control/index.js';
import type { Envelope } from '../protocol/index.js';
import { dimensions } from './dimensions.js';
import { fullData } from './full-data.js';
import { html, type Html } from './html.js';

type WorkShow = Extract<ShowView, { kind: 'work' }>;
type Execution = WorkShow['chain']['executions'][number];
type WorkUsage = UsageView['works'][number];

/** Seconds as the operator reads them: "1h 6min", "12min". */
export function readable(seconds: number): string {
  const minutes = Math.floor(seconds / 60);
  return minutes >= 60 ? `${Math.floor(minutes / 60)}h ${minutes % 60}min` : `${minutes}min`;
}

const view = <T>(response: Envelope): T | undefined => (response.kind === 'view' ? (response.payload as unknown as T) : undefined);

function duration(execution: Execution): string {
  if (execution.duration === 'running') return 'em curso';
  const { startedAt, endedAt } = execution;
  return startedAt && endedAt ? readable((Date.parse(endedAt) - Date.parse(startedAt)) / 1000) : execution.duration;
}

/** Tokens of one Execution: exact when every activity was measured, "≥" when some was, unavailable (never zero) when none was. */
function tokens(execution: Execution, usage: WorkUsage | undefined): string {
  const activities = usage?.activities.filter(activity => activity.executionId === execution.executionId) ?? [];
  const measured = activities.filter(activity => activity.tokens);
  if (!measured.length) return 'indisponível';
  const total = measured.reduce((sum, activity) => sum + activity.tokens!.total, 0);
  return activities.every(activity => activity.measurement === 'complete') ? String(total) : `≥ ${total}`;
}

/** Boot time of one Execution's boots: "≥" while some boot is running or unknown, unavailable when the sandbox reported none. */
function boot(execution: Execution, usage: WorkUsage | undefined): string {
  const boots = usage?.boots?.items.filter(item => item.boot === execution.boot && item.state !== 'not-run') ?? [];
  if (!boots.length) return 'indisponível';
  const seconds = boots.reduce((sum, item) => sum + (item.seconds ?? 0), 0);
  return `${boots.some(item => item.state !== 'measured') ? '≥ ' : ''}${readable(seconds)}`;
}

function reviews(execution: Execution): Html {
  return html`${execution.reviews.map(
    review =>
      html`<p>
        Review rodada ${review.round} (${review.kind}, tentativa ${review.attempt}): ${review.conclusion ?? 'em curso'}
        ${review.reviewers.map(reviewer => html` · ${reviewer.role} ${reviewer.state} ${reviewer.conclusion}`)}
      </p>`,
  )}`;
}

function entry(base: string, execution: Execution, usage: WorkUsage | undefined, logs: LogsView | undefined): Html {
  const captures = logs?.captures.filter(capture => capture.executionId === execution.executionId) ?? [];
  return html`<li>
    <time>${execution.startedAt}</time>
    <div>
      Execução <b>${execution.executionId}</b> · ${execution.purpose} · ${execution.mode}
      <p>
        <span class="chip">${execution.state}</span> resultado ${execution.outcome ?? '—'} · duração ${duration(execution)} · tokens ${tokens(execution, usage)}
        · boot ${boot(execution, usage)}
      </p>
      ${reviews(execution)}
      <p>
        ${captures.map(
          capture =>
            html`<a href="${base}/logs/${encodeURIComponent(capture.capture)}">${capture.role}: <code>${capture.callId}</code></a> ${capture.state} · `,
        )}
        <a href="${base}/history?execution=${encodeURIComponent(execution.executionId)}">histórico desta Execução</a>
      </p>
    </div>
  </li>`;
}

function omitted(base: string, left: WorkShow['omitted']): Html | null {
  if (!left) return null;
  return html`<p class="note warn">
    Ficaram de fora para caber no quadro:
    ${[`${left.history} entradas do histórico`, `${left.previousExecutions} Execuções anteriores`, `${left.questions} Perguntas`].join(', ')}. Veja o
    <a href="${base}/history">Histórico</a>. ${left.nextSteps.join(' ')}
  </p>`;
}

function questions(show: WorkShow): Html | null {
  if (!show.questions.length) return null;
  return html`<h2>Perguntas</h2>
    <ul>
      ${show.questions.map(
        question =>
          html`<li>
            <b>${question.questionId}</b> ${question.state} · publicação ${question.publication.state}
            ${question.publication.comment ? html`· <a href="${question.publication.comment.url}">comentário</a>` : null}
            <p>${question.content.question}</p>
          </li>`,
      )}
    </ul>`;
}

const executionPath = 'chain.executions.*.';
const reviewPath = `${executionPath}reviews.*.`;
/** What the detail shows in its designed place; `work.history` is the History screen's. Everything else goes to "Dados completos". */
const placed = new Set([
  'kind',
  'work.history',
  ...['work_id', 'cycle', 'admittedAt', 'repository.repository'].map(path => `work.${path}`),
  'chain.ticket.url',
  'chain.phase.code',
  ...['executionId', 'purpose', 'mode', 'state', 'outcome', 'startedAt'].map(path => executionPath + path),
  ...['round', 'kind', 'attempt', 'conclusion', 'reviewers.*.role', 'reviewers.*.state', 'reviewers.*.conclusion'].map(path => reviewPath + path),
  ...['questionId', 'state', 'publication.state', 'publication.comment.url', 'content.question'].map(path => `questions.*.${path}`),
  ...['history', 'previousExecutions', 'questions', 'nextSteps'].map(path => `omitted.${path}`),
]);

function detail(base: string, show: WorkShow, usage: UsageView | undefined, logs: LogsView | undefined): Html {
  const { work, chain } = show;
  const workUsage = usage?.works[0];
  return html`<h1>
      Trabalho ${work.work_id} <small><a href="${chain.ticket.url}">Ticket</a> · ciclo ${work.cycle}</small>
    </h1>
    <dl class="kv">
      ${dimensions(show.work, chain.phase).map(
        dimension =>
          html`<dt>${dimension.name}</dt>
            <dd><b>${dimension.value}</b> <small>${dimension.note}</small></dd>`,
      )}
    </dl>
    ${omitted(base, show.omitted)}
    <ol>
      <li><time>${work.admittedAt}</time> Admitido · ${work.repository.repository} ciclo ${work.cycle}</li>
      ${chain.executions.map(execution => entry(base, execution, workUsage, logs))}
      <li><time>agora</time> <b>${chain.phase.nextStep ?? chain.phase.code}</b> <code>${chain.phase.code}</code></li>
    </ol>
    ${questions(show)}
    <p><a href="${base}/history">Histórico completo</a> · <a href="${base}/logs">Todas as capturas</a> · <a href="${base}/usage">Uso por papel</a></p>
    ${fullData(show, placed)}`;
}

function gone(show: Exclude<ShowView, WorkShow>): Html {
  return show.kind === 'work-not-found'
    ? html`<h1>Trabalho ${show.work_id} não encontrado</h1>
        <p>${show.nextStep}</p>`
    : html`<h1>Trabalho ${show.work_id} esquecido</h1>
        <p>O histórico deste Trabalho foi apagado; resta só a memória mínima do ciclo.</p>
        <p>Não recuperável: ${show.notRecoverable.join(', ')}</p>
        <p>${show.nextStep}</p>
        ${fullData(show, new Set(['kind', 'work_id', 'notRecoverable', 'nextStep']))}`;
}

function decoded(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

// Typed by its place in `routes`, which imports it: importing `Screen` back would be a cycle.
/** `/works/<work>`: the six dimensions, the timeline of Executions, the Questions and the links to history, captures and Usage. */
export const workDetail = {
  title: 'Trabalho',
  refresh: 'on' as const,
  async render({ match, inspect }: { match: RegExpMatchArray; inspect(query: Envelope['payload']): Promise<Envelope> }): Promise<Html> {
    const work_id = decoded(match[1]!);
    const base = `/works/${encodeURIComponent(work_id)}`;
    const response = await inspect({ kind: 'show', work_id });
    const show = view<ShowView>(response);
    if (!show) return html`<p class="note bad">${String(response.payload.code)}: ${String(response.payload.nextStep)}</p>`;
    if (show.kind !== 'work') return gone(show);
    const [usage, logs] = await Promise.all([inspect({ kind: 'usage', work_id }), inspect({ kind: 'logs', work_id })]);
    return detail(base, show, view<UsageView>(usage), view<LogsView>(logs));
  },
};
