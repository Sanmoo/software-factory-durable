import type { ControlStatus } from '../control/index.js';
import { instant } from './dimensions.js';
import { html, type Html } from './html.js';

type Waiting = NonNullable<ControlStatus['credentialWaits']>[number];

/** What each reason of a wait says, in the Operator's words. */
const reasons: Record<Waiting['waits'][number]['reason'], string> = {
  quota: 'cota esgotada',
  credits: 'créditos esgotados',
  rate: 'limite de ritmo',
  unavailable: 'provedor indisponível',
};
/** What a credential is without: its quota or credits (a queue of models may pass on), or only its provider's pace (everyone who depends on it waits). */
const states: Record<Waiting['state'], string> = { exhausted: 'sem cota ou créditos', pace: 'só em espera de ritmo ou disponibilidade' };

function row({ credential, state, until, waits, nextAction }: Waiting): Html {
  return html`<li>
    <b>${credential}</b> <span class="chip ${state === 'exhausted' ? 'bad' : ''}">${states[state]}</span> até <b>${instant(new Date(until))}</b>
    ${waits.map(wait => html` · ${reasons[wait.reason]} até <b>${instant(new Date(wait.until))}</b> <small>${wait.source}</small>`)}
    <small>${nextAction}</small>
  </li>`;
}

/**
 * The credentials of the Installation that wait now, each with its identity (never a value), what it is without, every reason with its
 * deadline and what to do: the real wait of the credential, whether or not the Work that met the failure still exists.
 */
export function credentialWaits(status: ControlStatus): Html | null {
  const waiting = status.credentialWaits;
  if (!waiting?.length) return null;
  return html`<h2>Credenciais em espera</h2>
    <p class="note">
      A espera é da credencial, pela identidade dela, e vale para o Builder e para os Revisores que a usam. Nenhuma sessão saudável é interrompida, e a
      chamada que volta ao fim da espera é a do despacho normal.
    </p>
    <ul>
      ${waiting.map(row)}
    </ul>`;
}
