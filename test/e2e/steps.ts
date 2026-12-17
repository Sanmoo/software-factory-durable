import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { After, Given, Then, When, setDefaultTimeout, setWorldConstructor } from '@cucumber/cucumber';
import type { ControlStatus, QuestionView, RefusedTicketView, ShowView } from '../../src/control/index.js';
import { remainingMs } from '../runner/budget.js';
import { failedGateReason } from '../control/publication-doubles.js';
import { previousDefinitionLine } from '../dashboard/previous-definition.js';
import {
  incorporatedHead,
  repairHead,
  verdictText,
  workflowPatchText,
  type AgentName,
  type HarnessFailure,
  type ReviewAnswer,
  type Treatment,
} from './agents.js';
import { FactoryWorld, triageLabels, type ListedWork } from './world.js';

// The steps of the features in features/. A "Quando" acts as the developer, the operator (CLI, Painel or the machine), another person, an
// agent, or is an event of the repository's CI or of the Sandbox's infrastructure; a "Então" observes only the CLI's output, the Painel,
// the Ticket's tracker (GitHub or Jira) and the PR on GitHub. The factory works, a polling cycle at a time, until a step finds what
// it expects (world.until); a "continua" observes after one full cycle past the last event (world.fullCycle).

setWorldConstructor(FactoryWorld);
// A step fails by time only when it hangs: the bound is what remains of the runner's budget.
setDefaultTimeout(remainingMs());

type RepairReason = NonNullable<NonNullable<ListedWork['correction']>['reasons']>[number];
type TriageRequestShown = NonNullable<Awaited<ReturnType<FactoryWorld['triageRequest']>>>;
/** A finding of an Execution of the Work with its treatment, as `factory show` lists it. */
type ShownTreatment = Awaited<ReturnType<FactoryWorld['show']>>['chain']['executions'][number]['treatments'][number];

