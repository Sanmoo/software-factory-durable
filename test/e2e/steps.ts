import assert from 'node:assert/strict';
import { After, Given, Then, When, setDefaultTimeout, setWorldConstructor } from '@cucumber/cucumber';
import type { QuestionView } from '../../src/control/index.js';
import { remainingMs } from '../runner/budget.js';
import { FactoryWorld, type ListedWork } from './world.js';

// The steps of the features in features/. A "Quando" acts as the developer, the operator, another person, an agent or the repository's
// CI; a "Então" observes only the CLI's output, the Painel and the Ticket's tracker (GitHub or Jira). The factory works, a polling cycle at a time, until a step finds what
// it expects (world.until); a "continua" observes after one full cycle past the last event (world.fullCycle).

setWorldConstructor(FactoryWorld);
// A step fails by time only when it hangs: the bound is what remains of the runner's budget.
setDefaultTimeout(remainingMs());

/** How each term reads on the CLI's output: one condition per term, over a Work of `factory list`. */
export const terms = {
  'em execução': (work: ListedWork) => work.result === 'open' && work.phase.code === 'executing',
  'Pronto para revisão humana': (work: ListedWork) => work.result === 'open' && work.phase.code === 'awaiting-human',
  Entregue: (work: ListedWork) => work.result === 'delivered',
  'limpeza concluída': (work: ListedWork) => work.cleanup?.state === 'complete',
  'espera o check': (work: ListedWork, check: string) =>
    work.checks?.latest.reasons.some(reason => reason.code === 'REQUIRED_CHECK_PENDING' && reason.subject === check) === true,
  // The same phase the Painel reads.
  'aguardando resposta': (work: ListedWork) => work.result === 'open' && work.phase.code === 'awaiting-answer',
  // The Execution that asked has ended with its Question, and no Slot is held for it.
  'sem ocupar Slot': (work: ListedWork) => work.execution?.end?.outcome === 'question' && !work.execution.slot.held,
  // `factory show` lists, on the Work's Question, the comments that did not apply as answers.
  ignorada: (question: QuestionView) => question.ignored.length > 0,
} as const;

/** The Work of the scenario's Ticket as the CLI shows it, once the term's condition `holds` on it; the factory works until then. */
async function shown(world: FactoryWorld, term: string, holds: (work: ListedWork) => boolean) {
  let last: unknown;
  return world.until(
    () => `a CLI não mostra o Trabalho ${term}: ${JSON.stringify(last)}`,
    async () => {
      // The world holds one Ticket: the Work the CLI lists is its Work.
      const works = await world.works();
      const work = works.length === 1 ? works[0] : undefined;
      last = work
        ? { result: work.result, phase: work.phase, readiness: work.readiness, cleanup: work.cleanup, checks: work.checks?.latest.reasons }
        : works.length;
      return work && holds(work) ? work : undefined;
    },
  );
}

type Step = (world: FactoryWorld) => Promise<unknown>;
const ticket: Step = world => world.factory();
const developerMarksReady: Step = world => world.developerMarksReady();
const showsExecuting: Step = world => shown(world, 'em execução', terms['em execução']);
const builderProposes: Step = async world => (await world.factory()).agents.builderProposes(world.until.bind(world));
const reviewersFindNothing: Step = async world => (await world.factory()).agents.reviewersFindNothing(world.until.bind(world));
const builderPublishes: Step = async world => (await world.factory()).agents.builderPublishesDraft(world.until.bind(world));
const factoryUndrafts: Step = world =>
  world.until(
    () => 'o PR continua rascunho',
    async () => ((await world.pullRequest()).draft === false ? true : undefined),
  );
const showsReady: Step = world => shown(world, 'Pronto para revisão humana', terms['Pronto para revisão humana']);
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

// The scenario that narrates the way from a Ticket to a Work Pronto para revisão humana, step by step: a "Dado" that summarizes a state
// on that way replays exactly its steps up to that state.
const toReady = [ticket, developerMarksReady, showsExecuting, builderProposes, reviewersFindNothing, builderPublishes, factoryUndrafts, showsReady];
const toDraftPullRequest = toReady.slice(0, toReady.indexOf(builderPublishes) + 1);
async function replay(world: FactoryWorld, steps: readonly Step[]) {
  for (const step of steps) await step(world);
}
// The scenario where the Builder asks and the developer answers, up to the Work awaiting the answer.
const toAwaitingAnswer = (question: string) => [ticket, developerMarksReady, builderAsks(question), ticketGetsQuestion(question), showsAwaitingAnswer];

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
Given('um repositório que exige o check {string} para o merge', function (this: FactoryWorld, check: string) {
  this.requireCheck(check);
});
Given('um Trabalho com PR rascunho publicado', function (this: FactoryWorld) {
  return replay(this, toDraftPullRequest);
});
Given('um Trabalho Pronto para revisão humana', function (this: FactoryWorld) {
  return replay(this, toReady);
});

