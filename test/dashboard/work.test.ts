import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ControlStatus, LogsView, ShowView, UsageView } from '../../src/control/index.js';
import { routes } from '../../src/dashboard/routes.js';
import type { Envelope } from '../../src/protocol/index.js';
import { hostile, hostileView, markedView } from './leaf-walk.js';

const execution = (executionId: string, extra: object) => ({
  executionId,
  adapter: 'lambda',
  mode: 'initial',
  state: 'ended',
  phase: 'completed',
  purpose: 'implementation',
  outcome: 'COMPLETED',
  code: null,
  environment: `env-${executionId}`,
  boot: `boot-${executionId}`,
  startedAt: '2026-11-29T10:00:00.000Z',
  endedAt: '2026-11-29T11:06:00.000Z',
  charge: null,
  duration: 'measured',
  verification: null,
  gates: null,
  treatments: [],
  recoveries: 0,
  reviews: [],
  ...extra,
});

const show = {
  kind: 'work',
  work: {
    work_id: 'w-1',
    cycle: 1,
    predecessor: null,
    ticket: { repository: 'acme/app', number: 7 },
    repository: { repository: 'acme/app', repositoryId: 11, base: 'main' },
    result: 'open',
    queue: { category: 'normal', sequence: 3, pending: false },
    impediments: [{ code: 'RECOVERY_BLOCKED', scope: 'work', nextStep: 'Run factory resume w-1.' }],
    dependencies: { latest: { conclusion: 'satisfied' }, lastComplete: null },
    dispatch: { state: 'held', reasons: ['IMPEDIMENT'] },
    execution: { executionId: 'e-2', state: 'ended', dispatch: { phase: 'completed' } },
    readiness: null,
    pullRequest: { number: 12, url: 'https://github.com/acme/app/pull/12' },
    admittedAt: '2026-11-29T09:00:00.000Z',
    pendingRecovery: null,
    history: [{ at: '2026-11-29T09:00:00.000Z', event: 'admitted', origin: 'github-polling', sequence: 1 }],
  },
  lastPolled: { ticket: { repository: 'acme/app', number: 7 }, observedAt: '2026-11-29T12:00:00.000Z' },
  questions: [
    {
      questionId: 'q-1',
      executionId: 'e-1',
      state: 'open',
      content: { question: 'Which base?', context: 'ctx' },
      publication: { state: 'published', comment: { commentId: 5, url: 'https://github.com/acme/app/issues/7#c5' } },
    },
  ],
  chain: {
    ticket: { repository: 'acme/app', number: 7, url: 'https://github.com/acme/app/issues/7' },
    work: { work_id: 'w-1', cycle: 1, predecessor: null, result: 'open', admittedAt: '2026-11-29T09:00:00.000Z', branch: 'factory/w-1' },
    phase: { code: 'blocked', waitingFor: 'impediment:RECOVERY_BLOCKED', nextStep: 'Run factory resume w-1.' },
    lastActivity: null,
    executions: [
      execution('e-1', {
        verification: 'verified',
        treatments: [
          {
            round: 1,
            role: 'standards',
            findingId: 'S1',
            outcome: 'not-adopted',
            basis: 'heuristic',
            summary: 'O título da página é longo',
            justification: 'O título repete o do Ticket',
            divergences: [],
            unknown: [],
          },
          {
            round: 1,
            role: 'spec',
            findingId: 'R1',
            outcome: 'fixed',
            basis: 'requirement',
            summary: 'A página não cita o Ticket',
            justification: 'Cita agora.',
            divergences: ['fix-not-reviewed', 'authorization-not-correlated'],
            unknown: [],
          },
          {
            round: 1,
            role: 'spec',
            findingId: 'R2',
            outcome: 'missing',
            basis: 'rule',
            summary: 'Falta um teste <b>',
            justification: null,
            divergences: [],
            unknown: [],
          },
        ],
        gates: [
          { id: 'test', outcome: 'passed', reason: null },
          { id: 'bench', outcome: 'failed', reason: 'no GPU in the guest' },
        ],
        reviews: [
          {
            round: 1,
            attempt: 1,
            kind: 'initial',
            branch: 'factory/3-abcdef12',
            conclusion: 'approved',
            reviewers: [{ role: 'standards', state: 'concluded', attempt: 1, conclusion: 'approved', source: null, opinion: null }],
          },
        ],
      }),
      execution('e-2', { mode: 'recovery', purpose: 'recovery', outcome: null, state: 'started', endedAt: null, duration: 'running' }),
    ],
    questions: [],
    references: [],
    models: [
      { role: 'builder', provider: 'openai', model: 'gpt-6-luna', modelProfile: 'gpt', source: 'builder-session' },
      { role: 'standards', provider: 'openai', model: 'gpt-6-luna', modelProfile: 'gpt', source: 'opinion' },
      { role: 'spec', provider: 'legacy-provider', model: 'legacy-model', source: 'opinion' },
    ],
    observations: [],
  },
  omitted: null,
} as unknown as ShowView;