/** A text as the Painel writes it in its HTML. */
const escaped = (text: string) => text.replace(/[&<>"']/g, character => `&${{ '&': 'amp', '<': 'lt', '>': 'gt', '"': 'quot', "'": '#39' }[character]};`);

/**
 * How each term reads: one condition per term, over a Work of `factory list`, a finding of `factory show`, a page of the Painel, a Triage request of `factory triage`
 * or a comment on the Ticket.
 */
export const terms = {
  'em execução': (work: ListedWork) => work.result === 'open' && work.phase.code === 'executing',
  // The Sandbox adapter the Work's current Execution runs on.
  'em execução no': (work: ListedWork, adapter: string) => terms['em execução'](work) && work.execution?.adapter === adapter,
  'Pronto para revisão humana': (work: ListedWork) => work.result === 'open' && work.phase.code === 'awaiting-human',
  Entregue: (work: ListedWork) => work.result === 'delivered',
  Cancelado: (work: ListedWork) => work.result === 'cancelled',
  // The interrupted Execution has ceased, confirmed, and holds no Slot.
  'sem Execução em curso': (work: ListedWork) => work.execution?.end?.cessation === 'confirmed' && !work.execution.slot.held,
  'limpeza concluída': (work: ListedWork) => work.cleanup?.state === 'complete',
  'esperando a Dependência': (work: ListedWork) => work.result === 'open' && work.queue.pending && work.dependencies.latest?.conclusion === 'pending',
  'esperando um Slot': (work: ListedWork) =>
    work.result === 'open' && work.queue.pending && work.dependencies.latest?.conclusion === 'satisfied' && !work.execution,
  'espera o check': (work: ListedWork, check: string) =>
    work.checks?.latest.reasons.some(reason => reason.code === 'REQUIRED_CHECK_PENDING' && reason.subject === check) === true,
  // The same phase the Painel reads.
  'aguardando resposta': (work: ListedWork) => work.result === 'open' && work.phase.code === 'awaiting-answer',
  // The Work's last Execution has ended (with its Question, its timeout or its delivery), and no Slot is held for it.
  'sem ocupar Slot': (work: ListedWork) => Boolean(work.execution?.end) && !work.execution!.slot.held,
  // The factory's Question on the Ticket (its marker first) that names the reason it stopped and offers both answers.
  'Pergunta da fábrica sobre': (comment: string, reason: string) =>
    /^<!-- software-factory:question:[0-9a-f-]+ -->\n/.test(comment) && comment.includes(reason) && / continue\n/.test(comment) && / end\n/.test(comment),
  // Any Question of the factory on the Ticket (its marker first), whatever its reason.
  'Pergunta da fábrica': (comment: string) => /^<!-- software-factory:question:[0-9a-f-]+ -->\n/.test(comment),
  // A Nota do Builder on the Ticket: its own marker first, then the fixed header that names the Work and the Execution, then the note.
  // A Nota do Builder on a Jira Card: the factory's reserved header first, then the note as the Builder wrote it.
  'Nota do Builder no card': (comment: string, text: string) =>
    /^\[Software Factory · Nota do Builder N-\d+\]\n/.test(comment) && comment.endsWith(`\n${text}`),
  'Nota do Builder': (comment: string, text: string) =>
    /^<!-- software-factory:builder-note:[0-9a-f-]+ -->\n\*\*Nota do Builder, gerada por IA\*\* — Work `[^`]+`, Execution `[^`]+`,/.test(comment) &&
    comment.endsWith(`\n\n${text}`),
  // `factory show` lists, on the Work's Question, the comments that did not apply as answers.
  ignorada: (question: QuestionView) => question.ignored.length > 0,
  // `factory show` lists, on an Execution of the Work, the finding with what the Builder declared about it.
  'achado não adotado, com a justificativa': (treatment: ShownTreatment, finding: string, justification: string) =>
    treatment.summary === finding && treatment.outcome === 'not-adopted' && treatment.justification === justification,
  // `factory show` lists the finding the Builder declared nothing about.
  'achado sem tratamento declarado': (treatment: ShownTreatment, finding: string) => treatment.summary === finding && treatment.outcome === 'missing',
  // The Work's open correction and its reason, not the phase of the queue: with a free Slot the repair queue lasts less than a polling cycle.
  'em Reparo por': (work: ListedWork, reason: Pick<RepairReason, 'code' | 'subject'>) =>
    work.result === 'open' &&
    work.correction?.reasons?.some(item => item.code === reason.code && (reason.subject === null || item.subject === reason.subject)) === true,
  // The factory's reply on the Ticket (its marker first) that accepts a repair request, now or at the next safe activation.
  'aceitando o pedido': (comment: string) =>
    /^<!-- software-factory:reply:[0-9a-f-]+ -->\n\*\*Software Factory\*\* — repair request /.test(comment) && /: accepted\b/.test(comment),
  // The Loss the Work recorded for the Execution whose Sandbox died.
  'perda do Sandbox': (work: ListedWork, executionId: string) => work.losses?.some(loss => loss.executionId === executionId) === true,
  'perda do Sandbox sem marcador de perda': (work: ListedWork, executionId: string) =>
    work.losses?.some(loss => loss.executionId === executionId && loss.marker.state === 'absent') === true,
  // The factory itself saved what the Builder left uncommitted in its living Sandbox, as a commit it marks as its automatic checkpoint.
  'preservado por um checkpoint da fábrica': (work: ListedWork) => work.preservation?.checkpoint === true && !work.losses?.length,
  // The Work's counter of Recoveries.
  'uma recuperação gasta': (work: ListedWork) => work.limits.recoveries?.consumed === 1,
  'sem recuperação gasta': (work: ListedWork) => work.limits.recoveries?.consumed === 0,
  // A Triage request, as `factory triage <Ticket>` shows it.
  'em investigação': (request: TriageRequestShown) => request.state === 'investigating',
  'esperando Capacidade de Triagem': (request: TriageRequestShown) => request.state === 'queued',
  'concluído, com o Parecer publicado': (request: TriageRequestShown) => request.state === 'concluded' && request.verdict.state === 'published',
  'cancelado pelo operador': (request: TriageRequestShown) => request.state === 'abandoned' && request.endCode === 'CANCELLED_BY_OPERATOR',
  'sem ocupar Capacidade de Triagem': (request: TriageRequestShown) => request.capacity === 'none',
  // The factory's comment that publishes a Verdict: its marker first, and the text the narrated Triager recorded.
  'comentário com o Parecer': (comment: string) => comment.startsWith('<!-- software-factory:triage:') && comment.includes(verdictText),
  // The wait the factory gives a Work while the quota of an agent's credential runs out, with when it ends.
  'aguarda a quota do Harness': (work: ListedWork) => work.result === 'open' && work.dispatch.quotaWait !== undefined,
  'aguarda a quota do Harness até': (work: ListedWork, until: string) => work.dispatch.quotaWait?.until === until,
  // The Work's Impediment for the credential the Harness refused (the Builder's or a Reviewer's), and the step it names to resolve it.
  'Bloqueio de credencial do Harness': (work: ListedWork) =>
    work.impediments.some(impediment => impediment.code === 'RECOVERY_BLOCKED' && /\b(WORKER|REVIEWER)_CREDENTIAL_REFUSED\b/.test(impediment.nextStep)),
  'como próximo passo': (work: ListedWork, command: string) => work.impediments.some(impediment => impediment.nextStep.includes(command)),
  // An Impediment of the Work that the operator resolves.
  'Bloqueio do operador': (work: ListedWork) => work.impediments.some(impediment => impediment.owner === 'operator'),
  // The Block of a Workflow patch the Work branch has not received yet: the developer resolves it.
  'Bloqueio do Patch de workflow': (work: ListedWork) =>
    work.impediments.some(impediment => impediment.code === 'WORKFLOWS_PATCH_NOT_APPLIED' && impediment.owner === 'developer'),
  // The factory's Notice on the PR (its marker first) of a Workflow patch: the cause and the two ways out, the developer's push and the
  // operator's permission followed by a Repair.
  'Aviso do Patch de workflow': (comment: string) =>
    /^<!-- software-factory:notice:[0-9a-f-]+ -->\n/.test(comment) &&
    comment.includes('This repository does not let the Software Factory change workflows (`workflows: false`)') &&
    comment.includes('1. apply the patch with a push of yours to the branch') &&
    comment.includes('2. the operator grants the permission `workflows: write` to the Software Factory GitHub App and declares `workflows: true`') &&
    comment.includes('`/factory repair apply the Workflow patch`'),
  // The factory's Notice on the Ticket (its marker first) that names the operator as who resolves it.
  'Aviso para o operador': (comment: string) =>
    /^<!-- software-factory:notice:[0-9a-f-]+ -->\n/.test(comment) && comment.includes('Who resolves it: the operator of the Software Factory installation.'),
  // The factory's Notice that the host did not confirm the cessation of the Work's Execution, with the act that lifts it.
  'Aviso da cessação não confirmada': (comment: string) =>
    terms['Aviso para o operador'](comment) &&
    comment.includes('The host did not confirm that the processes of this Work') &&
    comment.includes('restart the controller (`factory run`, or its service)'),
  // The factory's Claim on the Ticket (its marker first): it works on the Ticket while the admission label is on it, and removing it takes it away.
  Reivindicação: (comment: string) =>
    /^<!-- software-factory:claim:[0-9a-f-]+ -->\n/.test(comment) &&
    comment.includes('The Software Factory took this Ticket and works on it while it has the label `ready-for-agent`.') &&
    comment.includes('To take it away from the Software Factory, remove the label.'),
  // The same Claim on a Card: the reserved header first, with the label of the Jira Ticket source.
  'Reivindicação no card': (comment: string) =>
    /^\[Software Factory · Reivindicação [^\]]+\]\n/.test(comment) &&
    comment.includes('The Software Factory took this Ticket and works on it while it has the label `factory-ready`.') &&
    comment.includes('To take it away from the Software Factory, remove the label.'),
  // The Claim the factory could not publish, as the operator's to resolve, with the code of the failure (the GitHub that refuses the
  // factory's comments answers 403: access denied).
  'Reivindicação não publicada': (work: ListedWork) => work.unpublishedClaim?.owner === 'operator' && work.unpublishedClaim.code === 'GITHUB_ACCESS_DENIED',
  // The same on the Painel, on the list of Works or on the page of the Work.
  // The page of the Work lists, among the findings of an Execution, the finding with its mark and the Builder's justification.
  'achado não adotado no Painel, com a justificativa': (page: string, finding: string, justification: string) =>
    page.split('<li>').some(item => item.replace(/\s+/g, ' ').includes(`<b>não adotado</b> · ${escaped(finding)} · justificativa: ${escaped(justification)}`)),
  'Reivindicação não publicada no Painel': (page: string) => page.includes('Reivindicação não publicada <b>GITHUB_ACCESS_DENIED</b> · dono <b>operador</b>'),
  // Any Notice of the factory on the Ticket (its marker first).
  'Aviso da fábrica': (comment: string) => /^<!-- software-factory:notice:[0-9a-f-]+ -->\n/.test(comment),
  // The factory's Notice on the Ticket that tells why it was not admitted: the PR that claims it, with its link, and who resolves it.
  'Aviso da recusa': (comment: string, pullRequest: number) =>
    terms['Aviso da fábrica'](comment) &&
    comment.includes(`pull request #${pullRequest} (open): https://github.com/acme/project/pull/${pullRequest}`) &&
    comment.includes('Who resolves it: you, on GitHub.'),
  // The Ticket's refusal as `factory status` lists it: its code, the next step that lifts it and the PR behind it.
  'admissão recusada': (refusal: RefusedTicketView, pullRequest: number) =>
    refusal.code === 'FOREIGN_PULL_REQUEST' &&
    refusal.nextStep.includes('Close each claiming pull request without merging it') &&
    refusal.pullRequests.some(pull => pull.number === pullRequest),
} as const;
/** The outcomes of a Verdict as the scenarios name them. */
const outcomes = {
  'pronto para agente': 'ready-for-agent',
  'precisa de esclarecimentos': 'needs-info',
  'não será implementado': 'wontfix',
} as const;
type OutcomeName = keyof typeof outcomes;
/** The reasons of a Question of the factory as the scenarios name them, and how its text names each. */
const stopReasons = {
  'o orçamento de correções': 'its correction budget is exhausted',
  'o orçamento de custo': 'its cost budget is exhausted',
  'o tempo limite': 'its Execution reached its time limit',
} as const;
type StopReason = keyof typeof stopReasons;
/** The reasons of a Repair as the scenarios name them. */
const repairReasons = {
  'mudanças pedidas no review': { code: 'HUMAN_CHANGES_REQUESTED', subject: null },
  'conflito com a base': { code: 'MERGE_CONFLICT', subject: null },
  'pedido do desenvolvedor': { code: 'EXPLICIT_REPAIR', subject: null },
} as const satisfies Record<string, Pick<RepairReason, 'code' | 'subject'>>;

/**
 * The Work of the Ticket `name` as the CLI shows it (without a name, the scenario's only Work), once the term's condition `holds` on it; the
 * factory works until then.
 */
async function shown(world: FactoryWorld, term: string, holds: (work: ListedWork) => boolean, name?: string) {
  let last: unknown;
  return world.until(
    () => `a CLI não mostra o Trabalho${name === undefined ? '' : ` do Ticket "${name}"`} ${term}: ${JSON.stringify(last)}`,
    async () => {
      const works = await worksOf(world, name);
      const work = works.length === 1 ? works[0] : undefined;
      last = work
        ? {
            result: work.result,
            phase: work.phase,
            execution: work.execution && { state: work.execution.state, end: work.execution.end, slot: work.execution.slot.held },
            readiness: work.readiness,
            cleanup: work.cleanup,
            checks: work.checks?.latest.reasons,
            losses: work.losses?.map(loss => loss.executionId),
            recoveries: work.limits.recoveries?.consumed,
            dependencies: work.dependencies.latest?.conclusion,
          }
        : works.length;
      return work && holds(work) ? work : undefined;
    },
  );
}

/**
 * The Works of the scenario's only Ticket as the CLI shows them, once `holds` on them with the newest cycle (the Ticket's current Work) last;
 * the factory works until then.
 */
async function cyclesShown(world: FactoryWorld, term: string, holds: (works: ListedWork[]) => boolean) {
  let last: unknown;
  return world.until(
    () => `a CLI não mostra ${term}: ${JSON.stringify(last)}`,
    async () => {
      const works = (await worksOf(world)).sort((a, b) => a.cycle - b.cycle);
      last = works.map(work => ({ cycle: work.cycle, result: work.result, phase: work.phase.code }));
      return holds(works) ? works : undefined;
    },
  );
}

/** The Works the CLI shows for the Ticket `name`; without a name, every Work (an unnamed Ticket or Card is the scenario's only one). */
async function worksOf(world: FactoryWorld, name?: string) {
  const works = await world.works();
  if (name === undefined) return works;
  const number = world.ticketNumber(name);
  return works.filter(work => work.ticket.number === number);
}

/** The Work of the Ticket `name`, for a step of an agent of that Work; without a name, the agent of whichever Work calls it. */
async function workOf(world: FactoryWorld, name?: string) {
  if (name === undefined) return undefined;
  const [work] = await worksOf(world, name);
  if (!work) throw new Error(`a CLI não mostra Trabalho do Ticket "${name}"`);
  return work.work_id;
}

type Step = (world: FactoryWorld, name?: string) => Promise<unknown>;
/** The PR of the Work of the Ticket `name` on GitHub. */
async function pullOf(world: FactoryWorld, name: string) {
  const number = (await shown(world, 'com o seu PR', work => Boolean(work.pullRequest), name)).pullRequest!.number;
  const found = (await world.github()).pulls.find(item => item.number === number);
  if (!found) throw new Error(`o GitHub não tem o PR #${number}`);
  return found;
}
// The scenario's only Ticket, #3, is in the world the factory starts with.
const ticket: Step = (world, name) => (name === undefined ? world.factory() : world.namedTicket(name));
const developerMarksReady: Step = (world, name) => world.developerMarksReady(name);
const showsExecuting: Step = (world, name) => shown(world, 'em execução', terms['em execução'], name);
const builderProposes: Step = async (world, name) =>
  (await world.factory()).agents.builderProposes(world.until.bind(world), { workId: await workOf(world, name) });
const reviewersFindNothing: Step = async (world, name) =>
  (await world.factory()).agents.reviewersFindNothing(world.until.bind(world), await workOf(world, name));
const builderPublishes: Step = async (world, name) => (await world.factory()).agents.builderPublishes(world.until.bind(world), await workOf(world, name));
const factoryUndrafts: Step = world =>
  world.until(
    () => 'o PR continua rascunho',
    async () => ((await world.pullRequest()).draft === false ? true : undefined),
  );
const builderPublishesOnSamePullRequest: Step = async world => {
  await builderPublishes(world);
  // The world's only PR is still the Work's: a second one fails here.
  await world.pullRequest();
};
const showsReady: Step = (world, name) => shown(world, 'Pronto para revisão humana', terms['Pronto para revisão humana'], name);
const showsInRepair = (motive: string, reason: Pick<RepairReason, 'code' | 'subject'>) => (world: FactoryWorld) =>
  shown(world, `em Reparo por ${motive}`, work => terms['em Reparo por'](work, reason));
/** The Repairs the Builder delivered in the scenario: each one is a new commit, with a new page. */
const repairs = new WeakMap<FactoryWorld, number>();
const nextRepairHead = (world: FactoryWorld) => {
  const count = (repairs.get(world) ?? 0) + 1;
  repairs.set(world, count);
  // A distinct 40-hex commit, and a distinct page, for every count.
  return count === 1 ? repairHead : createHash('sha1').update(`repair ${count}`).digest('hex');
};
/** The Builder of a Repair hands its new proposal to review, in a new commit unless `commit` says which; with `request`, the factory's call must carry it. */
const builderProposesAgain = (commit?: string, request?: string) => async (world: FactoryWorld) =>
  (await world.factory()).agents.builderProposes(world.until.bind(world), { commit: commit ?? nextRepairHead(world), request });
/** The Question the Builder asked in the scenario: what the Ticket's comment must carry. */
const asked = new WeakMap<FactoryWorld, string>();
const builderAsks =
  (question: string): Step =>
  async world => {
    asked.set(world, question);
    await (await world.factory()).agents.builderAsks(world.until.bind(world), question);
  };
const ticketGetsQuestion =
  (question: string): Step =>
  world =>
    world.until(
      () => `o Ticket não recebeu um comentário com a Pergunta "${question}"`,
      async () => ((await world.ticketComments()).some(comment => comment.includes(question)) ? true : undefined),
    );
const showsAwaitingAnswer: Step = world =>
  shown(world, 'aguardando resposta, sem ocupar Slot', work => terms['aguardando resposta'](work) && terms['sem ocupar Slot'](work));
/** The Notas do Builder the factory published on the Ticket: GitHub's own marker, or the Card's reserved header. */
const builderNotesOnTicket = async (world: FactoryWorld) =>
  (await world.ticketComments()).filter(
    comment => comment.startsWith('<!-- software-factory:builder-note:') || /^\[Software Factory · Nota do Builder N-\d+\]\n/.test(comment),
  );
/** The Builder registers a Nota do Builder and hands its proposal to review; a Repair's note comes with its new commit. */
const builderRegistersNote =
  (text: string, again = false): Step =>
  async world =>
    (await world.factory()).agents.builderNotes(world.until.bind(world), { text, ...(again ? { commit: nextRepairHead(world) } : {}) });
const ticketGetsBuilderNote =
  (text: string): Step =>
  world =>
    world.until(
      () => `o Ticket não recebeu a Nota do Builder "${text}"`,
      async () =>
        (await builderNotesOnTicket(world)).some(comment => (world.inJira ? terms['Nota do Builder no card'] : terms['Nota do Builder'])(comment, text))
          ? true
          : undefined,
    );
const ticketGetsFactoryQuestion = (reason: StopReason) => (world: FactoryWorld) =>
  world.until(
    () => `o Ticket não recebeu um comentário com a Pergunta da fábrica sobre ${reason}`,
    async () => ((await world.ticketComments()).some(comment => terms['Pergunta da fábrica sobre'](comment, stopReasons[reason])) ? true : undefined),
  );
/** The Builder receives the developer's answer on the Ticket and hands its proposal to review. */
const builderReceivesAndProposes =
  (answer: string): Step =>
  async world => {
    await (await world.factory()).agents.builderReceives(world.until.bind(world), answer);
    return builderProposes(world);
  };

// The scenario that narrates the way from a Ticket to a Work Pronto para revisão humana, step by step: a "Dado" that summarizes a state
// on that way replays exactly its steps up to that state.
const toReady = [ticket, developerMarksReady, showsExecuting, builderProposes, reviewersFindNothing, builderPublishes, factoryUndrafts, showsReady];
// The Retro scenario's difficult and delivered Work: a Question answered on the Ticket, with the Repository candidate the Retro proposes.
const deliveredDifficultWork = [
  ticket,
  developerMarksReady,
  builderAsks('Qual banco de dados usar?'),
  (world: FactoryWorld) => world.answersOnTicket('PostgreSQL', 'developer'),
  builderReceivesAndProposes('PostgreSQL'),
  reviewersFindNothing,
  builderPublishes,
  (world: FactoryWorld) => world.developerMerges(),
  (world: FactoryWorld) => shown(world, 'Entregue', terms.Entregue),
];
const toDraftPullRequest = toReady.slice(0, toReady.indexOf(builderPublishes) + 1);
async function replay(world: FactoryWorld, steps: readonly Step[]) {
  for (const step of steps) await step(world);
}
// The scenario where the Builder asks and the developer answers, up to the Work awaiting the answer.
const toAwaitingAnswer = (question: string) => [ticket, developerMarksReady, builderAsks(question), ticketGetsQuestion(question), showsAwaitingAnswer];

// The scenario where the correction budget runs out, up to the Work awaiting the answer of the factory's Question.
const developerRequestsChanges = (text: string) => (world: FactoryWorld) => world.requestsChanges(text, 'developer');
const toBudgetQuestion = [
  async (world: FactoryWorld) => world.configureRepository({ correctionLimit: 1 }),
  ...toReady,
  developerRequestsChanges('Troque o título da página'),
  builderProposesAgain(undefined, 'Troque o título da página'),
  reviewersFindNothing,
  builderPublishesOnSamePullRequest,
  showsReady,
  developerRequestsChanges('Troque a cor do botão'),
  ticketGetsFactoryQuestion('o orçamento de correções'),
  showsAwaitingAnswer,
];
const showsCancelled: Step = world => shown(world, 'Cancelado', terms.Cancelado);
const showsCancelledWithoutExecution: Step = world =>
  shown(world, 'Cancelado, sem Execução em curso', work => terms.Cancelado(work) && terms['sem Execução em curso'](work));
const developerRemovesLabel: Step = world => world.developerRemovesLabel();
const factoryRemovesLabel: Step = world => {
  const label = world.outcomeLabels['ready-for-agent'];
  let labels: string[] = [];
  return world.until(
    () => `a fábrica não tirou a label "${label}" do Ticket: ${JSON.stringify(labels)}`,
    async () => {
      labels = await world.ticketLabels();
      return labels.includes(label) ? undefined : true;
    },
  );
};

/** The Triage request of the Ticket `name` as the CLI shows it, once the term's condition `holds` on it; the factory works until then. */
function requestShown(world: FactoryWorld, term: string, holds: (request: TriageRequestShown) => boolean, name?: string) {
  let last: unknown;
  return world.until(
    () => `a CLI não mostra o Pedido de Triagem${name === undefined ? '' : ` do Ticket "${name}"`} ${term}: ${JSON.stringify(last)}`,
    async () => {
      const request = await world.triageRequest(name);
      last = request && { state: request.state, endCode: request.endCode, capacity: request.capacity, verdict: request.verdict.state };
      return request && holds(request) ? request : undefined;
    },
  );
}
/** The outcome of the last Verdict the Triager recorded in the scenario: the label the Ticket must carry. */
const recordedOutcome = new WeakMap<FactoryWorld, (typeof outcomes)[OutcomeName]>();
const developerRequestsTriage: Step = (world, name) => world.developerRequestsTriage(name);
const showsInvestigating: Step = (world, name) => requestShown(world, 'em investigação', terms['em investigação'], name);
const triagerConcludes = async (world: FactoryWorld, outcome: OutcomeName, name?: string, component?: string) => {
  recordedOutcome.set(world, outcomes[outcome]);
  const ticket = name === undefined ? undefined : world.ticketReference(name);
  await (await world.factory()).agents.triagerConcludes(world.until.bind(world), outcomes[outcome], ticket, component);
};
const ticketGetsVerdict: Step = world =>
  world.until(
    () => 'o Ticket não recebeu um comentário com o Parecer',
    async () => ((await world.ticketComments()).some(terms['comentário com o Parecer']) ? true : undefined),
  );
/** The triage label left the Ticket and the label of the recorded outcome is on it. */
const labelSwapped = (world: FactoryWorld) => {
  const label = world.outcomeLabels[recordedOutcome.get(world)!];
  let labels: string[] = [];
  return world.until(
    () => `a fábrica não trocou a label de triagem pela label "${label}": ${JSON.stringify(labels)}`,
    async () => {
      labels = await world.ticketLabels();
      return labels.includes(label) && !labels.includes(triageLabels.needsTriage) ? true : undefined;
    },
  );
};
/** The Builder reads the published Verdict in the whole Ticket that read_ticket serves, then proposes. */
const builderReceivesVerdict: Step = async world => {
  const read = await (await world.factory()).agents.builderReadsTicket(world.until.bind(world));
  assert.ok(read.ticket.includes(verdictText), 'o Ticket que o Builder lê não traz o Parecer');
  return builderProposes(world);
};
// The Harness Claude Code feature: the reset of the quota an agent ran into, as an instant of the factory's calendar.
const quotaReset = new WeakMap<FactoryWorld, string>();
const hitsQuota =
  (agent: AgentName, hour: number): Step =>
  async world => {
    const reset = await world.nextHour(hour);
    quotaReset.set(world, reset);
    await harnessFails(world, { agent, code: 'WORKER_HARNESS_QUOTA_LIMIT', quotaResetsAt: reset });
  };
/** The call of `agent` ends with a failure its Harness reported: the Builder's call fails; a Reviewer's opinion carries it. */
async function harnessFails(world: FactoryWorld, failing: HarnessFailure) {
  const { agents } = await world.factory();
  const until = world.until.bind(world);
  return failing.agent === 'o Builder' ? agents.builderFails(until, failing.code, failing.quotaResetsAt) : agents.reviewerFails(until, failing);
}
/** One Reviewer answers on its own, where the two differ. */
const reviewerAnswers = (agent: AgentName, answer: ReviewAnswer) => async (world: FactoryWorld) =>
  (await world.factory()).agents.reviewerAnswers(world.until.bind(world), agent, answer);
const reviewers = 'o Revisor de Spec|o Revisor de Standards';
const reviewer = `(${reviewers})`;
const builderTreats = (treatment: Treatment) => async (world: FactoryWorld) => (await world.factory()).agents.builderTreats(world.until.bind(world), treatment);
/** The agents whose Harness a scenario of the Harness Claude Code feature makes fail. */
const harnessAgent = `(o Builder|${reviewers})`;
const showsQuotaWait: Step = (world, name) => shown(world, 'aguardando a quota do Harness', terms['aguarda a quota do Harness'], name);
// The first scenario of the Entrega feature, up to the CLI showing the Work in execution, with its Builder at work.
const toExecuting = [ticket, developerMarksReady, showsExecuting, (world: FactoryWorld) => world.executionStarted()];
// The scenario where the developer removes the label, up to the CLI showing the Work cancelled.
const toCancelledByLabel = [...toExecuting, developerRemovesLabel, showsCancelledWithoutExecution];

// The first scenario of the Triage feature, up to the CLI showing the request under investigation.
const toInvestigating = [ticket, developerRequestsTriage, showsInvestigating];

Given('um Ticket no GitHub', function (this: FactoryWorld) {
  return ticket(this);
});
Given('um Ticket no Jira', function (this: FactoryWorld) {
  this.ticketInJira();
  return ticket(this);
});
Given('um Trabalho aguardando a resposta da Pergunta {string}', function (this: FactoryWorld, question: string) {
  return replay(this, toAwaitingAnswer(question));
});
Given('um Ticket {string} no GitHub', function (this: FactoryWorld, name: string) {
  return ticket(this, name);
});
Given('um Ticket {string} no GitHub, com o Ticket {string} como Dependência', function (this: FactoryWorld, name: string, dependency: string) {
  return this.namedTicket(name, dependency);
});
Given('uma fábrica com um único Slot', function (this: FactoryWorld) {
  this.singleSlot();
});
Given('uma fábrica com um Slot no lambda e um Slot no daytona', function (this: FactoryWorld) {
  this.combinesAdapters();
});
Given('uma fábrica com um Slot no lambda, um Slot no daytona e um Slot no lizard', function (this: FactoryWorld) {
  this.combinesAdapters(['lambda', 'daytona', 'lizard']);
});
Given('o lizard não responde quando a fábrica começa', function (this: FactoryWorld) {
  this.lizardUnavailable();
});
Given('um repositório cuja Ticket source é um projeto do Jira', function (this: FactoryWorld) {
  this.ticketInJira();
});
Given('um card nesse projeto', function (this: FactoryWorld) {
  return ticket(this);
});
Given('um card nesse projeto, bloqueado por outro card ainda não concluído', function (this: FactoryWorld) {
  this.cardIsBlocked();
  return ticket(this);
});
Given('um repositório que exige o check {string} para o merge', function (this: FactoryWorld, check: string) {
  this.requireCheck(check);
});
Given('um Trabalho com PR rascunho publicado', function (this: FactoryWorld) {
  return replay(this, toDraftPullRequest);
});
Given('um Trabalho Pronto para revisão humana', function (this: FactoryWorld) {
  return replay(this, toReady);
});
Given('a Retro está ligada', function (this: FactoryWorld) {
  this.enableRetro();
});
Given('um Trabalho aguardando a resposta da Pergunta da fábrica sobre o orçamento de correções', function (this: FactoryWorld) {
  return replay(this, toBudgetQuestion);
});
Given('um repositório com tempo limite de {int} minutos por Execução', function (this: FactoryWorld, minutes: number) {
  this.configureRepository({ timeoutSeconds: minutes * 60 });
});
Given('um Trabalho cancelado porque o desenvolvedor tirou a label do Ticket', function (this: FactoryWorld) {
  return replay(this, toCancelledByLabel);
});
Given('um repositório com orçamento de uma correção', function (this: FactoryWorld) {
  this.configureRepository({ correctionLimit: 1 });
});
Given('um repositório com teto de custo de um dólar por Work', function (this: FactoryWorld) {
  this.configureRepository({ costLimitUsd: 1 });
  this.costsEveryActivity(0.4);
});
// The providers of the scenario report no cost estimate at all: the spend of the Work stays unknown.
Given('um mundo cujas atividades não medem o custo', function (this: FactoryWorld) {
  this.costsEveryActivity(null);
});
Given('um PR de outra pessoa, aberto, que só cita o Ticket {string}', function (this: FactoryWorld, name: string) {
  return this.otherPersonOpensPullRequest({ claims: false, merged: false }, name);
});
Given('um PR de outra pessoa, já mergeado, que só cita o Ticket {string}', function (this: FactoryWorld, name: string) {
  return this.otherPersonOpensPullRequest({ claims: false, merged: true }, name);
});
Given('um PR de outra pessoa que fecha o Ticket {string}', function (this: FactoryWorld, name: string) {
  return this.otherPersonOpensPullRequest({ claims: true, merged: false }, name);
});

Given('um repositório com PRs empilhados ligados', function (this: FactoryWorld) {
  this.configureRepository({ stackedPullRequests: true });
});
Given('uma instalação com uma vaga de investigação por Retro', function (this: FactoryWorld) {
  this.configureRetro({ investigatedWorks: 1 });
});
Given('uma instalação com a saída de repositório desligada', function (this: FactoryWorld) {
  this.configureRetro({ repository: false });
});
Given(
  'os Tickets {string} e {string} no GitHub, cada um com o seu Trabalho e o seu PR aberto contra o tronco',
  async function (this: FactoryWorld, first: string, second: string) {
    for (const name of [first, second]) await ticket(this, name);
    for (const name of [first, second])
      for (const step of [developerMarksReady, showsExecuting, builderProposes, reviewersFindNothing, builderPublishes, showsReady]) await step(this, name);
    for (const name of [first, second])
      assert.equal((await pullOf(this, name)).base?.ref ?? 'main', 'main', `o PR do Ticket "${name}" não aponta para o tronco`);
  },
);

When('o desenvolvedor marca o Ticket como pronto para agente', function (this: FactoryWorld) {
  return developerMarksReady(this);
});
When('o desenvolvedor marca o Ticket {string} como pronto para agente', function (this: FactoryWorld, name: string) {
  return developerMarksReady(this, name);
});
When('o desenvolvedor marca o card como pronto para agente', function (this: FactoryWorld) {
  return developerMarksReady(this);
});
When('o desenvolvedor fecha o Ticket', function (this: FactoryWorld) {
  return this.developerCloses('not_planned');
});
When('o desenvolvedor fecha o Ticket {string} como concluído', function (this: FactoryWorld, name: string) {
  return this.developerCloses('completed', name);
});
When('o desenvolvedor reabre o Ticket', function (this: FactoryWorld) {
  return this.developerReopens();
});
/** The delivered Work with a Question: a difficult Work every Retro scenario hands over. */
const deliveredDifficult: Step = async world => {
  await ticket(world);
  await developerMarksReady(world);
  await builderAsks('Qual banco de dados usar?')(world);
  await ticketGetsQuestion('Qual banco de dados usar?')(world);
  await world.answersOnTicket('PostgreSQL', 'developer');
  await (await world.factory()).agents.builderReceives(world.until.bind(world), 'PostgreSQL');
  await builderProposes(world);
  await reviewersFindNothing(world);
  await builderPublishes(world);
  await world.developerMerges();
  await shown(world, 'Entregue', terms.Entregue);
};
Given('um Trabalho difícil Entregue', function (this: FactoryWorld) {
  return deliveredDifficult(this);
});
Given('que o GitHub cria a issue do Candidato e responde {int}', async function (this: FactoryWorld, status: number) {
  await this.githubIssueFault(status, true);
});
Given('que o GitHub recusa a criação da issue com {int}', async function (this: FactoryWorld, status: number) {
  await this.githubIssueFault(status, false);
});

When('o operador pede a Retro do repositório', async function (this: FactoryWorld) {
  await this.operatorRunsRetro();
});

Then('a CLI mostra a Retro em investigação', async function (this: FactoryWorld) {
  const retro = await this.untilRetro(r => r.state === 'investigating');
  assert.equal(retro.state, 'investigating', JSON.stringify(retro));
});

When('o Retrospector termina sem registrar resultado nas duas tentativas', async function (this: FactoryWorld) {
  const { agents } = await this.factory();
  await agents.retrospectorEndsWithoutResult(this.until.bind(this));
  await agents.retrospectorEndsWithoutResult(this.until.bind(this));
});

Then('a CLI mostra a Retro em publicação', async function (this: FactoryWorld) {
  const retro = await this.untilRetro(r => r.state === 'publishing');
  assert.equal(retro.state, 'publishing', JSON.stringify(retro));
});

Then('a CLI mostra a parada da publicação na Retro e no status', async function (this: FactoryWorld) {
  const retro = await this.untilRetro(r => r.state === 'publishing' && r.publishingHold !== null);
  assert.ok(retro.publishingHold, 'a Retro em publicação carrega a parada');
  assert.ok(Number.isFinite(Date.parse(retro.publishingHold.at)), 'a parada carrega o instante em que foi registrada');
  const shown = await this.retroShown(retro.retro_id);
  assert.deepEqual(shown?.publishingHold, retro.publishingHold, 'factory retro <id> mostra a parada');
  const status = await this.status();
  assert.equal(status.retro?.repositories[0]?.last?.retro_id, retro.retro_id);
  assert.deepEqual(status.retro?.repositories[0]?.last?.publishingHold, retro.publishingHold, 'o status mostra a mesma parada e o mesmo instante');
});

When('o Retrospector registra um Candidato', async function (this: FactoryWorld) {
  const { agents } = await this.factory();
  const retro = await this.untilRetro(r => r.state === 'investigating');
  // One act of the Retrospector, through the same conclusion call the real session uses: the difficult Work investigated, one Candidate
  // of the repository with the moment that sustains it.
  await agents.retrospectorConcludes(
    (missing, probe) => this.until(missing, probe),
    {
      works: retro.works.map(work => ({ work_id: work.work_id, state: 'investigated' })),
      candidates: [
        {
          destination: 'repository',
          category: 'information-access',
          title: 'Dizer no AGENTS.md onde estão as decisões de banco',
          text: 'O Builder parou para perguntar o banco: o repositório não diz onde a decisão está registrada.',
          evidence: [{ work_id: retro.works[0]!.work_id, moment: `Pergunta respondida (${retro.works[0]!.ticket})` }],
        },
      ],
    },
    retro.works[0]?.ticket,
  );
});

Then('a CLI mostra a Retro do repositório em espera na fila', async function (this: FactoryWorld) {
  const retro = await this.untilRetro(r => r.state === 'queued', 'a CLI não mostra a Retro em espera na fila');
  assert.equal(retro.state, 'queued');
});

Then(/^a CLI continua sem mostrar (?:a |outra )Retro em investigação$/, async function (this: FactoryWorld) {
  await this.fullCycle();
  assert.deepEqual(
    (await this.retros()).filter(retro => retro.state === 'investigating').map(retro => retro.retro_id),
    [],
    'uma Retro começou',
  );
});

Then('a Retro em curso não ocupa Slot nem Capacidade de Triagem', function (this: FactoryWorld) {
  return statusShown(this, 'a Retro em curso sem ocupar Slot nem Capacidade de Triagem', status => {
    return (
      status.slots.held === 0 &&
      status.slots.capacity === 2 &&
      status.triage?.capacity.configured === 1 &&
      status.triage.capacity.investigating === 0 &&
      status.triage.capacity.retained === 0
    );
  });
});

Then(
  /^a CLI mostra no status a última Retro (concluída|falha)(?:, com o código "([A-Z0-9_]+)")?, e a próxima em (\d+) dias$/,
  async function (this: FactoryWorld, outcome: string, code: string | undefined, days: string) {
    const expectedState = outcome === 'falha' ? 'failed' : 'completed';
    const status = await statusShown(this, `no status a última Retro ${outcome}`, view => {
      const last = view.retro?.repositories[0]?.last;
      return last?.state === expectedState && (code === undefined || last.code === code);
    });
    const printed = await this.statusText();
    const repository = status.retro!.repositories[0]!;
    const last = repository.last!;
    assert.equal(repository.repository, 'acme/project');
    assert.equal(last.code, code ?? null);
    assert.equal(repository.nextDueAt, new Date(Date.parse(last.startedAt!) + Number(days) * 86_400_000).toISOString());
    assert.deepEqual(printed.view.retro, status.retro, 'o status em texto mostra a mesma Retro e o mesmo vencimento');
    if (code !== undefined) assert.ok(printed.text.includes(code), 'o status em texto traz o código da falha');
  },
);

When('o Retrospector registra um Candidato da fábrica para o operador', async function (this: FactoryWorld) {
  const { agents } = await this.factory();
  const retro = await this.untilRetro(r => r.state === 'investigating');
  await agents.retrospectorConcludes(
    (missing, probe) => this.until(missing, probe),
    {
      works: retro.works.map(work => ({ work_id: work.work_id, state: 'investigated' })),
      candidates: [
        {
          destination: 'factory',
          audience: 'operator',
          category: 'tool-economy',
          title: 'A fábrica repetiu a mesma leitura',
          text: 'O Builder repetiu a mesma leitura: a fábrica poderia entregar o índice pronto.',
          evidence: [{ work_id: retro.works[0]!.work_id, moment: `Pergunta respondida (${retro.works[0]!.ticket})` }],
        },
      ],
    },
    retro.works[0]?.ticket,
  );
});

Then('a CLI mostra a Retro concluída com o Relatório da Retro', async function (this: FactoryWorld) {
  const retro = await this.untilRetro(r => r.state === 'completed');
  assert.equal(retro.code, null, JSON.stringify(retro));
  const shown = await this.untilRetroReport(retro.retro_id);
  for (const part of [
    '# Relatório da Retro',
    retro.retro_id,
    'acme/project',
    'release-under-test',
    '## Works da Retro',
    '## Candidatos publicados',
    '## Candidatos não publicados',
    '## Candidatos da fábrica',
  ])
    assert.ok(shown.report.includes(part), `o Relatório da Retro não traz ${part}`);
});

Then(
  'o Relatório da Retro traz o Candidato da fábrica sob o audience {string} com as datas do Work citado',
  async function (this: FactoryWorld, audience: string) {
    const shown = await this.untilRetroReport();
    const report = shown.report;
    assert.ok(report.includes('A fábrica repetiu a mesma leitura'), 'o Candidato da fábrica não está no relatório');
    assert.ok(report.includes(`### ${audience}`), 'o relatório não separa o Candidato pelo audience');
    const cited = shown.works[0]!;
    const [work] = await this.works();
    assert.ok(report.includes(cited.ticket), 'o relatório não cita o Work');
    assert.ok(work && report.includes(work.admittedAt), 'o relatório não traz a data do Work citado');
    for (const path of ['/workspace/checkout', '/artifacts', '/home/']) assert.ok(!report.includes(path), `o relatório não leva caminho do host (${path})`);
  },
);

Then('o Relatório da Retro não traz o Candidato do repositório', async function (this: FactoryWorld) {
  const shown = await this.untilRetroReport();
  assert.ok(!shown.report.includes('Dizer no AGENTS.md onde estão as decisões de banco'), 'o Candidato do repositório descartado não aparece no relatório');
});

Then('o GitHub não tem issue do Candidato de Retro', async function (this: FactoryWorld) {
  assert.deepEqual(await this.retroIssues(), [], 'o GitHub não deveria ter issue do Candidato de Retro');
});

When('o Retrospector registra as sobras da Retro anterior', async function (this: FactoryWorld) {
  const { agents } = await this.factory();
  const retro = await this.untilRetro(r => r.state === 'investigating');
  const previous = (await this.retros()).find(
    item => item.state === 'completed' && item.candidates.some(candidate => candidate.publication?.state === 'not-published'),
  );
  assert.ok(previous, 'nenhuma Retro anterior deixou sobra');
  const leftovers = previous.candidates.filter(candidate => candidate.publication?.state === 'not-published');
  // The leftovers of the last report are proposed again with the Works and moments they already cited: no Work of them was handed to this
  // Retro, and the memory of the leftovers accepts the evidence.
  await agents.retrospectorConcludes(
    (missing, probe) => this.until(missing, probe),
    {
      works: retro.works.map(work => ({ work_id: work.work_id, state: 'investigated' })),
      candidates: leftovers.map(candidate => ({
        destination: candidate.destination,
        category: candidate.category,
        title: candidate.title,
        text: `Proposta reapresentada: ${candidate.title}.`,
        evidence: candidate.works.map(work => ({ work_id: work.work_id, moment: work.moment })),
      })),
    },
    retro.works[0]?.ticket,
  );
});

Then('a CLI mostra a Retro concluída com {int} Candidatos publicados', async function (this: FactoryWorld, published: number) {
  const retro = await this.untilRetro(r => r.state === 'completed');
  assert.equal(retro.state, 'completed', JSON.stringify(retro));
  assert.equal(retro.code, null);
  assert.deepEqual(
    retro.candidates.map(candidate => candidate.publication?.state ?? null),
    retro.candidates.map(() => 'published'),
  );
  assert.equal(retro.candidates.length, published);
});

Then('a CLI mostra a Retro concluída com o Candidato', async function (this: FactoryWorld) {
  const retro = await this.untilRetro(r => r.state === 'completed');
  assert.equal(retro.state, 'completed', JSON.stringify(retro));
  assert.equal(retro.code, null);
  assert.deepEqual(
    retro.works.map(work => work.state),
    retro.works.map(() => 'investigated'),
    'the result states every Work the Retro handed over',
  );
  assert.deepEqual(
    retro.candidates.map(candidate => [candidate.destination, candidate.category, candidate.title]),
    [['repository', 'information-access', 'Dizer no AGENTS.md onde estão as decisões de banco']],
    'the Candidate the Operator reads',
  );
  assert.ok(retro.candidates[0]!.works.length >= 1, 'the Candidate cites the Works that sustain it');
});

When('o Retrospector registra {int} Candidatos do repositório', async function (this: FactoryWorld, count: number) {
  const { agents } = await this.factory();
  const retro = await this.untilRetro(r => r.state === 'investigating');
  await agents.retrospectorConcludes(
    (missing, probe) => this.until(missing, probe),
    {
      works: retro.works.map(work => ({ work_id: work.work_id, state: 'investigated' })),
      candidates: Array.from({ length: count }, (_, index) => ({
        destination: 'repository',
        category: 'automated-check',
        title: `Candidato ${index + 1} do total do carrinho`,
        text: `O Work corrigiu o mesmo erro ${index + 1} vezes: um teste do total evitaria a Correção.`,
        evidence: [{ work_id: retro.works[0]!.work_id, moment: `${index + 1}ª Correção` }],
      })),
    },
    retro.works[0]?.ticket,
  );
});

Then('a issue do Candidato nasce no GitHub com o cabeçalho, o texto, a evidência e as labels', async function (this: FactoryWorld) {
  const issue = await this.until(
    () => 'a issue do Candidato não nasceu no GitHub',
    async () => await this.retroIssue(),
  );
  const retro = await this.untilRetro(r => r.candidates.length > 0);
  const { world } = await this.factory();
  const pull = await this.pullRequest();
  const body = issue.body ?? '';
  assert.equal(issue.title, 'Dizer no AGENTS.md onde estão as decisões de banco');
  assert.match(body.split('\n')[0]!, /^<!-- software-factory:retro-candidate:[0-9a-f-]+ -->$/);
  assert.ok(body.includes('**Candidato de Retro, gerado por IA**'));
  assert.ok(body.includes(retro.retro_id), 'o cabeçalho nomeia a Retro');
  assert.ok(body.includes('O Builder parou para perguntar o banco: o repositório não diz onde a decisão está registrada.'));
  assert.ok(body.includes('[acme/project#3](https://github.com/acme/project/issues/3)'), 'a evidência liga o Ticket do Work citado');
  assert.ok(body.includes(`[PR #${pull.number}](https://github.com/acme/project/pull/${pull.number})`), 'a evidência liga o PR do Work citado');
  for (const label of ['factory:retro', 'needs-triage'])
    assert.ok(
      issue.labels.some(item => item.name === label),
      `a issue carrega a label ${label}`,
    );
  for (const path of [world.root, '/workspace/checkout', '/artifacts', '/home/']) assert.ok(!body.includes(path), `o corpo não leva caminho do host (${path})`);
});

Then('a CLI mostra a Retro concluída com o Candidato e o link da issue', async function (this: FactoryWorld) {
  const retro = await this.untilRetro(r => r.state === 'completed');
  assert.equal(retro.state, 'completed', JSON.stringify(retro));
  assert.equal(retro.code, null);
  assert.deepEqual(
    retro.works.map(work => work.state),
    retro.works.map(() => 'investigated'),
    'the result states every Work the Retro handed over',
  );
  assert.deepEqual(
    retro.candidates.map(candidate => [candidate.destination, candidate.category, candidate.title]),
    [['repository', 'information-access', 'Dizer no AGENTS.md onde estão as decisões de banco']],
    'the Candidate the Operator reads',
  );
  assert.ok(retro.candidates[0]!.works.length >= 1, 'the Candidate cites the Works that sustain it');
  const issue = await this.until(
    () => 'o GitHub não tem a issue do Candidato',
    async () => await this.retroIssue(),
  );
  const publication = retro.candidates[0]!.publication;
  assert.equal(publication?.state, 'published', JSON.stringify(publication));
  assert.equal(publication?.state === 'published' && publication.issue.url, `https://github.com/acme/project/issues/${issue.number}`);
});

Then('o Jira tem o Card do Candidato de Retro com o tipo configurado, o componente da rota e as labels', async function (this: FactoryWorld) {
  const card = await this.until(
    () => 'o Jira não tem o Card do Candidato de Retro',
    async () => await this.jiraRetroCard(),
  );
  const retro = await this.untilRetro(r => r.candidates.length > 0);
  assert.equal(card.projectId, '10010', 'o Card nasce no projeto da fonte');
  assert.equal(card.issueTypeId, '10101', 'o tipo é o `issueTypeId` configurado');
  assert.deepEqual(card.components, [this.routedComponent], 'o componente é o da rota do repositório');
  assert.deepEqual([...card.labels].sort(), ['factory:retro', 'needs-triage'], 'as duas labels: a de retro e a de pedido de Triagem');
  assert.equal(card.summary, 'Dizer no AGENTS.md onde estão as decisões de banco', 'o resumo é o título do Candidato');
  const description = JSON.stringify(card.descriptionDocument ?? '');
  assert.ok(description.includes('software-factory:retro-candidate:'), 'o marcador do Candidato');
  assert.ok(description.includes('Candidato de Retro, gerado por IA'), 'o cabeçalho fixo da fábrica');
  assert.ok(description.includes(retro.retro_id), 'o cabeçalho nomeia a Retro');
  assert.ok(description.includes('O Builder parou para perguntar o banco: o repositório não diz onde a decisão está registrada.'));
  assert.ok(description.includes('https://equipe.atlassian.net/browse/PAG-42'), 'a evidência liga o Card do Work citado');
  assert.ok(description.includes('https://github.com/acme/project/pull/'), 'a evidência liga o PR do Work citado');
  const { world } = await this.factory();
  for (const path of [world.root, '/workspace/checkout', '/artifacts', '/home/'])
    assert.ok(!description.includes(path), `a descrição não leva caminho do host (${path})`);
});

Then('a CLI mostra a Retro concluída com o Candidato e o link do Card', async function (this: FactoryWorld) {
  const retro = await this.untilRetro(r => r.state === 'completed');
  assert.equal(retro.state, 'completed', JSON.stringify(retro));
  assert.equal(retro.code, null);
  assert.deepEqual(
    retro.works.map(work => work.state),
    retro.works.map(() => 'investigated'),
    'o resultado diz o estado de cada Work entregue',
  );
  assert.deepEqual(
    retro.candidates.map(candidate => [candidate.destination, candidate.category, candidate.title]),
    [['repository', 'information-access', 'Dizer no AGENTS.md onde estão as decisões de banco']],
  );
  const card = await this.until(
    () => 'o Jira não tem o Card do Candidato',
    async () => await this.jiraRetroCard(),
  );
  const publication = retro.candidates[0]!.publication;
  assert.equal(publication?.state, 'published', JSON.stringify(publication));
  assert.equal(publication?.state === 'published' && publication.issue.url, `https://equipe.atlassian.net/browse/${card.key}`);
});

Then('a CLI mostra o Pedido de Triagem do Card do Candidato em investigação', async function (this: FactoryWorld) {
  const card = await this.until(
    () => 'o Jira não tem o Card do Candidato',
    async () => await this.jiraRetroCard(),
  );
  let last: unknown;
  return this.until(
    () => `a CLI não mostra o Pedido de Triagem do Card do Candidato em investigação: ${JSON.stringify(last)}`,
    async () => {
      const request = await this.triageRequestFor(card.key);
      last = request && { state: request.state, endCode: request.endCode };
      return request && terms['em investigação'](request) ? true : undefined;
    },
  );
});

Then('a CLI mostra um Trabalho em execução para o Card do Candidato', async function (this: FactoryWorld) {
  const card = await this.until(
    () => 'o Jira não tem o Card do Candidato',
    async () => await this.jiraRetroCard(),
  );
  return this.until(
    () => 'a CLI não mostra um Trabalho em execução para o Card do Candidato',
    async () => {
      const works = await this.works();
      return works.some(work => work.ticket.tracker === 'jira' && work.ticket.key === card.key && terms['em execução'](work)) ? true : undefined;
    },
  );
});

Then('o Relatório da Retro traz o Candidato não publicado com o código {string}', async function (this: FactoryWorld, code: string) {
  const shown = await this.retroShown();
  assert.ok(shown?.report, 'a CLI não mostra o Relatório da Retro');
  const report = shown.report;
  const section = report.slice(report.indexOf('## Candidatos não publicados'), report.indexOf('## Candidatos da fábrica'));
  assert.ok(
    section.includes('Dizer no AGENTS.md onde estão as decisões de banco') && section.includes(`\`${code}\``),
    `o Relatório da Retro não traz o Candidato não publicado com o código ${code}: ${section}`,
  );
});

Then('o Jira não tem o Card do Candidato de Retro', async function (this: FactoryWorld) {
  await this.fullCycle();
  assert.deepEqual(await this.jiraRetroCards(), [], 'o Jira não deveria ter o Card do Candidato de Retro');
});

Given('que o Jira recusa a criação do Card do Candidato com um campo obrigatório', function (this: FactoryWorld) {
  return this.jiraRefusesCardCreation(400);
});

Then('o GitHub tem a issue do Candidato de Retro', async function (this: FactoryWorld) {
  const issues = await this.until(
    () => 'o GitHub não tem a issue do Candidato de Retro',
    async () => {
      const found = await this.retroIssues();
      return found.length > 0 ? found : undefined;
    },
  );
  assert.equal(issues.length, 1, 'one issue, never a duplicate');
});

Then('o GitHub tem {int} issues do Candidato de Retro', async function (this: FactoryWorld, count: number) {
  const issues = await this.until(
    () => `o GitHub não tem ${count} issues do Candidato de Retro`,
    async () => {
      const found = await this.retroIssues();
      return found.length > 0 ? found : undefined;
    },
  );
  assert.equal(issues.length, count);
  assert.deepEqual(
    issues.map(item => item.title),
    Array.from({ length: count }, (_, index) => `Candidato ${index + 1} do total do carrinho`),
    'the first Candidates in the result order become issues',
  );
});

Then(
  'a CLI mostra a Retro concluída com {int} Candidatos publicados e {int} não publicados por teto',
  async function (this: FactoryWorld, published: number, ceiling: number) {
    const retro = await this.untilRetro(r => r.state === 'completed');
    assert.equal(retro.state, 'completed', JSON.stringify(retro));
    assert.equal(retro.code, null);
    const publications = retro.candidates.map(candidate => candidate.publication);
    assert.equal(publications.filter(item => item?.state === 'published').length, published);
    const notPublished = publications.filter(item => item?.state === 'not-published');
    assert.equal(notPublished.length, ceiling);
    assert.ok(
      notPublished.every(item => item?.state === 'not-published' && item.code === 'RETRO_TICKETS_CEILING'),
      'the leftovers are the ceiling of Tickets',
    );
  },
);

Then('o GitHub recebeu {int} tentativas de criar a issue', async function (this: FactoryWorld, attempts: number) {
  assert.equal(await this.issueCreationAttempts(), attempts);
});

When('o operador cancela os Pedidos de Triagem das issues', function (this: FactoryWorld) {
  return this.operatorCancelsRetroTriage();
});

When(
  'o Retrospector marca o Work do Ticket {string} como já tratado e investiga o Work do Ticket {string}',
  async function (this: FactoryWorld, treated: string, investigated: string) {
    const { agents } = await this.factory();
    const retro = await this.untilRetro(r => r.state === 'investigating');
    const reference = await this.retroCloneCommit();
    const treatedTicket = this.ticketReference(treated);
    const investigatedTicket = this.ticketReference(investigated);
    const works = retro.works.map(work => {
      if (work.ticket === treatedTicket) return { work_id: work.work_id, state: 'addressed', reference };
      if (work.ticket === investigatedTicket) return { work_id: work.work_id, state: 'investigated' };
      throw new Error(`o Work ${work.ticket} não é nenhum dos dois do cenário`);
    });
    await agents.retrospectorConcludes((missing, probe) => this.until(missing, probe), { works, candidates: [] });
  },
);

Then(
  'a CLI mostra a Retro concluída com o Work do Ticket {string} já tratado e o do Ticket {string} investigado',
  async function (this: FactoryWorld, treated: string, investigated: string) {
    const retro = await this.untilRetro(r => r.state === 'completed');
    assert.equal(retro.code, null, JSON.stringify(retro));
    const byTicket = new Map(retro.works.map(work => [work.ticket, work]));
    const reference = await this.retroCloneCommit();
    assert.deepEqual(
      [byTicket.get(this.ticketReference(treated))?.state, byTicket.get(this.ticketReference(treated))?.reference],
      ['addressed', reference],
      'o Work já tratado aponta o commit do clone que o tratou',
    );
    assert.equal(byTicket.get(this.ticketReference(investigated))?.state, 'investigated');
    assert.equal(retro.passed, 2, 'os dois Works passaram');
  },
);

When(
  'o Retrospector não alcança o Work do Ticket {string} e investiga o Work do Ticket {string}',
  async function (this: FactoryWorld, unreached: string, investigated: string) {
    const { agents } = await this.factory();
    const retro = await this.untilRetro(r => r.state === 'investigating');
    const unreachedTicket = this.ticketReference(unreached);
    const investigatedTicket = this.ticketReference(investigated);
    const works = retro.works.map(work => {
      if (work.ticket === unreachedTicket) return { work_id: work.work_id, state: 'not-reached' };
      if (work.ticket === investigatedTicket) return { work_id: work.work_id, state: 'investigated' };
      throw new Error(`o Work ${work.ticket} não é nenhum dos dois do cenário`);
    });
    await agents.retrospectorConcludes((missing, probe) => this.until(missing, probe), { works, candidates: [] });
  },
);

Then(
  'a CLI mostra a Retro concluída com o Work do Ticket {string} não alcançado e o do Ticket {string} investigado',
  async function (this: FactoryWorld, unreached: string, investigated: string) {
    const retro = await this.untilRetro(r => r.state === 'completed');
    assert.equal(retro.code, null, JSON.stringify(retro));
    const byTicket = new Map(retro.works.map(work => [work.ticket, work]));
    assert.equal(byTicket.get(this.ticketReference(unreached))?.state, 'not-reached');
    assert.equal(byTicket.get(this.ticketReference(investigated))?.state, 'investigated');
    assert.equal(retro.passed, 1, 'o Work investigado passou; o não alcançado continua elegível');
  },
);

Then('a CLI mostra a Retro em investigação só com o Work do Ticket {string}', async function (this: FactoryWorld, name: string) {
  const retro = await this.untilRetro(r => r.state === 'investigating');
  assert.deepEqual(
    retro.works.map(work => work.ticket),
    [this.ticketReference(name)],
    'só o Work não alcançado volta na Retro seguinte',
  );
});

When('o Retrospector investiga o Work entregue', async function (this: FactoryWorld) {
  const { agents } = await this.factory();
  const retro = await this.untilRetro(r => r.state === 'investigating');
  await agents.retrospectorConcludes((missing, probe) => this.until(missing, probe), {
    works: retro.works.map(work => ({ work_id: work.work_id, state: 'investigated' })),
    candidates: [],
  });
});

Then('a CLI mostra a Retro concluída com o Work investigado', async function (this: FactoryWorld) {
  const retro = await this.untilRetro(r => r.state === 'completed');
  assert.equal(retro.code, null, JSON.stringify(retro));
  assert.deepEqual(
    retro.works.map(work => work.state),
    ['investigated'],
  );
  assert.equal(retro.passed, 1);
});

Then('a CLI mostra a Retro concluída sem Work entregue', async function (this: FactoryWorld) {
  const retro = await this.untilRetro(r => r.state === 'completed' && r.works.length === 0);
  assert.deepEqual([retro.code, retro.works, retro.passed], [null, [], 0]);
});

When('o Retrospector falha por um motivo passageiro nas duas tentativas', async function (this: FactoryWorld) {
  const { agents } = await this.factory();
  await this.rememberImpedimentsBeforeRetroEnds();
  await agents.retrospectorFails((missing, probe) => this.until(missing, probe));
  await agents.retrospectorFails((missing, probe) => this.until(missing, probe));
});

Then('a CLI mostra a Retro como falha com o código {string}', async function (this: FactoryWorld, code: string) {
  const retro = await this.untilRetro(r => r.state === 'failed' && r.code === code);
  assert.equal(retro.state, 'failed', JSON.stringify(retro));
  assert.equal(retro.code, code);
  assert.deepEqual(retro.candidates, [], 'uma Retro que falhou não deixa relatório');
  assert.deepEqual(
    retro.works.map(work => work.state),
    retro.works.map(() => null),
    'nenhum resultado foi registrado',
  );
});

Then('o Trabalho não ganha Bloqueio pela Retro', async function (this: FactoryWorld) {
  const { same, before, after } = await this.impedimentsUnchangedSinceRetro();
  assert.ok(same, `a Retro que falhou não vira Bloqueio do Work (antes: ${before}; depois: ${after})`);
});

Then('a CLI mostra a Retro em investigação com o Trabalho do Ticket', async function (this: FactoryWorld) {
  const ticket = this.ticketReference();
  const retro = await this.untilRetro(r => r.state === 'investigating' && r.works.some(work => work.ticket === ticket));
  assert.equal(retro.state, 'investigating', JSON.stringify(retro));
  assert.ok(
    retro.works.some(work => work.ticket === ticket),
    'o Work entregue continua elegível para a Retro seguinte',
  );
});

When('o desenvolvedor faz o merge do PR', function (this: FactoryWorld) {
  return this.developerMerges();
});
When('passam {int} dias', function (this: FactoryWorld, days: number) {
  return this.daysPass(days);
});
When(/^a agenda da fábrica avança (\d+) minutos?$/, function (this: FactoryWorld, minutes: string) {
  return this.calendarMinutesPass(Number(minutes));
});
When('o desenvolvedor faz o merge do PR do Ticket {string}', function (this: FactoryWorld, name: string) {
  return this.developerMerges(name);
});
When('outra pessoa fecha o PR sem merge', function (this: FactoryWorld) {
  return this.otherPersonClosesPullRequest();
});
When('o Builder entrega uma proposta', function (this: FactoryWorld) {
  return builderProposes(this);
});
When('os Revisores não apontam achados', function (this: FactoryWorld) {
  return reviewersFindNothing(this);
});
When('os Revisores não apontam achados e registram a observação {string}', async function (this: FactoryWorld, note: string) {
  await (await this.factory()).agents.reviewersObserve(this.until.bind(this), note);
});
When('o Builder publica a proposta num PR rascunho', function (this: FactoryWorld) {
  return builderPublishes(this);
});
When('o Builder publica a proposta num PR rascunho, com os Achados dos Revisores', async function (this: FactoryWorld) {
  await (await this.factory()).agents.builderPublishes(this.until.bind(this), await workOf(this), { findings: true });
});
When('o Builder publica a proposta num PR rascunho, com as Observações dos Revisores', async function (this: FactoryWorld) {
  await (await this.factory()).agents.builderPublishes(this.until.bind(this), await workOf(this), { notes: true });
});
When('o Builder registra a nota {string} e entrega uma proposta', function (this: FactoryWorld, text: string) {
  return builderRegistersNote(text)(this);
});
When('o Builder registra a nota {string} e entrega outra proposta', function (this: FactoryWorld, text: string) {
  return builderRegistersNote(text, true)(this);
});
When('o Builder registra a nota {string} e continua trabalhando', async function (this: FactoryWorld, text: string) {
  await (await this.factory()).agents.builderNotesAndWorks(this.until.bind(this), text);
});
When('o Builder pergunta {string} e para', function (this: FactoryWorld, question: string) {
  return builderAsks(question)(this);
});
When('o desenvolvedor responde {string} no Ticket', function (this: FactoryWorld, answer: string) {
  return this.answersOnTicket(answer, 'developer');
});
When('outra pessoa responde {string} no Ticket', function (this: FactoryWorld, answer: string) {
  return this.answersOnTicket(answer, 'other person');
});
When('o operador responde {string} pela CLI', function (this: FactoryWorld, answer: string) {
  return this.operatorAnswers(answer);
});
When('o Builder recebe a resposta {string} e entrega uma proposta', function (this: FactoryWorld, answer: string) {
  return builderReceivesAndProposes(answer)(this);
});
When('o Builder do Ticket {string} entrega uma proposta', function (this: FactoryWorld, name: string) {
  return builderProposes(this, name);
});
When('os Revisores do Ticket {string} não apontam achados', function (this: FactoryWorld, name: string) {
  return reviewersFindNothing(this, name);
});
When('o Builder do Ticket {string} publica a proposta num PR rascunho', function (this: FactoryWorld, name: string) {
  return builderPublishes(this, name);
});
When('o Builder começa o comando {string}', async function (this: FactoryWorld, command: string) {
  await (await this.factory()).agents.builderStarts(this.until.bind(this), command);
});
/** The Execution whose Sandbox died in the scenario: the one whose Loss the CLI must show. */
const lost = new WeakMap<FactoryWorld, string>();
When('o Sandbox do Builder morre', async function (this: FactoryWorld) {
  lost.set(this, await this.sandboxDies());
});
When('o Sandbox do Builder do Ticket {string} morre', async function (this: FactoryWorld, name: string) {
  lost.set(this, await this.sandboxDies(name));
});
When('o host perde o Sandbox do Builder sem registrar que ele parou', function (this: FactoryWorld) {
  return this.sandboxVanishes();
});
/**
 * The Recovery of the Ticket `name`'s Work as the CLI shows it: its new Execution runs on `adapter`, after the one whose Sandbox died ran on
 * `previous`. The persisted wait before the Recovery passes at once: the calendar jumps past it once, never with each polling cycle.
 */
async function recoveryShown(world: FactoryWorld, name: string, adapter: string, previous: string) {
  const { session } = await world.factory();
  let jumped = false;
  const recovery = await shown(
    world,
    `com a Recuperação em execução no ${adapter}, depois da Execução perdida no ${previous}`,
    work => {
      if (!jumped && work.pendingRecovery?.waitSeconds !== undefined) {
        session.calendar += work.pendingRecovery.waitSeconds * 1000;
        jumped = true;
      }
      const lostOn = work.previousExecutions.find(execution => execution.executionId === lost.get(world))?.adapter;
      return terms['em execução no'](work, adapter) && terms['uma recuperação gasta'](work) && lostOn === previous && Boolean(work.execution!.start);
    },
    name,
  );
  // The Recovery starts from the Work's branch, whichever adapter it runs on.
  const branch = await world.checkoutBranch(recovery.execution!);
  assert.ok(branch !== null && branch === recovery.branch, `o checkout da Recuperação não parte da branch do Trabalho: ${branch}`);
}
When('o Builder é interrompido com trabalho não confirmado no repositório e o Sandbox continua vivo', async function (this: FactoryWorld) {
  await (await this.factory()).agents.builderInterruptedWithUncommittedWork(this.until.bind(this));
});
When(
  'o Builder retoma a partir do checkpoint, que a fábrica avisa ser automático e possivelmente incompleto, e entrega uma proposta',
  async function (this: FactoryWorld) {
    await this.recoveryWaitPasses();
    await (await this.factory()).agents.builderResumesFromCheckpoint(this.until.bind(this));
    assert.equal(
      await this.builderCheckout(),
      (await this.works())[0]?.preservation?.commit,
      'o checkout do Builder não começa do trabalho que a CLI mostra como preservado',
    );
    return builderProposes(this);
  },
);
When(
  'o Builder retoma numa sessão substituta, que sabe que {string} ficou incerto, e entrega uma proposta',
  async function (this: FactoryWorld, command: string) {
    await this.recoveryWaitPasses();
    await (await this.factory()).agents.builderSubstitutes(this.until.bind(this), command);
    return builderProposes(this);
  },
);
/** The specification the developer writes in a comment of a long Ticket: far more text than the reference and the summary the prompt carries. */
const longSpecification = `## Especificação\n${Array.from({ length: 240 }, (_, line) => `- Regra ${line + 1}: o upload repete com espera crescente.`).join('\n')}`;
/** The Builder reads the whole long Ticket with read_ticket, while its prompt carries only the Ticket's reference and summary. */
const builderReadsLongSpecification: Step = async world => {
  const read = await (await world.factory()).agents.builderReadsTicket(world.until.bind(world));
  assert.ok(read.ticket.includes(longSpecification), 'o Builder não leu a especificação inteira do Ticket');
  assert.ok(!read.prompt.includes(longSpecification), 'o prompt do Builder traz a especificação inteira');
};
Given('um Ticket no GitHub com uma especificação longa num comentário do desenvolvedor', async function (this: FactoryWorld) {
  await ticket(this);
  await this.developerCommentsOnTicket(longSpecification);
});
When('o Builder lê a especificação longa inteira do Ticket', function (this: FactoryWorld) {
  return builderReadsLongSpecification(this);
});
When(
  'o Builder retoma numa sessão substituta, que sabe que {string} ficou incerto, e lê a especificação longa inteira do Ticket',
  async function (this: FactoryWorld, command: string) {
    await this.recoveryWaitPasses();
    await (await this.factory()).agents.builderSubstitutes(this.until.bind(this), command);
    return builderReadsLongSpecification(this);
  },
);
When('o operador reinicia a fábrica', function (this: FactoryWorld) {
  return this.operatorRestarts();
});
When('o operador reinicia a fábrica, que para sem a cessação confirmada', function (this: FactoryWorld) {
  return this.operatorRestarts('uncertain');
});
When('o Builder retoma o Trabalho e entrega uma proposta', async function (this: FactoryWorld) {
  await (await this.factory()).agents.builderResumes(this.until.bind(this));
  return builderProposes(this);
});
When('o desenvolvedor tira a label do Ticket/card', function (this: FactoryWorld) {
  return developerRemovesLabel(this);
});
When('o desenvolvedor tira a label do Ticket {string}', function (this: FactoryWorld, name: string) {
  return this.developerRemovesLabel(name);
});
When('o operador cancela o Trabalho pela CLI', function (this: FactoryWorld) {
  return this.operatorCancels();
});
When('o operador concede {int} dólar de custo pela CLI', function (this: FactoryWorld, usd: number) {
  return this.operatorGrants('cost', usd);
});
When('passam {int} minutos', function (this: FactoryWorld, minutes: number) {
  return this.timePasses(minutes);
});
When('passam {int} horas', function (this: FactoryWorld, hours: number) {
  return this.timePasses(hours * 60);
});
When('o check {string} começa a rodar', function (this: FactoryWorld, check: string) {
  return this.checkReports(check, { status: 'in_progress', conclusion: null });
});
When('o check {string} passa', function (this: FactoryWorld, check: string) {
  return this.checkReports(check, { status: 'completed', conclusion: 'success' });
});
When('o check {string} falha', function (this: FactoryWorld, check: string) {
  return this.checkReports(check, { status: 'completed', conclusion: 'failure' });
});
When('o desenvolvedor pede mudanças no review do PR: {string}', function (this: FactoryWorld, text: string) {
  return this.requestsChanges(text, 'developer');
});
When('uma pessoa de fora do repositório pede mudanças no review do PR: {string}', function (this: FactoryWorld, text: string) {
  return this.requestsChanges(text, 'other person');
});
When('o desenvolvedor pede um Reparo em comentário no PR: {string}', function (this: FactoryWorld, reason: string) {
  return this.requestsRepairOnPullRequest(reason);
});
When('o desenvolvedor faz o merge de outro PR, que entra em conflito com o PR do Trabalho', function (this: FactoryWorld) {
  return this.mergesConflictingPullRequest();
});
When('o desenvolvedor faz o merge de outro PR, que muda a Declaração de ambiente', function (this: FactoryWorld) {
  return this.mergesEnvironmentChange();
});
When('o Builder entrega outra proposta', function (this: FactoryWorld) {
  return builderProposesAgain()(this);
});
When('o Builder entrega outra proposta para o pedido {string}', function (this: FactoryWorld, request: string) {
  return builderProposesAgain(undefined, request)(this);
});
When('o Builder incorpora a base e entrega outra proposta', function (this: FactoryWorld) {
  return builderProposesAgain(incorporatedHead)(this);
});
When('o Builder publica a proposta no mesmo PR', function (this: FactoryWorld) {
  return builderPublishesOnSamePullRequest(this);
});

Then('a CLI mostra um Trabalho em execução', function (this: FactoryWorld) {
  return showsExecuting(this);
});
Then('a CLI mostra um Trabalho em execução para o Ticket', function (this: FactoryWorld) {
  return showsExecuting(this);
});
Then('a CLI mostra um Trabalho em execução para o card', function (this: FactoryWorld) {
  return showsExecuting(this);
});
Then('a CLI mostra um Trabalho em execução para o Ticket {string}', function (this: FactoryWorld, name: string) {
  return showsExecuting(this, name);
});
Then('a CLI mostra o Trabalho do Ticket {string} em execução no {word}', function (this: FactoryWorld, name: string, adapter: string) {
  return shown(this, `em execução no ${adapter}`, work => terms['em execução no'](work, adapter), name);
});
Then(
  /^a CLI mostra a Recuperação do Trabalho do Ticket "([^"]+)" em execução no (\w+), sem Migração$/,
  function (this: FactoryWorld, name: string, adapter: string) {
    return recoveryShown(this, name, adapter, adapter);
  },
);
Then(
  /^a CLI mostra a Recuperação do Trabalho do Ticket "([^"]+)" em execução no (\w+), migrada do (\w+)$/,
  function (this: FactoryWorld, name: string, adapter: string, previous: string) {
    return recoveryShown(this, name, adapter, previous);
  },
);
Then('a CLI mostra a limpeza do Trabalho do Ticket {string} concluída no lambda e no daytona', async function (this: FactoryWorld, name: string) {
  const work = await shown(this, 'Entregue, com a limpeza concluída', item => terms.Entregue(item) && terms['limpeza concluída'](item), name);
  // The Limpeza leaves its mark in the records of each adapter it removed the Work's environment from.
  assert.deepEqual(await this.removedFrom(work.execution!.dispatch.environment!), ['lambda', 'daytona'], 'a limpeza não passou pelos dois adapters');
});
Then('a CLI mostra a limpeza do Trabalho do Ticket {string} concluída', function (this: FactoryWorld, name: string) {
  return shown(this, 'Entregue, com a limpeza concluída', item => terms.Entregue(item) && terms['limpeza concluída'](item), name);
});
When('o Ticket {string} ganha o Ticket {string} como Dependência', function (this: FactoryWorld, name: string, dependency: string) {
  return this.linksDependency(name, dependency);
});
Then(
  'o PR do Trabalho do Ticket {string} passa a apontar para a branch do PR do Trabalho do Ticket {string}',
  async function (this: FactoryWorld, name: string, base: string) {
    const branch = (await pullOf(this, base)).head.ref;
    await this.until(
      () => `o PR do Ticket "${name}" não aponta para ${branch}`,
      async () => ((await pullOf(this, name)).base?.ref === branch ? true : undefined),
    );
  },
);
Then('os dois PRs formam uma stack nativa, com o do Ticket {string} embaixo', async function (this: FactoryWorld, bottom: string) {
  const below = (await pullOf(this, bottom)).number;
  const numbers = (await this.github()).pulls.map(item => item.number);
  const expected = [below, ...numbers.filter(number => number !== below)];
  let last: unknown;
  await this.until(
    () => `o GitHub não tem a stack ${JSON.stringify(expected)}: ${JSON.stringify(last)}`,
    async () => ((last = await this.nativeStacks()), JSON.stringify(last) === JSON.stringify([expected]) ? true : undefined),
  );
});
Then('a CLI mostra o Trabalho do Ticket {string} empilhado sobre o do Ticket {string}', function (this: FactoryWorld, name: string, base: string) {
  const label = `#${this.ticketNumber(base)}`;
  return shown(this, `empilhado sobre ${label}`, work => work.stack?.ticket === label, name);
});
Then('a CLI mostra o Trabalho do Ticket {string} como Pronto para revisão humana', function (this: FactoryWorld, name: string) {
  return showsReady(this, name);
});
Then('a CLI mostra o Trabalho do Ticket {string} esperando a Dependência', function (this: FactoryWorld, name: string) {
  return shown(this, 'esperando a Dependência', terms['esperando a Dependência'], name);
});
Then('a CLI mostra o Trabalho do card esperando a Dependência', function (this: FactoryWorld) {
  return shown(this, 'esperando a Dependência', terms['esperando a Dependência']);
});
Then('a CLI mostra o Trabalho preparado com a Declaração de ambiente nova', async function (this: FactoryWorld) {
  const change = this.environmentChange!;
  let last: unknown;
  await this.until(
    () => `a CLI não mostra o Trabalho preparado com a Declaração de ambiente nova (${change.commit}, ${change.sha256}): ${JSON.stringify(last)}`,
    async () => {
      const { work } = await this.show();
      const pin = work.environment?.state === 'pinned' ? work.environment.pin : null;
      const prepared = work.execution?.request.environment?.declarationSha256;
      const changed = work.history.some(
        item => 'detail' in item && item.detail?.startsWith('environment-changed:') && item.detail.endsWith(`->${change.commit}:${change.sha256}`),
      );
      last = { pin: pin && [pin.commit, pin.sha256], prepared, changed };
      return pin?.commit === change.commit && pin.sha256 === change.sha256 && prepared === change.sha256 && changed ? true : undefined;
    },
  );
});
Then('a CLI mostra o Trabalho do Ticket {string} esperando um Slot', async function (this: FactoryWorld, name: string) {
  await shown(this, 'esperando um Slot', terms['esperando um Slot'], name);
  // Waiting holds for a full cycle: a Work that takes a free Slot a cycle after its Dependencies are evaluated is not waiting for one.
  await this.fullCycle();
  const works = await worksOf(this, name);
  assert.ok(
    works.length === 1 && terms['esperando um Slot'](works[0]!),
    `a CLI não continua mostrando o Trabalho do Ticket "${name}" esperando um Slot: ${JSON.stringify(works.map(work => work.phase))}`,
  );
});
Then('a CLI continua sem mostrar Trabalho', async function (this: FactoryWorld) {
  await this.fullCycle();
  assert.deepEqual(
    (await this.works()).map(work => work.ticket.number),
    [],
    'a CLI mostra Trabalho',
  );
});
/** The Claims on the Ticket `name` (without a name, the scenario's only Ticket). */
const claimsOf = async (world: FactoryWorld, name?: string) =>
  (await world.ticketComments(name)).filter(world.inJira ? terms['Reivindicação no card'] : terms.Reivindicação);