When('o desenvolvedor marca o Ticket como pronto para agente', function (this: FactoryWorld) {
  return developerMarksReady(this);
});
When('o desenvolvedor faz o merge do PR', function (this: FactoryWorld) {
  return this.developerMerges();
});
When('o Builder entrega uma proposta', function (this: FactoryWorld) {
  return builderProposes(this);
});
When('os Revisores não apontam achados', function (this: FactoryWorld) {
  return reviewersFindNothing(this);
});
When('o Builder publica a proposta num PR rascunho', function (this: FactoryWorld) {
  return builderPublishes(this);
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
When('o Builder recebe a resposta {string} e entrega uma proposta', async function (this: FactoryWorld, answer: string) {
  await (await this.factory()).agents.builderReceives(this.until.bind(this), answer);
  return builderProposes(this);
});
When('o check {string} começa a rodar', function (this: FactoryWorld, check: string) {
  return this.checkReports(check, { status: 'in_progress', conclusion: null });
});
When('o check {string} passa', function (this: FactoryWorld, check: string) {
  return this.checkReports(check, { status: 'completed', conclusion: 'success' });
});

Then('a CLI mostra um Trabalho em execução para o Ticket', function (this: FactoryWorld) {
  return showsExecuting(this);
});
Then('a CLI mostra o Trabalho como Pronto para revisão humana', function (this: FactoryWorld) {
  return showsReady(this);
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
Then('o Ticket recebe um comentário com a Pergunta', function (this: FactoryWorld) {
  return ticketGetsQuestion(asked.get(this)!)(this);
});
Then('a CLI mostra o Trabalho aguardando resposta, sem ocupar Slot', function (this: FactoryWorld) {
  return showsAwaitingAnswer(this);
});
Then('a CLI continua mostrando o Trabalho aguardando resposta', async function (this: FactoryWorld) {
  await this.fullCycle();
  const [work] = await this.works();
  assert.ok(work && terms['aguardando resposta'](work), `a CLI não mostra o Trabalho aguardando resposta: ${JSON.stringify(work?.phase)}`);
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
Then('o PR continua rascunho', async function (this: FactoryWorld) {
  await this.fullCycle();
  assert.equal((await this.pullRequest()).draft, true, 'o PR saiu de rascunho');
});
Then('a branch do Trabalho some do GitHub', async function (this: FactoryWorld) {
  const branch = (await this.pullRequest()).head.ref;
  await this.until(
    () => `a branch ${branch} continua no GitHub`,
    async () => (branch in ((await this.github()).refs ?? {}) ? undefined : true),
  );
});

/** The Painel page the operator has open. It refreshes itself, so a "Então" reads it again as the factory works until it shows what it expects. */
const opened = new WeakMap<FactoryWorld, string>();
function onPage<T>(world: FactoryWorld, missing: string, find: (page: string) => T | undefined) {
  let shownPage = '';
  return world.until(
    () => `${missing}: ${shownPage}`,
    async () => find((shownPage = await world.dashboard(opened.get(world)!))),
  );
}
/** The Works the home page lists under the group `name`. */
const group = (page: string, name: string) => new RegExp(`<h2>${name}</h2>([\\s\\S]*?)(?:<h2>|$)`).exec(page)?.[1] ?? '';
/** The row of the Work of Ticket #3 in a list of the home page. */
const row = (list: string) => /<li>(?:(?!<\/li>)[\s\S])*acme\/project#3(?:(?!<\/li>)[\s\S])*<\/li>/.exec(list)?.[0];

When('o operador abre o Painel', function (this: FactoryWorld) {
  opened.set(this, '/');
});
When('o operador abre o Trabalho no Painel', async function (this: FactoryWorld) {
  const link = await onPage(this, 'o Painel não liga o Trabalho do Ticket', page => /href="(\/works\/[^"]+)"/.exec(row(page) ?? '')?.[1]);
  opened.set(this, link);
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

// A scenario ends with no call to an agent left unanswered, then everything it started is stopped and removed.
After(async function (this: FactoryWorld) {
  try {
    if (!this.running) return;
    await this.settle();
    const waiting = (await this.factory()).agents.waiting();
    assert.deepEqual(waiting, [], `o cenário terminou com chamadas sem resposta: ${waiting.join(', ')}`);
    assert.deepEqual((await this.factory()).agents.failures(), [], 'um ato de agente falhou depois do seu passo');
  } finally {
    await this.end();
  }
});