const usage = {
  kind: 'usage',
  scope: 'work',
  works: [
    {
      work_id: 'w-1',
      activities: [
        { executionId: 'e-1', role: 'builder', measurement: 'complete', tokens: { total: 1200 } },
        { executionId: 'e-2', role: 'builder', measurement: 'partial', tokens: { total: 300 } },
      ],
      boots: [
        {
          adapter: 'lambda',
          items: [
            { boot: 'boot-e-1', state: 'measured', seconds: 3960 },
            { boot: 'boot-e-2', state: 'running', seconds: null },
          ],
        },
      ],
    },
  ],
} as unknown as UsageView;

const logs = {
  kind: 'logs',
  captures: [{ capture: 'c-1', executionId: 'e-1', role: 'builder', callId: 'call-9', state: 'truncated' }],
} as unknown as LogsView;

const status = { controller_run_id: 'run-1' } as ControlStatus;
const route = routes.find(candidate => candidate.pattern.test('/works/w-1'))!;

async function rendered(path: string, views: { show: unknown; usage?: unknown; logs?: unknown }) {
  const asked: Envelope['payload'][] = [];
  const answer = (payload: unknown) =>
    (payload ? { kind: 'view', payload } : { kind: 'error', payload: { code: 'DIAGNOSTIC_UNAVAILABLE', nextStep: 'Retry.' } }) as unknown as Envelope;
  const text = String(
    await route.screen.render({
      match: path.match(route.pattern)!,
      query: new URLSearchParams(),
      status,
      async inspect(query) {
        asked.push(query);
        return answer(views[query.kind as 'show' | 'usage' | 'logs']);
      },
    }),
  );
  return { text, asked };
}

test('the Work detail asks show, usage and logs of that Work', async () => {
  const { asked } = await rendered('/works/w-1', { show });
  assert.deepEqual(
    asked.map(query => [query.kind, query.work_id]),
    [
      ['show', 'w-1'],
      ['usage', 'w-1'],
      ['logs', 'w-1'],
    ],
  );
});

test('the Work detail always shows the six dimensions by name', async () => {
  const { text } = await rendered('/works/w-1', { show });
  for (const name of ['Dependência', 'Fila', 'Execução', 'Espera', 'Bloqueio', 'Revisão humana']) assert.ok(text.includes(`<dt>${name}</dt>`), name);
  for (const value of ['satisfied', 'fora da fila', 'RECOVERY_BLOCKED', 'impediment:RECOVERY_BLOCKED']) assert.ok(text.includes(value), value);
});

test("an open Question is the Work's wait, not an impediment", async () => {
  const work = show as Extract<ShowView, { kind: 'work' }>;
  const waiting = {
    ...work,
    work: { ...work.work, impediments: [{ code: 'QUESTION_PENDING', scope: 'work', questionId: 'q-1', nextStep: 'Answer q-1.' }] },
    chain: { ...work.chain, phase: { code: 'awaiting-answer', waitingFor: 'question:q-1', nextStep: 'Answer q-1.' } },
  };
  const { text } = await rendered('/works/w-1', { show: waiting });
  assert.match(text, /<dt>Espera<\/dt>\s*<dd><b>question:q-1<\/b>/);
  assert.match(text, /<dt>Bloqueio<\/dt>\s*<dd><b>nenhum<\/b>/);
});