/** The Works the CLI shows for the Ticket `name` (without a name, the scenario's only Ticket). */
const cyclesOf = worksOf;
const ticketGetsClaim = (world: FactoryWorld, name?: string) =>
  world.until(
    () => `o Ticket${name === undefined ? '' : ` "${name}"`} não recebeu um comentário com a Reivindicação`,
    async () => ((await claimsOf(world, name)).length > 0 ? true : undefined),
  );
Given('o Jira recusa os comentários da fábrica', function (this: FactoryWorld) {
  return this.jiraRefusesComments();
});
When('o Jira volta a aceitar os comentários da fábrica', function (this: FactoryWorld) {
  return this.jiraRefusesComments(false);
});
Given('o GitHub recusa os comentários da fábrica', function (this: FactoryWorld) {
  return this.githubRefusesComments();
});
When('o GitHub volta a aceitar os comentários da fábrica', async function (this: FactoryWorld) {
  await this.githubRefusesComments(false);
  return this.commentWaitPasses();
});
Then('o Ticket/card recebe um comentário com a Reivindicação', function (this: FactoryWorld) {
  return ticketGetsClaim(this);
});
Then('o Ticket {string} recebe um comentário com a Reivindicação', function (this: FactoryWorld, name: string) {
  return ticketGetsClaim(this, name);
});
Then('o Ticket/card recebe uma Reivindicação para cada Trabalho', function (this: FactoryWorld) {
  let last = { claims: 0, works: 0 };
  return this.until(
    () => `o Ticket não recebeu uma Reivindicação para cada Trabalho: ${JSON.stringify(last)}`,
    async () => {
      last = { claims: (await claimsOf(this)).length, works: (await cyclesOf(this)).length };
      return last.works > 0 && last.claims === last.works ? true : undefined;
    },
  );
});
Then('o Ticket/card continua com uma Reivindicação para cada Trabalho', async function (this: FactoryWorld) {
  await this.fullCycle();
  const claims = (await claimsOf(this)).length;
  const works = (await cyclesOf(this)).length;
  assert.equal(claims, works, `o Ticket tem ${claims} Reivindicações para ${works} Trabalhos`);
});
Then('a CLI mostra o Trabalho com a Reivindicação não publicada, com o código da recusa do GitHub e o operador como dono', function (this: FactoryWorld) {
  return shown(this, 'com a Reivindicação não publicada', terms['Reivindicação não publicada']);
});
Then('a CLI deixa de mostrar a Reivindicação não publicada', function (this: FactoryWorld) {
  let last: ListedWork['unpublishedClaim'][] = [];
  return this.until(
    () => `a CLI continua mostrando a Reivindicação não publicada: ${JSON.stringify(last)}`,
    async () => {
      last = (await this.works()).map(work => work.unpublishedClaim);
      return last.length > 0 && last.every(claim => !claim) ? true : undefined;
    },
  );
});
Then('o Ticket/card continua sem Reivindicação', async function (this: FactoryWorld) {
  await this.fullCycle();
  assert.deepEqual(await claimsOf(this), [], 'o Ticket recebeu uma Reivindicação');
});
Then('o Ticket {string} continua sem Aviso da fábrica', async function (this: FactoryWorld, name: string) {
  await this.fullCycle();
  assert.deepEqual((await this.ticketComments(name)).filter(terms['Aviso da fábrica']), [], `o Ticket "${name}" recebeu um Aviso da fábrica`);
});
Then('o Ticket {string} recebe um Aviso da recusa, com o PR e o que fazer', function (this: FactoryWorld, name: string) {
  return this.until(
    () => `o Ticket "${name}" não recebeu um Aviso da recusa que cita o PR de outra pessoa`,
    async () => ((await this.ticketComments(name)).some(comment => terms['Aviso da recusa'](comment, this.otherPullRequestNumber())) ? true : undefined),
  );
});
Then('o Ticket {string} continua com um único Aviso da recusa', async function (this: FactoryWorld, name: string) {
  await this.fullCycle();
  const notices = (await this.ticketComments(name)).filter(comment => terms['Aviso da recusa'](comment, this.otherPullRequestNumber()));
  assert.equal(notices.length, 1, `o Ticket "${name}" tem ${notices.length} Avisos da recusa`);
});
/** The refusals `factory status` shows for the Ticket `name`. */
const refusalsOf = async (world: FactoryWorld, name: string) =>
  (await world.refusedTickets()).filter(refusal => refusal.ticket.number === world.ticketNumber(name));
