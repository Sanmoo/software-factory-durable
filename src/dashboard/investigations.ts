import type { ControlStatus, InvestigationRow } from '../control/index.js';
import { instant } from './dimensions.js';
import { html, type Html } from './html.js';

/** What each reason of a credential wait says, in the Operator's words. */
const reasons: Record<NonNullable<InvestigationRow['waiting']>['reason'], string> = {
  quota: 'cota esgotada',
  credits: 'créditos esgotados',
  rate: 'limite de ritmo',
  unavailable: 'provedor indisponível',
};

const minutes = (ms: number) => `${Math.floor(ms / 60_000)} min`;

function wait(waiting: NonNullable<InvestigationRow['waiting']>): Html {
  return html` · <span class="chip bad">em espera</span> ${reasons[waiting.reason]} até <b>${instant(new Date(waiting.until))}</b>
    <small>${waiting.credential ?? 'credencial sem nome'}</small>`;
}

const causes: Record<string, string> = {
  WORKER_CREDENTIAL_REFUSED: 'credencial recusada pelo provedor',
  WORKER_MODEL_NOT_FOUND: 'modelo inexistente no provedor',
};

function block(blocked: NonNullable<InvestigationRow['blocked']>): Html {
  return html` · <span class="chip bad">bloqueada</span> ${causes[blocked.code] ?? blocked.code} desde <b>${instant(new Date(blocked.since))}</b>
    <small>${blocked.credential ?? 'credencial sem nome'}</small>`;
}

function row({ id, subject, state, limits, attempts, time, waiting, blocked, nextAction }: InvestigationRow): Html {
  return html`<li>
    <b>${subject}</b> <span class="chip">${state}</span> <small>${id}</small> · tentativas feitas <b>${attempts.made}</b>, cobradas
    <b>${attempts.charged}</b> de <b>${limits.attempts}</b> · tempo gasto <b>${minutes(time.spentMs)}</b>, restante <b>${minutes(time.remainingMs)}</b> de
    <b>${limits.investigationMinutes} min</b>${waiting ? wait(waiting) : null}${blocked ? block(blocked) : null}
    <small>${nextAction}</small>
  </li>`;
}

/**
 * The investigations of Triage and Retro that are open: the attempts made and the attempts charged against the limits fixed at the start, the
 * time, the credential wait that holds the next session and what happens next.
 */
export function investigations(status: ControlStatus): Html | null {
  const rows = [...(status.triage?.investigations ?? []), ...(status.retro?.investigations ?? [])];
  if (!rows.length) return null;
  return html`<h2>Investigações</h2>
    <p class="note">
      Uma tentativa sem cota, créditos, ritmo ou disponibilidade não é cobrada. O tempo de espera não conta no tempo da investigação, e os limites valem os que
      a investigação fixou ao começar. Uma credencial recusada ou um modelo inexistente bloqueia a investigação sem cobrar a tentativa e sem repeti-la: depois
      de renovar a credencial ou corrigir o modelo, <code>factory triage resume &lt;id&gt;</code> ou <code>factory retro resume &lt;id&gt;</code> recoloca o
      mesmo pedido na fila; atualizar a definição sozinha não libera o bloqueio.
    </p>
    <ul>
      ${rows.map(row)}
    </ul>`;
}