test('a Stacked Work shows the Base it is stacked over in the Dependency dimension, not a pending Dependency', async () => {
  const work = show as Extract<ShowView, { kind: 'work' }>;
  const stacked = {
    ...work,
    work: {
      ...work.work,
      dependencies: {
        latest: { conclusion: 'pending', stackedOn: { work_id: 'w-0', label: '#6', url: 'u', pullRequest: 11, branch: 'factory/6' } },
        lastComplete: null,
      },
    },
  };
  const { text } = await rendered('/works/w-1', { show: stacked });
  assert.match(text, /<dt>Dependência<\/dt>\s*<dd><b>empilhado sobre #6<\/b>/);
  const above = { ...stacked, work: { ...stacked.work, stack: { base: 'w-sibling', ticket: '#5', basePullRequest: 12, stack: 1, at: 'now' } } };
  const linearized = await rendered('/works/w-1', { show: above });
  assert.match(linearized.text, /<dt>Dependência<\/dt>\s*<dd><b>empilhado sobre #5<\/b>/, 'the Work right below on the stack, not the Dependency');
  const trunkConflict = { code: 'STACK_TRUNK_CONFLICT' as const, baseHead: 'b', head: 'h', since: 'now', nextStep: 'Resolved after the Base is merged.' };
  const conflicting = await rendered('/works/w-1', { show: { ...above, work: { ...above.work, stack: { ...above.work.stack, trunkConflict } } } });
  assert.match(
    conflicting.text,
    /<dt>Dependência<\/dt>\s*<dd><b>empilhado sobre #5 · STACK_TRUNK_CONFLICT<\/b> <small>Resolved after the Base is merged\.<\/small>/,
  );
  const ownTrunkConflict = { ...trunkConflict, code: 'STACK_OWN_TRUNK_CONFLICT' as const, nextStep: 'The conflict is its own.' };
  const own = await rendered('/works/w-1', { show: { ...above, work: { ...above.work, stack: { ...above.work.stack, trunkConflict: ownTrunkConflict } } } });
  assert.match(own.text, /<dt>Dependência<\/dt>\s*<dd><b>empilhado sobre #5 · STACK_OWN_TRUNK_CONFLICT<\/b> <small>The conflict is its own\.<\/small>/);
  const card = structuredClone(stacked);
  Object.assign(card.work.dependencies.latest.stackedOn, { label: 'PAG-6' });
  const jira = await rendered('/works/w-1', { show: card });
  assert.match(jira.text, /<dt>Dependência<\/dt>\s*<dd><b>empilhado sobre PAG-6<\/b>/, 'a Card Base is named by its key');
});

test('a pending Work that did not stack says why in the Dependency dimension, beside its pending Dependency', async () => {
  const work = show as Extract<ShowView, { kind: 'work' }>;
  const waiting = (notStacked: object) => ({
    ...work,
    work: { ...work.work, dependencies: { latest: { conclusion: 'pending', notStacked }, lastComplete: null } },
  });
  const unobserved = await rendered('/works/w-1', { show: waiting({ code: 'STACKS_UNOBSERVED', readCode: 'GITHUB_RATE_LIMITED' }) });
  assert.match(unobserved.text, /<dt>Dependência<\/dt>\s*<dd><b>pending · não empilhou: STACKS_UNOBSERVED \(GITHUB_RATE_LIMITED\)<\/b>/);
  const notReady = await rendered('/works/w-1', { show: waiting({ code: 'BASE_NOT_READY' }) });
  assert.match(notReady.text, /<dt>Dependência<\/dt>\s*<dd><b>pending · não empilhou: BASE_NOT_READY<\/b>/);
});

test('a published Work moved onto its Dependency shows the Base it is stacked over; one waiting shows why, with the next step', async () => {
  const work = show as Extract<ShowView, { kind: 'work' }>;
  const moved = {
    ...work,
    work: {
      ...work.work,
      stack: { base: 'w-0', ticket: '#6', basePullRequest: 11, stack: null, at: 'now' },
      dependencies: {
        latest: { conclusion: 'pending', stackedOn: { work_id: 'w-0', label: '#6', url: 'u', pullRequest: 11, branch: 'factory/6' } },
        lastComplete: null,
      },
    },
  };
  assert.match((await rendered('/works/w-1', { show: moved })).text, /<dt>Dependência<\/dt>\s*<dd><b>empilhado sobre #6<\/b>/);
  const waiting = (notStacked: object, impediments: object[]) => ({
    ...work,
    work: { ...work.work, impediments, dependencies: { latest: { conclusion: 'pending', notStacked }, lastComplete: null } },
  });
  const pending = { code: 'DEPENDENCY_PENDING', scope: 'work', nextStep: 'Wait for #6 to be Done.' };
  const stopped = { code: 'STACK_STOPPED', scope: 'work', nextStep: 'The Work waits for the Done of its Dependencies.' };
  const unmoved = await rendered('/works/w-1', { show: waiting({ code: 'PILE_NOT_MOVED' }, [stopped, pending]) });
  assert.match(unmoved.text, /<dt>Dependência<\/dt>\s*<dd><b>pending · não empilhou: PILE_NOT_MOVED<\/b>/);
  assert.match(
    unmoved.text,
    /<dt>Bloqueio<\/dt>\s*<dd><b>STACK_STOPPED, DEPENDENCY_PENDING<\/b> <small>The Work waits for the Done of its Dependencies\.<\/small>/,
  );
  const unpublished = await rendered('/works/w-1', { show: waiting({ code: 'BASE_NOT_PUBLISHED' }, [pending]) });
  assert.match(unpublished.text, /<dt>Dependência<\/dt>\s*<dd><b>pending · não empilhou: BASE_NOT_PUBLISHED<\/b>/);
  assert.match(unpublished.text, /<dt>Bloqueio<\/dt>\s*<dd><b>DEPENDENCY_PENDING<\/b> <small>Wait for #6 to be Done\.<\/small>/);
});

test("a Work of a repository that does not require base protection says its base branch was not verified by the Operator's decision", async () => {
  const work = show as Extract<ShowView, { kind: 'work' }>;
  const unverifiedBaseBranch = { code: 'BASE_PROTECTION_NOT_REQUIRED' as const, branch: 'main', message: 'The base branch is not verified.' };
  const { text } = await rendered('/works/w-1', { show: { ...work, work: { ...work.work, unverifiedBaseBranch } } });
  assert.ok(text.includes('A branch base do repositório, <code>main</code>, não foi verificada por decisão do Operador'), text);
  assert.ok(text.includes('e os checks obrigatórios das regras dela não são lidos na prontidão'), text);
  assert.ok(text.includes('BASE_PROTECTION_NOT_REQUIRED') && text.includes('The base branch is not verified.'));
  assert.ok(!(await rendered('/works/w-1', { show })).text.includes('não foi verificada'));
});

test("a Work held by the Harness quota or the provider's rate limit waits for it until it ends, and names the credential", async () => {
  const work = show as Extract<ShowView, { kind: 'work' }>;
  const held = (reason: string, code: string) => ({
    ...work,
    work: {
      ...work.work,
      impediments: [],
      dispatch: {
        ...work.work.dispatch,
        reasons: [reason],
        quotaWait: { code, until: '2026-12-03T15:00:00.000Z', credential: 'credentials/claude-code.json' },
      },
    },
    chain: { ...work.chain, phase: { code: 'queued', waitingFor: 'slot-or-dependencies', nextStep: null } },
  });
  const { text: quota } = await rendered('/works/w-1', { show: held('HARNESS_QUOTA_WAIT', 'WORKER_HARNESS_QUOTA_LIMIT') });
  assert.match(quota, /<dt>Espera<\/dt>\s*<dd><b>quota do Harness até 2026-12-03 15:00:00 UTC · credentials\/claude-code.json<\/b>/);
  const { text: rate } = await rendered('/works/w-1', { show: held('HARNESS_RATE_WAIT', 'WORKER_HARNESS_RATE_LIMIT') });
  assert.match(rate, /<dt>Espera<\/dt>\s*<dd><b>limite de ritmo do Harness até 2026-12-03 15:00:00 UTC · credentials\/claude-code.json<\/b>/);
});

test('each Execution has its adapter, state, result, duration, reviews, tokens, boot time and links to its captures and history', async () => {
  const { text } = await rendered('/works/w-1', { show, usage, logs });
  const [first, second] = text.split('Execução <b>').slice(1) as [string, string];
  for (const shown of [
    'ended',
    'COMPLETED',
    '1h 6min',
    'rodada 1',
    'branch factory/3-abcdef12',
    'approved',
    'tokens 1200',
    'boot 1h 6min',
    'adapter <b>lambda</b>',
    'href="/works/w-1/logs/c-1"',
    'call-9',
    'href="/works/w-1/history?execution=e-1"',
  ])
    assert.ok(first.includes(shown), shown);
  for (const shown of ['started', 'em curso', 'tokens ≥ 300', 'boot ≥ 0s', 'adapter <b>lambda</b>', 'href="/works/w-1/history?execution=e-2"'])
    assert.ok(second.includes(shown), shown);
  for (const link of ['href="/works/w-1/history"', 'href="/works/w-1/logs"', 'href="/works/w-1/usage"']) assert.ok(text.includes(link), link);
  assert.ok(text.includes('Which base?') && text.includes('q-1'), 'the Questions of the Work');
});

test('the Work shows the Model profile each role ran under, and a record without a name still shows its model', async () => {
  const { text } = await rendered('/works/w-1', { show });
  assert.match(text, /builder[^<]*<b>gpt<\/b>[^<]*openai\/gpt-6-luna/);
  assert.match(text, /standards[^<]*<b>gpt<\/b>[^<]*openai\/gpt-6-luna/);
  assert.match(text, /spec[^<]*<b>sem nome registrado<\/b>[^<]*legacy-provider\/legacy-model/);
  const work = show as Extract<ShowView, { kind: 'work' }>;
  const none = { ...work, chain: { ...work.chain, models: [] } };
  assert.ok(!(await rendered('/works/w-1', { show: none })).text.includes('Modelos por papel'), 'nothing recorded, nothing shown');
});

test('each verified Execution shows its declared gates with result and reason, or that no gate was declared', async () => {
  const { text } = await rendered('/works/w-1', { show });
  const [first, second] = text.split('Execução <b>').slice(1) as [string, string];
  assert.match(first, /Gates declarados:\s*<code>test<\/code> passed · <code>bench<\/code> failed \(no GPU in the guest\)/);
  assert.ok(!second.includes('Gates declarados'), 'an Execution not verified yet says nothing about gates');
  const work = show as Extract<ShowView, { kind: 'work' }>;
  const none = { ...work, chain: { ...work.chain, executions: [execution('e-1', { verification: 'verified', gates: [] })] } };
  const undeclared = (await rendered('/works/w-1', { show: none })).text;
  assert.ok(undeclared.includes('nenhum gate declarado'), 'the absence of declared gates is visible');
});

test('each Execution lists the findings of its verification with their treatment marks, justification and divergences', async () => {
  const { text } = await rendered('/works/w-1', { show });
  const [first, second] = text.split('Execução <b>').slice(1) as [string, string];
  const items = first
    .split('<li>')
    .slice(1)
    .map(item => item.replace(/\s+/g, ' '));
  assert.ok(first.includes('Achados dos Revisores'), first);
  assert.match(
    items[0]!,
    /rodada 1 · standards · <code>S1<\/code> · base heuristic · <b>não adotado<\/b> · O título da página é longo · justificativa: O título repete o do Ticket\s*<\/li>/,
  );
  assert.match(
    items[1]!,
    /rodada 1 · spec · <code>R1<\/code> · base requirement · <b>corrigido<\/b> · A página não cita o Ticket · justificativa: Cita agora\. · divergências: fix-not-reviewed, authorization-not-correlated\s*<\/li>/,
  );
  assert.match(items[2]!, /rodada 1 · spec · <code>R2<\/code> · base rule · <b>sem tratamento declarado<\/b> · Falta um teste &lt;b&gt;\s*<\/li>/);
  assert.ok(!second.includes('Achados dos Revisores'), 'an Execution without findings has no list');
  assert.doesNotMatch(text, /executions\.\d+\.treatments/, 'the findings are in their designed place, not in the full data');
});

test('a finding recorded before its details existed shows them as unknown', async () => {
  const work = show as Extract<ShowView, { kind: 'work' }>;
  const legacy = {
    round: 2,
    role: 'spec',
    findingId: 'R1',
    outcome: 'missing',
    basis: null,
    summary: null,
    justification: null,
    divergences: null,
    unknown: ['basis', 'summary', 'justification', 'divergences'],
  };
  const old = { ...work, chain: { ...work.chain, executions: [execution('e-1', { verification: 'verified', gates: [], treatments: [legacy] })] } };
  const { text } = await rendered('/works/w-1', { show: old });
  assert.match(
    text.replace(/\s+/g, ' '),
    /rodada 2 · spec · <code>R1<\/code> · base desconhecido · <b>sem tratamento declarado<\/b> · resumo desconhecido · justificativa: desconhecido · divergências: desconhecido\s*<\/li>/,
  );
});

test('without usage the tokens and the boot time are unavailable, never zero', async () => {
  const { text } = await rendered('/works/w-1', { show });
  const first = text.split('Execução <b>')[1]!;
  assert.ok(first.includes('tokens indisponível') && first.includes('boot indisponível'), first);
});

test('what show left out is named, with the page that shows it', async () => {
  const omitted = { history: 40, previousExecutions: 3, questions: 2, executions: {}, nextSteps: ['Run factory history w-1.'] };
  const { text } = await rendered('/works/w-1', { show: { ...show, omitted } });
  for (const shown of ['40 entradas do histórico', '3 Execuções anteriores', '2 Perguntas', 'Run factory history w-1.']) assert.ok(text.includes(shown), shown);
});

test('a Work not found and a forgotten Work have their own screens with the next step', async () => {
  const missing = await rendered('/works/w-9', { show: { kind: 'work-not-found', work_id: 'w-9', nextStep: 'Run factory list.' } });
  assert.ok(missing.text.includes('não encontrado') && missing.text.includes('Run factory list.'));
  assert.deepEqual(
    missing.asked.map(query => query.kind),
    ['show'],
  );
  const forgotten = await rendered('/works/w-8', {
    show: {
      kind: 'work-forgotten',
      work_id: 'w-8',
      memory: { work_id: 'w-8', result: 'delivered', cycle: 2 },
      notRecoverable: ['logs'],
      nextStep: 'Run factory new.',
    },
  });
  for (const shown of ['esquecido', 'Run factory new.', 'delivered', 'logs']) assert.ok(forgotten.text.includes(shown), shown);
  assert.ok(!forgotten.text.includes('não encontrado'));
});

test('no text of the show view reaches the page unescaped', async () => {
  for (const view of [
    show,
    { kind: 'work-not-found', work_id: 'x', nextStep: 'y' },
    { kind: 'work-forgotten', work_id: 'x', memory: { a: 'b' }, notRecoverable: ['c'], nextStep: 'd' },
  ]) {
    const { text } = await rendered('/works/w-1', { show: { ...hostileView(view), kind: view.kind }, usage: hostileView(usage), logs: hostileView(logs) });
    assert.ok(!text.includes(hostile) && !/<script/i.test(text));
  }
});

test('every field of the show view appears on the page, except the Work history that is its own screen', async () => {
  const { view, markers } = markedView(show);
  const { text } = await rendered('/works/w-1', { show: { ...view, kind: 'work' } });
  // A treatment's outcome is a closed vocabulary the page shows as its mark ("corrigido", "não adotado", "sem tratamento declarado").
  const translated = /^chain\.executions\.\d+\.treatments\.\d+\.outcome$/;
  const missing = [...markers].filter(
    ([marker, path]) => path !== 'kind' && !path.startsWith('work.history.') && !translated.test(path) && !text.includes(marker),
  );
  assert.deepEqual(missing, []);
});