Then('a CLI mostra a admissão do Ticket {string} recusada, com o código e o próximo passo', function (this: FactoryWorld, name: string) {
  let last: RefusedTicketView[] = [];
  return this.until(
    () => `a CLI não mostra a admissão do Ticket "${name}" recusada, com o código e o próximo passo: ${JSON.stringify(last)}`,
    async () => {
      last = await refusalsOf(this, name);
      return last.length === 1 && terms['admissão recusada'](last[0]!, this.otherPullRequestNumber()) ? true : undefined;
    },
  );
});
Then('a CLI deixa de mostrar a admissão do Ticket {string} recusada', function (this: FactoryWorld, name: string) {
  let last: RefusedTicketView[] = [];
  return this.until(
    () => `a CLI continua mostrando a admissão do Ticket "${name}" recusada: ${JSON.stringify(last)}`,
    async () => {
      last = await refusalsOf(this, name);
      return last.length === 0 ? true : undefined;
    },
  );
});
Then('a CLI continua mostrando um único Trabalho para o Ticket', async function (this: FactoryWorld) {
  await this.fullCycle();
  const number = this.ticketNumber();
  assert.equal((await this.works()).filter(work => work.ticket.number === number).length, 1, 'a CLI não mostra um único Trabalho para o Ticket');
});
Then('a CLI mostra o Trabalho como Pronto para revisão humana', function (this: FactoryWorld) {
  return showsReady(this);
});
Then('a CLI mostra o Trabalho como Cancelado', function (this: FactoryWorld) {
  return showsCancelled(this);
});
Then('a CLI mostra o Trabalho como Cancelado, sem Execução em curso', function (this: FactoryWorld) {
  return showsCancelledWithoutExecution(this);
});
Then('a CLI mostra o Trabalho do Ticket {string} como Cancelado', function (this: FactoryWorld, name: string) {
  return shown(this, 'Cancelado', terms.Cancelado, name);
});
const showsTwoCycles: Step = world =>
  cyclesShown(world, 'dois Trabalhos para o Ticket, o novo em execução', works => works.length === 2 && terms['em execução'](works[1]!));
