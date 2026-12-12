import type { GitHubOrigin } from '../contracts/index.js';
import type { ControlStatus } from '../control/index.js';
import { html, type Html } from './html.js';

type Usage = NonNullable<ControlStatus['github']>;
type Counts = Usage['byOrigin'];

/** A label for every origin: a new origin does not compile until it has its label here. */
const origins: Record<GitHubOrigin, string> = {
  polling: 'Polling',
  'dependency-rereads': 'Releitura de Dependências',
  publication: 'Publicação',
  readiness: 'Prontidão e checks',
  feedback: 'Feedback humano',
  delivery: 'Entrega',
  questions: 'Perguntas',
  notices: 'Avisos',
  triage: 'Triagem',
  reviewers: 'Revisores',
  agents: 'Agentes',
  diagnostics: 'Diagnóstico',
};

function byOrigin(counts: Counts): Html {
  return html`<table class="t">
    <thead>
      <tr>
        <th>Origem</th>
        <th class="r">Requisições</th>
        <th class="r">Respondidas 304 (fora do limite)</th>
      </tr>
    </thead>
    <tbody>
      ${Object.entries(counts).map(
        ([origin, count]) =>
          html`<tr>
            <td>${origins[origin as GitHubOrigin] ?? origin}</td>
            <td class="r">${count?.requests}</td>
            <td class="r">${count?.notModified}</td>
          </tr>`,
      )}
    </tbody>
  </table>`;
}

/** The controller's GitHub consumption: what it sent by origin, and the rate limit of each installation as GitHub last reported it. */
export function githubUsage(usage: Usage | undefined): Html | null {
  if (!usage) return null;
  return html`<h2>GitHub</h2>
    <p class="note">Requisições do controlador desde <span>${usage.since}</span>, por origem.</p>
    ${byOrigin(usage.byOrigin)}
    ${usage.quotas.map(
      quota =>
        html`<h3>Limite da instalação do GitHub App ${quota.installationId} (${quota.resource})</h3>
          <p>
            Restam <b>${quota.remaining}</b> de ${quota.limit} (usadas ${quota.used}, ${quota.unattributed} delas fora do controlador); a janela termina em
            <span>${quota.resetAt}</span>. Lido em <span>${quota.observedAt}</span>.
          </p>
          ${byOrigin(quota.byOrigin)}`,
    )}`;
}
