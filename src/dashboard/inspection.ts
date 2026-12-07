import type { WorkView } from '../control/index.js';
import type { Envelope } from '../protocol/index.js';
import { html, type Html } from './html.js';

export type Params = Record<string, string | number | null | undefined>;

/** A Painel path with the given query parameters, in order, leaving out the absent ones. */
export function href(path: string, params: Params = {}): string {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) if (value !== null && value !== undefined) query.set(key, String(value));
  const text = query.toString();
  return text ? `${path}?${text}` : path;
}

/** Seconds as the operator reads them: "1h 6min", "12min 5s", "5s". */
export function readable(seconds: number): string {
  const whole = Math.round(seconds);
  const [hours, minutes, rest] = [Math.floor(whole / 3600), Math.floor((whole % 3600) / 60), whole % 60];
  return hours ? `${hours}h ${minutes}min` : minutes ? `${minutes}min ${rest}s` : `${rest}s`;
}

/** A non-negative integer from the query string, else absent (the controller then starts at the beginning). */
export const position = (value: string | null) => (value !== null && /^\d+$/.test(value) ? Number(value) : undefined);

/** The Execution and role filters the query string asks for (the controller refuses an unknown role). */
export function filterQuery(query: URLSearchParams): { execution?: string; role?: string } {
  const execution = query.get('execution');
  const role = query.get('role');
  return { ...(execution ? { execution } : {}), ...(role ? { role } : {}) };
}

/** A path segment as the route matched it, decoded; a malformed escape is kept as written, so the controller answers not found. */
export function decoded(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

/** The payload of a `view` answer, else absent. */
export const view = <T>(response: Envelope): T | undefined => (response.kind === 'view' ? (response.payload as unknown as T) : undefined);

/** `/works/<work>/...`: the Work id as the route matched it. */
export const workPath = (work: string) => `/works/${encodeURIComponent(work)}`;

/** Filters by Execution and role as links, each keeping the other filter. */
export function filters(path: string, filter: { execution: string | null; role: string | null }, executions: string[]): Html {
  const choice = (label: string, chosen: boolean, params: Params) => (chosen ? html`<b>${label}</b>` : html`<a href="${href(path, params)}">${label}</a>`);
  const known = [...new Set([...executions, ...(filter.execution ? [filter.execution] : [])])];
  return html`<p class="pager">
      Execução: ${choice('todas', filter.execution === null, { role: filter.role })}
      ${known.map(execution => html` · ${choice(execution, filter.execution === execution, { execution, role: filter.role })}`)}
    </p>
    <p class="pager">
      Papel: ${choice('todos', filter.role === null, { execution: filter.execution })}
      ${['builder', 'standards', 'spec'].map(role => html` · ${choice(role, filter.role === role, { execution: filter.execution, role })}`)}
    </p>`;
}

/** An answer that is not the screen's view: a refused query or a Work the controller does not have, with its next step. */
export function otherAnswer(response: Envelope): Html {
  const payload = response.payload as { kind?: string; code?: string; nextStep?: string };
  const what =
    response.kind === 'error'
      ? payload.code
      : payload.kind === 'work-not-found'
        ? 'Trabalho não encontrado'
        : payload.kind === 'work-forgotten'
          ? 'Trabalho esquecido'
          : payload.kind;
  return html`<p class="note bad"><b>${what}</b> ${payload.nextStep}</p>`;
}

export const limitations = (items: string[]) => html`<footer>${items.map(item => html`<p class="note">${item}</p>`)}</footer>`;

/** The Claim the factory could not publish on the Ticket, with its code and the operator as owner. */
export const unpublishedClaim = (claim: NonNullable<WorkView['unpublishedClaim']>): Html =>
  html`Reivindicação não publicada <b>${claim.code}</b> · dono <b>operador</b>`;