Then('a CLI mostra dois Trabalhos para o Ticket, o novo em execução', function (this: FactoryWorld) {
  return showsTwoCycles(this);
});
Then('a CLI mostra dois Trabalhos para o card, o novo em execução', function (this: FactoryWorld) {
  return showsTwoCycles(this);
});
Then('a CLI mostra o novo Trabalho como Pronto para revisão humana', function (this: FactoryWorld) {
  return cyclesShown(this, 'o novo Trabalho como Pronto para revisão humana', works => works.length > 1 && terms['Pronto para revisão humana'](works.at(-1)!));
});
Then('a fábrica tira a label do Ticket', function (this: FactoryWorld) {
  return factoryRemovesLabel(this);
});
Then('a CLI mostra o Trabalho como Entregue', function (this: FactoryWorld) {
  return shown(this, 'Entregue', terms.Entregue);
});
Then('a CLI mostra a limpeza do Trabalho concluída', function (this: FactoryWorld) {
  return shown(this, 'com a limpeza concluída', terms['limpeza concluída']);
});
Then('a CLI mostra que o Trabalho espera o check {string}', function (this: FactoryWorld, check: string) {
  return shown(this, `esperando o check ${check}`, work => terms['espera o check'](work, check));
});
Then('a CLI mostra a perda do Sandbox do Trabalho', function (this: FactoryWorld) {
  return shown(this, 'com a perda do Sandbox', work => terms['perda do Sandbox'](work, lost.get(this)!));
});
Then('a CLI mostra a perda do Sandbox do Trabalho, sem marcador de perda', function (this: FactoryWorld) {
  return shown(this, 'com a perda do Sandbox, sem marcador de perda', work => terms['perda do Sandbox sem marcador de perda'](work, lost.get(this)!));
});
Then('a CLI mostra o trabalho preservado por um checkpoint da fábrica, sem perda do Sandbox', function (this: FactoryWorld) {
  return shown(this, 'preservado por um checkpoint da fábrica, sem perda do Sandbox', terms['preservado por um checkpoint da fábrica']);
});
Then('a CLI mostra uma recuperação gasta', function (this: FactoryWorld) {
  return shown(this, 'com uma recuperação gasta', terms['uma recuperação gasta']);
});
Then('a CLI mostra o Trabalho sem recuperação gasta', function (this: FactoryWorld) {
  return shown(this, 'sem recuperação gasta', terms['sem recuperação gasta']);
});
Then('o Ticket recebe um comentário com a Nota do Builder {string}', function (this: FactoryWorld, text: string) {
  return ticketGetsBuilderNote(text)(this);
});
Then('o card recebe um comentário com a Nota do Builder {string}', function (this: FactoryWorld, text: string) {
  return ticketGetsBuilderNote(text)(this);
});
Then('o Ticket continua com uma Nota do Builder {string}', async function (this: FactoryWorld, text: string) {
  await this.fullCycle();
  const found = (await builderNotesOnTicket(this)).filter(comment => terms['Nota do Builder'](comment, text));
  assert.equal(found.length, 1, `o Ticket não continua com a Nota do Builder "${text}"`);
});
Then('o card continua com uma Nota do Builder {string}', async function (this: FactoryWorld, text: string) {
  await this.fullCycle();
  const found = (await builderNotesOnTicket(this)).filter(comment => terms['Nota do Builder no card'](comment, text));
  assert.equal(found.length, 1, `o card não continua com a Nota do Builder "${text}"`);
});
Then('o Ticket continua sem Nota do Builder', async function (this: FactoryWorld) {
  await this.fullCycle();
  assert.deepEqual(await builderNotesOnTicket(this), [], 'o Ticket recebeu uma Nota do Builder');
});
/** How many Notas do Builder the Ticket has, read after a full cycle so a later pass cannot publish one more. */
const ticketHasBuilderNotes =
  (count: number): Step =>
  async world => {
    await world.fullCycle();
    assert.equal((await builderNotesOnTicket(world)).length, count, `o Ticket não tem ${count} Nota(s) do Builder`);
  };
Then('o Ticket tem uma Nota do Builder', function (this: FactoryWorld) {
  return ticketHasBuilderNotes(1)(this);
});
Then('o Ticket tem duas Notas do Builder', function (this: FactoryWorld) {
  return ticketHasBuilderNotes(2)(this);
});
Then('o Ticket recebe um comentário com a Pergunta', function (this: FactoryWorld) {
  return ticketGetsQuestion(asked.get(this)!)(this);
});
Then(
  /^o Ticket recebe um comentário com a Pergunta da fábrica sobre (o orçamento de correções|o orçamento de custo|o tempo limite)$/,
  function (this: FactoryWorld, reason: StopReason) {
    return ticketGetsFactoryQuestion(reason)(this);
  },
);
Then('a CLI mostra o Trabalho aguardando resposta, sem ocupar Slot', function (this: FactoryWorld) {
  return showsAwaitingAnswer(this);
});
Then('a CLI continua mostrando o Trabalho aguardando resposta', async function (this: FactoryWorld) {
  await this.fullCycle();
  const [work] = await this.works();
  assert.ok(work && terms['aguardando resposta'](work), `a CLI não mostra o Trabalho aguardando resposta: ${JSON.stringify(work?.phase)}`);
});
Then('a CLI mostra o achado {string} não adotado, com a justificativa {string}', function (this: FactoryWorld, finding: string, justification: string) {
  let last: unknown;
  return this.until(
    () => `a CLI não mostra o achado "${finding}" não adotado, com a justificativa "${justification}": ${JSON.stringify(last)}`,
    async () => {
      const treatments = (await this.show()).chain.executions.flatMap(execution => execution.treatments);
      last = treatments;
      return treatments.some(item => terms['achado não adotado, com a justificativa'](item, finding, justification)) ? true : undefined;
    },
  );
});
Then('a CLI mostra o achado {string} sem tratamento declarado', function (this: FactoryWorld, finding: string) {
  let last: unknown;
  return this.until(
    () => `a CLI não mostra o achado "${finding}" sem tratamento declarado: ${JSON.stringify(last)}`,
    async () => {
      const treatments = (await this.show()).chain.executions.flatMap(execution => execution.treatments);
      last = treatments;
      return treatments.some(item => terms['achado sem tratamento declarado'](item, finding)) ? true : undefined;
    },
  );
});
Then('o Ticket não recebe Pergunta da fábrica', async function (this: FactoryWorld) {
  await this.fullCycle();
  const questions = (await this.ticketComments()).filter(comment => terms['Pergunta da fábrica'](comment));
  assert.deepEqual(questions, [], 'o Ticket recebeu uma Pergunta da fábrica');
});
Then('a CLI mostra a resposta como ignorada', function (this: FactoryWorld) {
  return this.until(
    () => 'a CLI não mostra a resposta como ignorada',
    async () => ((await this.show()).questions.some(terms.ignorada) ? true : undefined),
  );
});
Then('a fábrica tira o PR de rascunho', function (this: FactoryWorld) {
  return factoryUndrafts(this);
});
Then('a fábrica devolve o PR a rascunho', function (this: FactoryWorld) {
  return this.until(
    () => 'o PR continua fora de rascunho',
    async () => ((await this.pullRequest()).draft === true ? true : undefined),
  );
});
Then('o PR continua fora de rascunho', async function (this: FactoryWorld) {
  await this.fullCycle();
  assert.equal((await this.pullRequest()).draft, false, 'o PR voltou a rascunho');
});
Then('a CLI continua mostrando o Trabalho como Pronto para revisão humana', async function (this: FactoryWorld) {
  await this.fullCycle();
  const [work] = await this.works();
  assert.ok(work && terms['Pronto para revisão humana'](work), `a CLI não mostra o Trabalho Pronto para revisão humana: ${JSON.stringify(work?.phase)}`);
});
Then('a CLI mostra o Trabalho em Reparo por mudanças pedidas no review', function (this: FactoryWorld) {
  return showsInRepair('mudanças pedidas no review', repairReasons['mudanças pedidas no review'])(this);
});
Then('a CLI mostra o Trabalho em Reparo por conflito com a base', function (this: FactoryWorld) {
  return showsInRepair('conflito com a base', repairReasons['conflito com a base'])(this);
});
Then('a CLI mostra o Trabalho em Reparo por pedido do desenvolvedor', function (this: FactoryWorld) {
  return showsInRepair('pedido do desenvolvedor', repairReasons['pedido do desenvolvedor'])(this);
});
Then('a CLI mostra o Trabalho em Reparo por falha do check {string}', function (this: FactoryWorld, check: string) {
  return showsInRepair(`falha do check "${check}"`, { code: 'REQUIRED_CHECK_FAILED', subject: check })(this);
});
Then('o Ticket recebe um comentário da fábrica aceitando o pedido', function (this: FactoryWorld) {
  return this.until(
    () => 'o Ticket não recebeu um comentário da fábrica aceitando o pedido',
    async () => ((await this.ticketComments()).some(terms['aceitando o pedido']) ? true : undefined),
  );
});
Then('o PR continua rascunho', async function (this: FactoryWorld) {
  await this.fullCycle();
  assert.equal((await this.pullRequest()).draft, true, 'o PR saiu de rascunho');
});
Then('o PR traz a Observação {string}', async function (this: FactoryWorld, note: string) {
  const body = (await this.pullRequest()).body ?? '';
  const section = body.slice(body.indexOf('## Observações dos Revisores'));
  assert.ok(section.includes(note), `o PR não traz a Observação na sua seção: ${body}`);
});
Then('a branch do Trabalho some do GitHub', async function (this: FactoryWorld) {
  const branch = (await this.pullRequest()).head.ref;
  await this.until(
    () => `a branch ${branch} continua no GitHub`,
    async () => (branch in ((await this.github()).refs ?? {}) ? undefined : true),
  );
});

Given('um Pedido de Triagem em investigação', function (this: FactoryWorld) {
  return replay(this, toInvestigating);
});
Given('um card sem componente nesse projeto', function (this: FactoryWorld) {
  this.cardHasNoComponent();
  return ticket(this);
});
When('o desenvolvedor pede a Triagem do Ticket', function (this: FactoryWorld) {
  return developerRequestsTriage(this);
});
When('o desenvolvedor pede a Triagem do Ticket {string}', function (this: FactoryWorld, name: string) {
  return developerRequestsTriage(this, name);
});
When('o desenvolvedor pede a Triagem do card', function (this: FactoryWorld) {
  return developerRequestsTriage(this);
});
When('o Triador registra um Parecer com o desfecho {string}', function (this: FactoryWorld, outcome: OutcomeName) {
  return triagerConcludes(this, outcome);
});
When('o Triador da issue registra um Parecer com o desfecho {string}', async function (this: FactoryWorld, outcome: OutcomeName) {
  recordedOutcome.set(this, outcomes[outcome]);
  const reference = await this.retroIssueReference();
  await (await this.factory()).agents.triagerConcludes(this.until.bind(this), outcomes[outcome], reference);
});
Then('a CLI mostra o Pedido de Triagem da issue em investigação', function (this: FactoryWorld) {
  let last: unknown;
  return this.until(
    () => `a CLI não mostra o Pedido de Triagem da issue em investigação: ${JSON.stringify(last)}`,
    async () => {
      const request = await this.triageRequestFor(await this.retroIssueReference());
      last = request && { state: request.state, endCode: request.endCode };
      return request && terms['em investigação'](request) ? true : undefined;
    },
  );
});
Then('a CLI mostra um Trabalho em execução para a issue', async function (this: FactoryWorld) {
  const issue = await this.until(
    () => 'a issue do Candidato não existe no GitHub',
    async () => await this.retroIssue(),
  );
  await this.until(
    () => 'a CLI não mostra um Trabalho em execução para a issue do Candidato',
    async () => {
      const works = await this.works();
      return works.some(work => work.ticket.number === issue.number && terms['em execução'](work)) ? true : undefined;
    },
  );
});
When('o Triador do Ticket {string} registra um Parecer com o desfecho {string}', function (this: FactoryWorld, name: string, outcome: OutcomeName) {
  return triagerConcludes(this, outcome, name);
});
When('o Triador registra um Parecer com o desfecho {string} e o componente do repositório', function (this: FactoryWorld, outcome: OutcomeName) {
  return triagerConcludes(this, outcome, undefined, this.routedComponent);
});
When('o Builder recebe o Parecer e entrega uma proposta', function (this: FactoryWorld) {
  return builderReceivesVerdict(this);
});
When('o operador cancela o Pedido de Triagem pela CLI', function (this: FactoryWorld) {
  return this.operatorCancelsTriage();
});
Then('a CLI mostra o Pedido de Triagem do Ticket em investigação', function (this: FactoryWorld) {
  return showsInvestigating(this);
});
Then('a CLI mostra o Pedido de Triagem do Ticket {string} em investigação', function (this: FactoryWorld, name: string) {
  return showsInvestigating(this, name);
});
Then('a CLI mostra o Pedido de Triagem do Ticket {string} esperando Capacidade de Triagem', async function (this: FactoryWorld, name: string) {
  await requestShown(this, 'esperando Capacidade de Triagem', terms['esperando Capacidade de Triagem'], name);
  // Waiting holds for a full cycle: a request that starts a cycle after it is created is not waiting for capacity.
  await this.fullCycle();
  const request = await this.triageRequest(name);
  assert.ok(
    request && terms['esperando Capacidade de Triagem'](request),
    `a CLI não continua mostrando o Pedido de Triagem do Ticket "${name}" esperando Capacidade de Triagem: ${request?.state}`,
  );
});
Then('a CLI mostra o Pedido de Triagem como concluído, com o Parecer publicado', function (this: FactoryWorld) {
  return requestShown(this, 'concluído, com o Parecer publicado', terms['concluído, com o Parecer publicado']);
});
Then('a CLI mostra o Pedido de Triagem do Ticket {string} como concluído, com o Parecer publicado', function (this: FactoryWorld, name: string) {
  return requestShown(this, 'concluído, com o Parecer publicado', terms['concluído, com o Parecer publicado'], name);
});
Then('a CLI mostra o Pedido de Triagem como cancelado pelo operador, sem ocupar Capacidade de Triagem', function (this: FactoryWorld) {
  return requestShown(
    this,
    'cancelado pelo operador, sem ocupar Capacidade de Triagem',
    request => terms['cancelado pelo operador'](request) && terms['sem ocupar Capacidade de Triagem'](request),
  );
});
Then('o Ticket recebe um comentário com o Parecer', function (this: FactoryWorld) {
  return ticketGetsVerdict(this);
});
Then('o card recebe um comentário com o Parecer', function (this: FactoryWorld) {
  return ticketGetsVerdict(this);
});
Then('a fábrica troca a label de triagem do Ticket pela label de admissão', function (this: FactoryWorld) {
  return labelSwapped(this);
});
Then('a fábrica troca a label de triagem do Ticket pela label do desfecho', function (this: FactoryWorld) {
  return labelSwapped(this);
});
Then('a fábrica troca a label de triagem do card pela label de admissão', function (this: FactoryWorld) {
  return labelSwapped(this);
});
Then('a fábrica fecha o Ticket como não planejado', function (this: FactoryWorld) {
  let shownTicket: unknown;
  return this.until(
    () => `a fábrica não fechou o Ticket como não planejado: ${JSON.stringify(shownTicket)}`,
    async () => {
      const { state, state_reason } = await this.ticket();
      shownTicket = { state, state_reason };
      return state === 'closed' && state_reason === 'not_planned' ? true : undefined;
    },
  );
});
Then('a fábrica põe no card o componente do repositório', function (this: FactoryWorld) {
  return this.until(
    () => 'a fábrica não pôs no card o componente do repositório',
    async () => ((await this.cardComponents()).includes(this.routedComponent) ? true : undefined),
  );
});

Given('uma instalação com o Builder no Harness Claude Code', function (this: FactoryWorld) {
  this.builderOnClaudeCode();
});
Given('um Trabalho em execução', function (this: FactoryWorld) {
  return replay(this, toExecuting);
});
Given('um Trabalho que aguarda a quota do Harness', function (this: FactoryWorld) {
  return replay(this, [...toExecuting, hitsQuota('o Builder', 19), showsQuotaWait]);
});
Given('uma instalação com os Sandboxes no Daytona', function (this: FactoryWorld) {
  this.sandboxesOnDaytona();
});
Given('uma instalação com os Sandboxes no Lizard', function (this: FactoryWorld) {
  this.sandboxesOnLizard();
});
Given('uma instalação com os Revisores no Harness Claude Code', function (this: FactoryWorld) {
  this.reviewersOnClaudeCode();
});
Given('uma instalação com o Retrospector no Harness Claude Code', function (this: FactoryWorld) {
  this.retrospectorOnClaudeCode();
});
Given('um Trabalho em revisão', function (this: FactoryWorld) {
  return replay(this, [...toExecuting, builderProposes]);
});
Given('um Trabalho difícil entregue', function (this: FactoryWorld) {
  return replay(this, deliveredDifficultWork);
});
When(
  new RegExp(`^${harnessAgent} esbarra no limite de quota do Harness, com reinício às (\\d\\d):00$`),
  function (this: FactoryWorld, agent: AgentName, hour: string) {
    return hitsQuota(agent, Number(hour))(this);
  },
);
When(new RegExp(`^${harnessAgent} tem a credencial recusada pelo Harness$`), function (this: FactoryWorld, agent: AgentName) {
  return harnessFails(this, { agent, code: 'WORKER_CREDENTIAL_REFUSED' });
});
When(/^chegam as (\d\d):00$/, function (this: FactoryWorld, hour: string) {
  const reset = quotaReset.get(this)!;
  assert.equal(new Date(reset).getUTCHours(), Number(hour), 'o cenário chega à hora do reinício da quota');
  return this.calendarReaches(reset);
});
// A login the installation's catalog of failures gives to the operator: the credential of the Builder's model, refused.
When('o Builder falha porque o login da instalação no modelo expirou', function (this: FactoryWorld) {
  return harnessFails(this, { agent: 'o Builder', code: 'WORKER_CREDENTIAL_REFUSED' });
});
When('o desenvolvedor marca outro Ticket como pronto para agente', async function (this: FactoryWorld) {
  await this.namedTicket('outro');
  await this.developerMarksReady('outro');
});
Then(/^a CLI mostra que o Trabalho aguarda a quota do Harness até as (\d\d):00$/, async function (this: FactoryWorld, hour: string) {
  const reset = quotaReset.get(this)!;
  assert.equal(new Date(reset).getUTCHours(), Number(hour), 'o reinício que o Builder recebeu');
  await shown(this, `aguardando a quota do Harness até ${reset}`, work => terms['aguarda a quota do Harness até'](work, reset));
});
Then('a CLI mostra que o novo Trabalho aguarda a quota do Harness', function (this: FactoryWorld) {
  return showsQuotaWait(this, 'outro');
});
Then('o Ticket recebe um Aviso que diz que quem resolve é o operador', function (this: FactoryWorld) {
  return this.until(
    () => 'o Ticket não recebeu um Aviso que diz que quem resolve é o operador',
    async () => ((await this.ticketComments()).some(terms['Aviso para o operador']) ? true : undefined),
  );
});
Then('o Ticket recebe um Aviso da cessação não confirmada, com o ato do operador', function (this: FactoryWorld) {
  return this.until(
    () => 'o Ticket não recebeu um Aviso da cessação não confirmada',
    async () => ((await this.ticketComments()).some(terms['Aviso da cessação não confirmada']) ? true : undefined),
  );
});
Then('o Ticket continua com um único Aviso da cessação não confirmada', async function (this: FactoryWorld) {
  await this.fullCycle();
  const notices = (await this.ticketComments()).filter(terms['Aviso da cessação não confirmada']);
  assert.equal(notices.length, 1, `o Ticket tem ${notices.length} Avisos da cessação não confirmada`);
});
When('o Builder entrega uma proposta com a mudança de workflow como Patch de workflow', async function (this: FactoryWorld) {
  await (await this.factory()).agents.builderProposesWithWorkflowPatch(this.until.bind(this));
});
When('o Builder incorpora o push do desenvolvedor e entrega outra proposta', async function (this: FactoryWorld) {
  await (await this.factory()).agents.builderIncorporatesWorkflowPatch(this.until.bind(this));
});
When('o desenvolvedor faz push do Patch de workflow na branch do Trabalho', function (this: FactoryWorld) {
  return this.developerPushesWorkflowPatch();
});
Then('o PR traz o Patch de workflow numa seção própria', async function (this: FactoryWorld) {
  const body = (await this.pullRequest()).body ?? '';
  const section = body.slice(body.indexOf('## Patch de workflow'));
  assert.ok(body.includes('## Patch de workflow') && section.includes(workflowPatchText), `o PR não traz o Patch de workflow na sua seção: ${body}`);
});
Then('o PR recebe um Aviso da fábrica com a causa e as duas saídas', function (this: FactoryWorld) {
  return this.until(
    () => 'o PR não recebeu o Aviso do Patch de workflow',
    async () => ((await this.pullRequestComments()).some(terms['Aviso do Patch de workflow']) ? true : undefined),
  );
});
Then('o PR continua com um único Aviso do Patch de workflow', async function (this: FactoryWorld) {
  await this.fullCycle();
  const notices = (await this.pullRequestComments()).filter(terms['Aviso do Patch de workflow']);
  assert.equal(notices.length, 1, `o PR tem ${notices.length} Avisos do Patch de workflow`);
});
Then('a CLI mostra o Trabalho com o Bloqueio do Patch de workflow', function (this: FactoryWorld) {
  return shown(this, 'com o Bloqueio do Patch de workflow', terms['Bloqueio do Patch de workflow']);
});
Then('a CLI mostra o Trabalho com um Bloqueio do operador', function (this: FactoryWorld) {
  return shown(this, 'com um Bloqueio do operador', terms['Bloqueio do operador']);
});
Then('a CLI mostra o Trabalho com um Bloqueio de credencial do Harness', function (this: FactoryWorld) {
  return shown(this, 'com um Bloqueio de credencial do Harness', terms['Bloqueio de credencial do Harness']);
});
Then(/^a CLI mostra `(factory login --harness claude-code)` como próximo passo$/, function (this: FactoryWorld, command: string) {
  return shown(this, `com \`${command}\` como próximo passo`, work => terms['como próximo passo'](work, `\`${command}\``));
});

When(new RegExp(`^${reviewer} aponta o achado "([^"]+)"$`), function (this: FactoryWorld, agent: AgentName, finding: string) {
  return reviewerAnswers(agent, { finding })(this);
});
When(new RegExp(`^${reviewer} não aponta achados$`), function (this: FactoryWorld, agent: AgentName) {
  return reviewerAnswers(agent, {})(this);
});
// A transient failure, once: the factory waits and calls that Reviewer alone again.
When('o Revisor de Spec falha', function (this: FactoryWorld) {
  return reviewerAnswers('o Revisor de Spec', { failure: { code: 'WORKER_PROVIDER_UNAVAILABLE' } })(this);
});
When('o Builder corrige o achado e entrega outra proposta', function (this: FactoryWorld) {
  return builderTreats({ outcome: 'fixed' })(this);
});
When('o Builder não adota o achado, com a justificativa {string}', function (this: FactoryWorld, justification: string) {
  return builderTreats({ outcome: 'not-adopted', justification })(this);
});
When('o Builder encerra o turno sem tratar o achado', async function (this: FactoryWorld) {
  await (await this.factory()).agents.builderEndsWithoutTreating(this.until.bind(this));
});
When('o Builder entrega uma proposta declarando uma Validação que falhou', async function (this: FactoryWorld) {
  await (await this.factory()).agents.builderProposes(this.until.bind(this), { validation: 'failed' });
});
When('o Builder publica a proposta num PR rascunho, com os Gates declarados', async function (this: FactoryWorld) {
  await (await this.factory()).agents.builderPublishes(this.until.bind(this), await workOf(this), { gates: true });
});
Then('o PR traz a Validação {string} declarada como falha, com o motivo', async function (this: FactoryWorld, id: string) {
  const body = (await this.pullRequest()).body ?? '';
  const at = body.indexOf('## Gates declarados');
  assert.ok(at >= 0, `o PR não traz a seção dos Gates declarados: ${body}`);
  const section = body.slice(at);
  assert.ok(section.includes(id), `o PR não traz a seção com a Validação ${id}: ${body}`);
  assert.match(section, /falhou|failed/, `o PR não diz que a Validação falhou: ${body}`);
  assert.ok(section.includes(failedGateReason), `o PR não traz o motivo que o Builder deu: ${body}`);
});

/**
 * The Painel page the operator has open, and whether the browser sends the credential. It refreshes itself, so a "Então" reads it again as
 * the factory works until it shows what it expects.
 */
const opened = new WeakMap<FactoryWorld, { path: string; credential: boolean }>();
function onPage<T>(world: FactoryWorld, missing: string, find: (page: string) => T | undefined) {
  const { path, credential } = opened.get(world)!;
  let shownPage = '';
  return world.until(
    () => `${missing}: ${shownPage}`,
    async () => {
      const response = await world.dashboard(path, credential);
      if (response.status !== 200) throw new Error(`o Painel respondeu ${response.status} em ${path}`);
      return find((shownPage = await response.text()));
    },
  );
}
/** The section of the page under the heading `name`: on the home page, the Works of a group. */
const group = (page: string, name: string) => new RegExp(`<h2>${name}</h2>([\\s\\S]*?)(?:<h2>|$)`).exec(page)?.[1] ?? '';
/** The row of the Work of Ticket #3 in a list of the home page. */
const row = (list: string) => /<li>(?:(?!<\/li>)[\s\S])*acme\/project#3(?:(?!<\/li>)[\s\S])*<\/li>/.exec(list)?.[0];
/** The freshness line above the content: when the page was observed, or why the controller did not answer. */
const freshness = (page: string) => /<div class="fresh[^"]*">([\s\S]*?)<\/div>/.exec(page)?.[1] ?? '';
/** The value of a dimension on the page of a Work. */
const dimension = (page: string, name: string) => new RegExp(`<dt>${name}</dt>\\s*<dd><b>([^<]*)</b>`).exec(page)?.[1];

Given('um Painel que exige credencial', function (this: FactoryWorld) {
  this.requireDashboardCredential();
});
When('o operador abre o Painel', function (this: FactoryWorld) {
  opened.set(this, { path: '/', credential: true });
});
When('o operador abre o Painel sem a credencial', function (this: FactoryWorld) {
  opened.set(this, { path: '/', credential: false });
});
When('o operador abre o Painel com a credencial', function (this: FactoryWorld) {
  opened.set(this, { path: '/', credential: true });
});
When('o operador abre o Uso do Trabalho no Painel', async function (this: FactoryWorld) {
  const link = await onPage(this, 'o Painel não liga o Uso do Trabalho', page => /href="(\/works\/[^"]+\/usage)"/.exec(page)?.[1]);
  opened.set(this, { ...opened.get(this)!, path: link });
});
When('o operador abre o Trabalho no Painel', async function (this: FactoryWorld) {
  const link = await onPage(this, 'o Painel não liga o Trabalho do Ticket', page => /href="(\/works\/[^"]+)"/.exec(row(page) ?? '')?.[1]);
  opened.set(this, { ...opened.get(this)!, path: link });
});
/** The row of the Retro `retro_id` on the Painel's Retros list. */
const retroRow = (page: string, retro_id: string) =>
  new RegExp(`<tr>(?:(?!</tr>)[\\s\\S])*href="/retros/${retro_id}"(?:(?!</tr>)[\\s\\S])*</tr>`).exec(page)?.[0];
When('o operador abre as Retros no Painel', async function (this: FactoryWorld) {
  if (!opened.has(this)) opened.set(this, { path: '/', credential: true });
  const link = await onPage(this, 'o Painel não liga as Retros', page => /href="(\/retros)"/.exec(page)?.[1]);
  opened.set(this, { ...opened.get(this)!, path: link });
});
When('o operador abre a Retro no Painel', async function (this: FactoryWorld) {
  const retro = (await this.retros()).at(-1);
  assert.ok(retro, 'a CLI não mostra a Retro');
  const link = await onPage(this, 'o Painel não liga a Retro', page => new RegExp(`href="(/retros/${retro.retro_id})"`).exec(page)?.[1]);
  opened.set(this, { ...opened.get(this)!, path: link });
});
Then(
  'o Painel lista a Retro concluída de {string}, com publicados {int} e não publicados {int}',
  async function (this: FactoryWorld, repository: string, published: number, unpublished: number) {
    const retro = (await this.retros()).at(-1);
    assert.ok(retro, 'a CLI não mostra a Retro');
    assert.deepEqual([retro.state, retro.code], ['completed', null], 'a Retro do cenário está concluída');
    return onPage(this, 'o Painel não lista a Retro com os seus dados', page => {
      const listed = retroRow(page, retro.retro_id);
      if (listed === undefined) return undefined;
      for (const part of [
        repository,
        retro.retro_id,
        retro.startedAt ?? retro.registeredAt,
        'completed',
        `publicados <b>${published}</b>`,
        `não publicados <b>${unpublished}</b>`,
      ])
        if (!listed.includes(part)) throw new Error(`a linha da Retro no Painel não mostra "${part}": ${listed}`);
      return true;
    });
  },
);
Then('o Painel mostra o Relatório da Retro como texto', async function (this: FactoryWorld) {
  const retro = (await this.retros()).at(-1);
  const report = (await this.retroShown(retro?.retro_id))?.report;
  assert.ok(report, 'a CLI não mostra o Relatório da Retro');
  return onPage(this, 'o Painel não mostra o Relatório da Retro como texto', page => (page.includes(`<pre>${escaped(report)}</pre>`) ? true : undefined));
});
When('o operador para a fábrica', function (this: FactoryWorld) {
  return this.operatorStops();
});
Then('o Painel lista o Trabalho em {string}, com o seu Ticket', function (this: FactoryWorld, name: string) {
  return onPage(this, `o Painel não lista o Trabalho do Ticket em "${name}"`, page => row(group(page, name)));
});
Then('o Painel mostra {string} na Revisão humana do Trabalho', function (this: FactoryWorld, value: string) {
  return onPage(this, `o Painel não mostra "${value}" na Revisão humana do Trabalho`, page =>
    row(page)?.includes(`Revisão humana <b>${value}</b>`) ? true : undefined,
  );
});
Then('o Painel mostra o PR do Trabalho', async function (this: FactoryWorld) {
  const number = (await this.pullRequest()).number;
  await onPage(this, `a página do Trabalho não mostra o PR #${number}`, page => (new RegExp(`PR #${number}\\b`).test(page) ? true : undefined));
});
Then('o Painel mostra uma Pergunta na Espera do Trabalho', function (this: FactoryWorld) {
  return onPage(this, 'o Painel não mostra uma Pergunta na Espera do Trabalho', page =>
    /· Espera <b>question:[^<]+<\/b>/.test(row(page) ?? '') ? true : undefined,
  );
});
Then('o Painel mostra que o Trabalho aguarda a quota do Harness', function (this: FactoryWorld) {
  if (!opened.has(this)) opened.set(this, { path: '/', credential: true });
  return onPage(this, 'o Painel não mostra a quota do Harness na Espera do Trabalho', page =>
    /· Espera <b>quota do Harness até [^<]+<\/b>/.test(row(page) ?? '') ? true : undefined,
  );
});
Then('o Painel mostra o achado {string} não adotado, com a justificativa {string}', function (this: FactoryWorld, finding: string, justification: string) {
  return onPage(this, `a página do Trabalho não mostra o achado "${finding}" não adotado, com a justificativa "${justification}"`, page =>
    terms['achado não adotado no Painel, com a justificativa'](page, finding, justification) ? true : undefined,
  );
});
Then('o Painel mostra a Pergunta {string}', function (this: FactoryWorld, question: string) {
  return onPage(this, `a página do Trabalho não mostra a Pergunta "${question}"`, page => (group(page, 'Perguntas').includes(question) ? true : undefined));
});
Then('o Painel mostra {string} no teto de custo do Trabalho', function (this: FactoryWorld, value: string) {
  return onPage(this, `o Painel não mostra "${value}" no teto de custo do Trabalho`, page => {
    const budget = /<dt>Teto de custo<\/dt>\s*<dd>([\s\S]*?)<\/dd>/.exec(page)?.[1];
    return budget?.includes(escaped(value)) ? true : undefined;
  });
});
Then('a CLI mostra o teto de custo do Trabalho sem medição', async function (this: FactoryWorld) {
  const cost = (await this.show()).work.limits.cost;
  assert.ok(cost?.ceilingWithoutMeasurement, `a CLI não mostra o teto sem medição: ${JSON.stringify(cost)}`);
});
Then(
  'a CLI mostra o teto de custo do Trabalho com limite {int}, concedido {int} e consumido {float}',
  async function (this: FactoryWorld, limitUsd: number, grantedUsd: number, spentUsd: number) {
    const cost = (await this.show()).work.limits.cost;
    assert.deepEqual(
      cost && [cost.limitUsd, cost.grantedUsd, cost.ceilingUsd, cost.spentUsd],
      [limitUsd, grantedUsd, limitUsd + grantedUsd, spentUsd],
      `a CLI não mostra o teto de custo esperado: ${JSON.stringify(cost)}`,
    );
  },
);
Then('o Painel mostra {string} no Bloqueio do Trabalho', function (this: FactoryWorld, value: string) {
  return onPage(this, `a página do Trabalho não mostra "${value}" no Bloqueio`, page => (dimension(page, 'Bloqueio') === value ? true : undefined));
});
Then('o Painel pede a credencial e não mostra nenhum Trabalho', async function (this: FactoryWorld) {
  const { path, credential } = opened.get(this)!;
  const response = await this.dashboard(path, credential);
  const body = await response.text();
  assert.equal(response.status, 401, `o Painel respondeu ${response.status} sem a credencial`);
  assert.match(response.headers.get('www-authenticate') ?? '', /^Basic /, 'o Painel não pede a credencial');
  assert.ok(!body.includes('acme/project#3'), `o Painel mostrou o Ticket do Trabalho sem a credencial: ${body}`);
});
Then('o Painel mostra a Reivindicação não publicada no Trabalho, com o código da recusa do GitHub e o operador como dono', function (this: FactoryWorld) {
  return onPage(this, 'o Painel não mostra a Reivindicação não publicada no Trabalho', page =>
    terms['Reivindicação não publicada no Painel'](page) ? true : undefined,
  );
});
Then('o Painel deixa de mostrar a Reivindicação não publicada', function (this: FactoryWorld) {
  return onPage(this, 'o Painel continua mostrando a Reivindicação não publicada', page => (page.includes('Reivindicação não publicada') ? undefined : true));
});
Then('o Painel mostra {string}', function (this: FactoryWorld, text: string) {
  return onPage(this, `o aviso do Painel não mostra "${text}"`, page => (freshness(page).includes(text) ? true : undefined));
});
Then('o Painel continua listando o Trabalho em {string}, como última observação', async function (this: FactoryWorld, name: string) {
  await this.fullCycle();
  await onPage(this, `o Painel não lista o Trabalho do Ticket em "${name}" como última observação`, page =>
    freshness(page).includes('mostrando a última observação') ? row(group(page, name)) : undefined,
  );
});

/** The Painel's value of a key of its "Instalação" block. */
const installationValue = (page: string, key: string) =>
  new RegExp(`<dt>${key.replaceAll('.', '\\.')}</dt>\\s*<dd>([^<]*)</dd>`).exec(page.split('<summary>Instalação</summary>')[1] ?? '')?.[1];
/** The commit of the developer's latest merge on the branch of the Factory definition. */
const lastMerge = (world: FactoryWorld) => world.definitionCommits.at(-1)!;
/** The CLI's `status` once `holds` on it; the factory works until then. */
async function statusShown(world: FactoryWorld, term: string, holds: (status: Awaited<ReturnType<FactoryWorld['status']>>) => boolean) {
  let last: unknown;
  return world.until(
    () => `a CLI não mostra ${term}: ${JSON.stringify(last)}`,
    async () => {
      const status = await world.status();
      last = { paused: status.paused, definition: status.definition, definitionTransitions: status.definitionTransitions, slots: status.slots };
      return holds(status) ? status : undefined;
    },
  );
}
/** The Painel's home page once `holds` on it; the factory works until then. */
async function homeShown(world: FactoryWorld, missing: string, holds: (page: string) => boolean) {
  let shownPage = '';
  return world.until(
    () => `${missing}: ${shownPage}`,
    async () => {
      const response = await world.dashboard('/', true);
      if (response.status !== 200) throw new Error(`o Painel respondeu ${response.status} em /`);
      return holds((shownPage = await response.text())) ? true : undefined;
    },
  );
}
const appliedShown = (world: FactoryWorld, commit = lastMerge(world)) =>
  statusShown(world, `a Definição da fábrica ${commit} como aplicada`, status => status.definition?.commit === commit);
/** An Execution of the Work's chain, as `factory show` lists it. */
type ShownExecution = Extract<ShowView, { kind: 'work' }>['chain']['executions'][number];
/** The `factory show` of the Work of the Ticket `name`, once its chain shows `holds`. */
async function showShown(world: FactoryWorld, name: string, term: string, holds: (chain: ShownExecution[]) => boolean) {
  let last: unknown;
  return world.until(
    () => `a CLI não mostra ${term}: ${JSON.stringify(last)}`,
    async () => {
      const [work] = await worksOf(world, name);
      if (!work) return undefined;
      const { cli } = await world.factory();
      const result = await cli('show', work.work_id);
      if (result.code !== 0) throw new Error(`factory show saiu com ${result.code}: ${result.stderr}`);
      const chain = (result.json as Extract<ShowView, { kind: 'work' }>).chain.executions;
      last = chain.map(execution => ({ state: execution.state, definitionCommit: execution.definitionCommit }));
      return holds(chain) ? chain : undefined;
    },
  );
}

Given('uma instalação com a Definição da fábrica num repositório', function (this: FactoryWorld) {
  this.definitionInRepository();
});
When('o desenvolvedor faz o merge de uma Definição da fábrica válida', function (this: FactoryWorld) {
  return this.mergesDefinition('valid');
});
When('o desenvolvedor faz o merge de outra Definição da fábrica válida', function (this: FactoryWorld) {
  return this.mergesDefinition('valid');
});
When('o desenvolvedor faz o merge de uma Definição da fábrica inválida', function (this: FactoryWorld) {
  return this.mergesDefinition('invalid');
});
When('o desenvolvedor faz o merge de uma Definição da fábrica que a composição recusa', function (this: FactoryWorld) {
  return this.mergesDefinition('uncomposable');
});
When('o operador pausa a fábrica pela CLI', async function (this: FactoryWorld) {
  const result = await (await this.factory()).cli('pause');
  assert.equal(result.code, 0, `factory pause saiu com ${result.code}: ${result.stderr}`);
});
When('o operador retoma a fábrica pela CLI', async function (this: FactoryWorld) {
  const result = await (await this.factory()).cli('unpause');
  assert.equal(result.code, 0, `factory unpause saiu com ${result.code}: ${result.stderr}`);
});
Then(/^a CLI mostra a Definição da fábrica do (?:último )?merge como aplicada$/, function (this: FactoryWorld) {
  return appliedShown(this);
});
Then('o Painel mostra a Definição da fábrica do merge como aplicada', function (this: FactoryWorld) {
  return homeShown(
    this,
    `o Painel não mostra a Definição da fábrica ${lastMerge(this)} como aplicada`,
    page => installationValue(page, 'status.definition.commit')?.includes(lastMerge(this)) === true && !page.includes('Aplicando a Definição da fábrica'),
  );
});
Then('o Painel mostra a Definição da fábrica do merge como inválida, com o commit e os erros', function (this: FactoryWorld) {
  return homeShown(
    this,
    `o Painel não mostra a Definição da fábrica ${lastMerge(this)} como inválida`,
    page =>
      installationValue(page, 'status.definition.tip.commit')?.includes(lastMerge(this)) === true &&
      installationValue(page, 'status.definition.tip.errors.0.code') !== undefined,
  );
});
Then('a CLI mostra a Definição da fábrica do merge como recusada pela composição, com o commit e o motivo', function (this: FactoryWorld) {
  return statusShown(this, `a Definição da fábrica ${lastMerge(this)} recusada pela composição, com o commit e o motivo`, status => {
    const tip = status.definition?.tip;
    return (
      tip !== undefined &&
      'commit' in tip &&
      tip.commit === lastMerge(this) &&
      tip.errors.some(error => error.code === 'WORKER_PROFILE_UNSUPPORTED') &&
      status.definition?.commit === this.definitionCommits.at(-2)
    );
  });
});
Then('o Painel mostra a Definição da fábrica do merge como recusada pela composição, com o commit e os erros', function (this: FactoryWorld) {
  return homeShown(
    this,
    `o Painel não mostra a Definição da fábrica ${lastMerge(this)} recusada pela composição`,
    page =>
      installationValue(page, 'status.definition.tip.commit')?.includes(lastMerge(this)) === true &&
      installationValue(page, 'status.definition.tip.errors.0.code')?.includes('WORKER_PROFILE_UNSUPPORTED') === true,
  );
});
Then(
  /^a CLI continua mostrando a Definição da fábrica (?:anterior|do merge válido anterior) como aplicada, sem pausa e sem reinício$/,
  async function (this: FactoryWorld) {
    await this.fullCycle();
    const status = await this.status();
    const previous = this.definitionCommits.at(-2);
    assert.equal(status.definition?.commit, previous, 'a CLI não mostra a Definição da fábrica anterior como aplicada');
    assert.equal(status.paused, false, 'a CLI mostra a fábrica pausada');
    assert.equal(this.runIds.size, 1, `a fábrica reiniciou: ${[...this.runIds].join(', ')}`);
  },
);
Then('a CLI mostra a Definição da fábrica do merge anterior na Execução em andamento do Ticket {string}', function (this: FactoryWorld, name: string) {
  const previous = this.definitionCommits.at(-2);
  return showShown(
    this,
    name,
    `a Definição da fábrica ${previous} na Execução em andamento do Ticket "${name}"`,
    chain =>
      chain.filter(execution => execution.state === 'started').every(execution => execution.definitionCommit === previous) &&
      chain.some(execution => execution.state === 'started'),
  );
});
Then('a CLI mostra a Definição da fábrica do merge na Execução do Ticket {string}', function (this: FactoryWorld, name: string) {
  return showShown(this, name, `a Definição da fábrica ${lastMerge(this)} na Execução do Ticket "${name}"`, chain =>
    chain.some(execution => execution.definitionCommit === lastMerge(this)),
  );
});
/** The transition `status` lists, by the Work and the commit each Execution still runs: the same in the text and in `--json`. */
const transitionItems = (view: ControlStatus) =>
  (view.definitionTransitions ?? []).map(({ work_id, executionId, commit }) => ({ work_id, executionId, commit }));

/**
 * `status` in the text and in `--json`, once `holds` on the transition each one prints; the factory works until then. The text and `--json`
 * print the same view, so a step fails when either of them leaves a transition out.
 */
async function transitionShown(
  world: FactoryWorld,
  missing: string,
  holds: (transition: { items: ReturnType<typeof transitionItems>; text: string; previous: string }) => boolean,
) {
  const previous = world.definitionCommits.at(-2)!;
  let last: unknown;
  return world.until(
    () => `${missing}: ${JSON.stringify(last)}`,
    async () => {
      const status = await world.status();
      const printed = await world.statusText();
      const items = transitionItems(status);
      last = { json: items, text: transitionItems(printed.view), oldCommitInText: printed.text.includes(previous) };
      const same = JSON.stringify(transitionItems(printed.view)) === JSON.stringify(items);
      return same && holds({ items, text: printed.text, previous }) ? true : undefined;
    },
  );
}

Then('a CLI mostra a transição só na Execução do Ticket {string}, em texto e em --json', async function (this: FactoryWorld, name: string) {
  const previous = this.definitionCommits.at(-2)!;
  const [work] = await worksOf(this, name);
  if (!work?.execution) throw new Error(`a CLI não mostra a Execução do Ticket "${name}"`);
  const expected = [{ work_id: work.work_id, executionId: work.execution.executionId, commit: previous }];
  return transitionShown(
    this,
    `a CLI não mostra a transição só na Execução do Ticket "${name}"`,
    ({ items, text }) => JSON.stringify(items) === JSON.stringify(expected) && text.includes(previous),
  );
});
Then('o Painel mostra a transição só na Execução do Ticket {string}', async function (this: FactoryWorld, name: string) {
  const previous = this.definitionCommits.at(-2)!;
  const [work] = await worksOf(this, name);
  if (!work) throw new Error(`a CLI não mostra Trabalho do Ticket "${name}"`);
  return homeShown(this, `o Painel não mostra a transição da Execução do Ticket "${name}"`, page => {
    const shown = previousDefinitionLine(page);
    const works = [...(shown ?? '').matchAll(/\/works\/([^"/]+)/g)].map(match => decodeURIComponent(match[1]!));
    return shown !== undefined && works.length > 0 && works.every(item => item === work.work_id) && shown.includes(previous);
  });
});
Then('a CLI deixa de mostrar a transição da Execução do Ticket {string}', function (this: FactoryWorld, name: string) {
  return transitionShown(
    this,
    `a CLI continua mostrando a transição da Execução do Ticket "${name}"`,
    ({ items, text, previous }) => items.length === 0 && !text.includes(previous),
  );
});
Then('o Painel deixa de mostrar a transição', function (this: FactoryWorld) {
  return homeShown(this, 'o Painel continua mostrando a transição', page => previousDefinitionLine(page) === undefined);
});
Then('a fábrica não reiniciou', async function (this: FactoryWorld) {
  await this.status();
  assert.equal(this.runIds.size, 1, `a fábrica reiniciou: ${[...this.runIds].join(', ')}`);
});
Then('a CLI mostra a fábrica pausada pelo operador', function (this: FactoryWorld) {
  return statusShown(this, 'a fábrica pausada pelo operador', status => status.paused);
});
Then('a CLI continua sem mostrar Trabalho para o Ticket {string}', async function (this: FactoryWorld, name: string) {
  await this.fullCycle();
  assert.deepEqual(await worksOf(this, name), [], `a CLI mostra Trabalho para o Ticket "${name}"`);
});
Then('a CLI continua mostrando um Trabalho em execução para o Ticket {string}', async function (this: FactoryWorld, name: string) {
  await this.fullCycle();
  const works = await worksOf(this, name);
  assert.ok(works.length === 1 && terms['em execução'](works[0]!), `a CLI não mostra um Trabalho em execução para o Ticket "${name}"`);
});

// A scenario ends with no call to an agent left unanswered, then everything it started is stopped and removed. A factory the operator
// stopped already slept before the stop. A scenario whose last step sees a Work in execution ends with its Builder at work: that one call
// stays open.
After(async function (this: FactoryWorld, { pickle }) {
  try {
    if (!this.running) return;
    if (!this.stopped) await this.settle();
    const waiting = (await this.factory()).agents.waiting();
    // A scenario that ends showing Works in execution leaves the Builder of each one at work.
    const working = /^a CLI mostra (um Trabalho|o Trabalho do Ticket "[^"]+"|a Recuperação do Trabalho do Ticket "[^"]+") em execução/.test(
      pickle.steps.at(-1)?.text ?? '',
    );
    const executing = working ? (await this.works()).filter(terms['em execução']).length : 0;
    for (let builder = 0; builder < executing && waiting.includes('o Builder'); builder += 1) waiting.splice(waiting.indexOf('o Builder'), 1);
    assert.deepEqual(waiting, [], `o cenário terminou com chamadas sem resposta: ${waiting.join(', ')}`);
    assert.deepEqual((await this.factory()).agents.failures(), [], 'um ato de agente falhou depois do seu passo');
  } finally {
    await this.end();
  }
});
