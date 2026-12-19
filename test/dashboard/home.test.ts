import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ControlStatus, ListView } from '../../src/control/index.js';
import { turn } from '../../src/dashboard/home.js';
import { page } from '../../src/dashboard/page.js';
import { routes } from '../../src/dashboard/routes.js';
import type { Envelope } from '../../src/protocol/index.js';
import { hostile, hostileView, markedView } from './leaf-walk.js';
import { previousDefinitionLine } from './previous-definition.js';

type ListWork = ListView['works'][number];

test('each Work falls in the group the rule gives, evaluated in order', () => {
  const cases: [ListWork['result'], string, string | null, string][] = [
    ['delivered', 'delivered', null, 'Encerrados'],
    ['delivered', 'delivered-cleanup-pending', 'cleanup', 'Encerrados'],
    ['cancelled', 'blocked', 'impediment:X', 'Encerrados'],
    ['closed-unmerged', 'idle', null, 'Sua vez'],
    ['open', 'awaiting-answer', 'question:q-1', 'Sua vez'],
    ['open', 'blocked', 'impediment:RECOVERY_BLOCKED', 'Sua vez'],
    ['open', 'awaiting-human', 'human-review-and-merge', 'Sua vez'],
    ['open', 'awaiting-readiness', 'readiness', 'Vez da fábrica'],
    ['open', 'executing', null, 'Vez da fábrica'],
    ['open', 'reviewing', null, 'Vez da fábrica'],
    ['open', 'queued', 'slot-or-dependencies', 'Vez da fábrica'],
    ['open', 'queued-repair', 'slot-or-dependencies', 'Vez da fábrica'],
    ['open', 'publication-pending', null, 'Vez da fábrica'],
    ['open', 'idle', null, 'Vez da fábrica'],
  ];
  for (const [result, code, waitingFor, group] of cases)
    assert.equal(turn({ result, phase: { code, waitingFor, nextStep: null } } as ListWork), group, `${result} ${code} ${waitingFor}`);
});

const work = (work_id: string, extra: object) => ({
  work_id,
  cycle: 1,
  ticket: { repository: 'acme/app', number: Number(work_id.slice(2)) },
  result: 'open',
  queue: { category: 'normal', sequence: 3, pending: false },
  impediments: [],
  dependencies: { latest: { conclusion: 'satisfied' }, lastComplete: null },
  dispatch: { state: 'held', reasons: [] },
  execution: null,
  readiness: null,
  pullRequest: null,
  pendingRecovery: null,
  phase: { code: 'idle', waitingFor: null, nextStep: null },
  ...extra,
});

const blocked = work('w-1', {
  impediments: [{ code: 'RECOVERY_BLOCKED', scope: 'work', nextStep: 'Run factory resume w-1.' }],
  phase: { code: 'blocked', waitingFor: 'impediment:RECOVERY_BLOCKED', nextStep: 'Run factory resume w-1.' },
});
const queued = work('w-2', {
  queue: { category: 'repair', sequence: 4, pending: true },
  phase: { code: 'queued-repair', waitingFor: 'slot-or-dependencies', nextStep: null },
});
const delivered = work('w-3', { result: 'delivered', phase: { code: 'delivered', waitingFor: null, nextStep: null } });

const page0 = { cursor: 0, limit: 50, returned: 3, filtered: 3, total: 3, nextCursor: null, fitted: false };
const list = (works: object[], extra: object = {}) =>
  ({
    kind: 'list',
    paused: false,
    dispatch: 'open',
    dispatchReason: null,
    slots: { capacity: 2, held: 0, adapters: [{ adapter: 'lambda', capacity: 2, held: 0 }] },
    queues: { normal: [], repair: ['w-2'] },
    works,
    selection: { mode: 'fifo', candidates: 1 },
    polling: { repositories: [{ repository: 'acme/app', completeness: 'complete' }] },
    limitations: ['Only GitHub Works.'],
    forgotten: [{ work_id: 'w-0', result: 'cancelled' }],
    page: page0,
    ...extra,
  }) as unknown as ListView;

const status = {
  controller_run_id: 'run-1',
  paused: false,
  dispatch: 'open',
  dispatchReason: null,
  slots: { capacity: 2, held: 0, adapters: [{ adapter: 'lambda', capacity: 2, held: 0 }] },
  queues: { normal: 0, repair: 1 },
  impediments: { works: 1, codes: { RECOVERY_BLOCKED: 1 } },
  questions: { open: 0, answered: 0, unpublished: 0 },
  delivery: { cleanup: { waiting: 0, pending: 0, complete: 1 } },
  storage: { state: 'healthy', path: 'data/control.sqlite' },
  github: {
    since: '2026-12-06T21:00:00.000Z',
    byOrigin: { polling: { requests: 1200, notModified: 900 }, publication: { requests: 300, notModified: 0 }, reviewers: { requests: 4, notModified: 0 } },
    quotas: [
      {
        installationId: 2,
        resource: 'core',
        limit: 5000,
        remaining: 3999,
        used: 1001,
        resetAt: '2026-12-06T22:50:00.000Z',
        observedAt: '2026-12-06T22:05:00.000Z',
        byOrigin: { polling: { requests: 700, notModified: 600 }, publication: { requests: 1, notModified: 0 } },
        unattributed: 900,
      },
    ],
  },
} as unknown as ControlStatus;

const route = routes.find(candidate => candidate.pattern.test('/'))!;

async function rendered(pages: (cursor: number | null) => unknown, at: ControlStatus = status) {
  const asked: Envelope['payload'][] = [];
  const content = await route.screen.render({
    match: '/'.match(route.pattern)!,
    query: new URLSearchParams(),
    status: at,
    async inspect(query) {
      asked.push(query);
      return { kind: 'view', payload: pages((query.cursor as number | undefined) ?? null) } as unknown as Envelope;
    },
  });
  const text = String(page({ title: 't', path: '/', refresh: 'on', observation: { state: 'available', status: at, observedAt: new Date(0) }, content }));
  return { text, asked };
}

const section = (text: string, group: string) => text.split(`<h2>${group}`)[1]!.split('<h2>')[0]!;

const refusedTicket = {
  ticket: { number: 41, url: 'https://github.com/acme/app/issues/41' },
  code: 'FOREIGN_PULL_REQUEST',
  nextStep: 'Close or merge the pull requests that hold it, or remove the label.',
  pullRequests: [
    { number: 7, url: 'https://github.com/acme/app/pull/7', state: 'open', merged: false },
    { number: 8, url: 'https://github.com/acme/app/pull/8', state: 'closed', merged: true },
  ],
  morePullRequests: 2,
  since: '2026-12-06T20:00:00.000Z',
  observedAt: '2026-12-06T22:00:00.000Z',
  notice: { state: 'published', url: 'https://github.com/acme/app/issues/41#issuecomment-9' },
};
const refusing = (refusals: object) =>
  ({
    ...status,
    polling: { state: 'sleeping', repositories: [{ repository: 'acme/app', state: 'observed', refusals }] },
  }) as unknown as ControlStatus;

test('the main screen shows the Works by whose turn it is, titled by the next step or a label of the phase', async () => {
  const { text } = await rendered(() => list([blocked, queued, delivered]));
  const yours = section(text, 'Sua vez');
  assert.ok(yours.includes('Run factory resume w-1.') && yours.includes('w-1') && yours.includes('acme/app#1'), yours);
  const factory = section(text, 'Vez da fábrica');
  assert.ok(factory.includes('Na fila de reparo') && factory.includes('w-2'), factory);
  assert.ok(section(text, 'Encerrados').includes('w-3'));
});

test('beside each Work only the dimensions that stand out, by name', async () => {
  const { text } = await rendered(() => list([blocked, queued]));
  const yours = section(text, 'Sua vez');
  assert.ok(yours.includes('Bloqueio') && yours.includes('RECOVERY_BLOCKED') && yours.includes('Espera'), yours);
  for (const neutral of ['Dependência', 'Fila', 'Execução', 'Revisão humana']) assert.ok(!yours.includes(neutral), neutral);
  const factory = section(text, 'Vez da fábrica');
  assert.ok(factory.includes('Fila') && factory.includes('reparo #4'), factory);
});

test('the list follows the next cursor and warns when ten pages do not reach the end', async () => {
  const paged = (cursor: number | null) =>
    list([work(`w-${(cursor ?? 0) + 10}`, {})], { page: { ...page0, cursor: cursor ?? 0, total: 30, nextCursor: (cursor ?? 0) + 1 } });
  const { text, asked } = await rendered(paged);
  assert.deepEqual(
    asked.map(query => query.cursor),
    [undefined, 1, 2, 3, 4, 5, 6, 7, 8, 9],
  );
  assert.ok(text.includes('w-19') && text.includes('lista incompleta') && text.includes('10 de 30'), text);
  const ended = await rendered(cursor => (cursor ? list([delivered]) : list([blocked], { page: { ...page0, nextCursor: 1 } })));
  assert.equal(ended.asked.length, 2);
  assert.ok(ended.text.includes('w-3') && !ended.text.includes('lista incompleta'));
});

test('the Installation block carries the rest of status and of list', async () => {
  const { text } = await rendered(() => list([blocked]));
  const installation = text.split('<summary>Instalação</summary>')[1]!;
  for (const shown of ['status.storage.state', 'healthy', 'list.selection.mode', 'list.polling.repositories.0.completeness', 'Only GitHub Works.', 'w-0'])
    assert.ok(installation.includes(shown), shown);
  assert.ok(!installation.includes('status.slots') && !installation.includes('status.dispatch') && !installation.includes('list.works'));
});

test('no text of status or list reaches the page unescaped', async () => {
  const hostileStatus = hostileView(refusing({ total: 3, tickets: [refusedTicket] }));
  const { text } = await rendered(() => ({ ...hostileView(list([blocked, queued, delivered])), kind: 'list' }), hostileStatus);
  assert.ok(!text.includes(hostile) && !/<script/i.test(text));
});

test('every field of status and list appears on the main screen, except the other fields of a Work and the list header', async () => {
  const marked = markedView({ status: refusing({ total: 3, tickets: [refusedTicket] }), list: list([blocked, queued, delivered]) });
  const { text } = await rendered(() => ({ ...marked.view.list, kind: 'list' }), marked.view.status);
  // A Work's other fields belong to its detail; the list header repeats status; the page shows only as the incomplete-list warning;
  // the strip translates `status.dispatch` into words; a marker is no https address, so a refusal's links show only their text.
  const left =
    /^status\.dispatch$|^status\.polling\.repositories\.\d+\.refusals\..*\.url$|^list\.(kind|paused|dispatch|dispatchReason|slots|queues|page)(\.|$)|^list\.works\.\d+\.(?!work_id|ticket|phase)/;
  const missing = [...marked.markers].filter(([marker, path]) => !left.test(path) && !text.includes(marker));
  assert.deepEqual(missing, []);
});

test('the GitHub section shows the requests by origin and, per installation, the rate limit left and when its window ends', async () => {
  const { text } = await rendered(() => list([blocked]));
  const github = section(text, 'GitHub');
  for (const shown of [
    'Polling',
    '1200',
    '900',
    'Publicação',
    'Revisores',
    'Restam <b>3999</b> de 5000',
    '900 delas fora do controlador',
    '2026-12-06T22:50:00.000Z',
  ])
    assert.ok(github.includes(shown), shown);
  assert.ok(!text.split('<summary>Instalação</summary>')[1]!.includes('status.github'), 'shown in its place, not again in the Installation block');
  const without = await rendered(() => list([blocked]), { ...status, github: undefined } as unknown as ControlStatus);
  assert.ok(!without.text.includes('<h2>GitHub'), 'an installation that does not measure it shows no section');
});

test('a Ticket whose admission is refused waits on the operator, with its code, next step, pull requests and Notice', async () => {
  const { text } = await rendered(() => list([blocked]), refusing({ total: 1, tickets: [refusedTicket] }));
  const yours = section(text, 'Sua vez');
  for (const shown of [
    'href="https://github.com/acme/app/issues/41"',
    'acme/app#41',
    'FOREIGN_PULL_REQUEST',
    'Close or merge the pull requests that hold it, or remove the label.',
    'href="https://github.com/acme/app/pull/7"',
    '#7',
    'href="https://github.com/acme/app/pull/8"',
    '#8',
    'mais 2',
    'Aviso',
    'published',
    'href="https://github.com/acme/app/issues/41#issuecomment-9"',
  ])
    assert.ok(yours.includes(shown), shown);
  assert.ok(!yours.includes('ficaram de fora'), 'a complete list says nothing is left out');
  assert.ok(!text.split('<summary>Instalação</summary>')[1]!.includes('refusals'), 'shown in its place, not again in the Installation block');
});

test('a refused Ticket whose Notice is not recorded yet says so', async () => {
  const { text } = await rendered(() => list([]), refusing({ total: 1, tickets: [{ ...refusedTicket, notice: null }] }));
  assert.ok(section(text, 'Sua vez').includes('Aviso <b>não registrado</b>'), section(text, 'Sua vez'));
});

test('a truncated list of refusals counts the Tickets left out and points to status for the whole list', async () => {
  const { text } = await rendered(() => list([]), refusing({ total: 5, tickets: [refusedTicket] }));
  const yours = section(text, 'Sua vez');
  assert.ok(yours.includes('acme/app#41'), yours);
  assert.ok(yours.includes('1 de 5 Tickets recusados de acme/app') && yours.includes('4 ficaram de fora') && yours.includes('factory status --json'), yours);
});

test('without refusals the main screen shows only the Works', async () => {
  const before = await rendered(() => list([blocked]));
  const after = await rendered(() => list([blocked]), {
    ...status,
    polling: { state: 'sleeping', repositories: [{ repository: 'acme/app', state: 'observed' }] },
  } as unknown as ControlStatus);
  assert.equal(section(after.text, 'Sua vez'), section(before.text, 'Sua vez'));
});

test('a link to GitHub that is not https is shown as text', async () => {
  const { text } = await rendered(() => list([]), refusing({ total: 1, tickets: [{ ...refusedTicket, ticket: { number: 41, url: 'javascript:alert(1)' } }] }));
  assert.ok(!text.includes('href="javascript:'), text);
  assert.ok(section(text, 'Sua vez').includes('acme/app#41'));
});

test('the Installation block names the commit of the applied Factory definition and a refused tip with its error codes', async () => {
  const definition = {
    repository: 'acme/factory-definition',
    branch: 'main',
    installationId: 7,
    commit: '1'.repeat(40),
    tip: { commit: '2'.repeat(40), errors: [{ file: 'factory.yaml', code: 'CONFIGURATION_INVALID', path: 'models.builder' }] },
  };
  const { text } = await rendered(() => list([blocked]), { ...status, definition } as unknown as ControlStatus);
  const installation = text.split('<summary>Instalação</summary>')[1]!;
  for (const shown of [
    'status.definition.commit',
    '1'.repeat(40),
    'status.definition.tip.commit',
    '2'.repeat(40),
    'status.definition.tip.errors.0.code',
    'CONFIGURATION_INVALID',
  ])
    assert.ok(installation.includes(shown), shown);
});

test('the main screen never shows an application waiting for Slots: a Factory definition applies without pausing', async () => {
  const { text } = await rendered(() => list([blocked]), status);
  assert.ok(!text.includes('Aplicando a Definição da fábrica'), text);
  assert.ok(!text.includes('então reinicia'), text);
});

test('the main screen names the Executions still running under the previous Factory definition, with the commit each fixed', async () => {
  const commit = 'e'.repeat(40);
  const { text } = await rendered(() => list([blocked]), {
    ...status,
    definitionTransitions: [{ work_id: 'w-1', executionId: 'x-1', commit }],
  } as unknown as ControlStatus);
  const shown = previousDefinitionLine(text);
  assert.ok(shown !== undefined, text);
  assert.ok(shown.includes('1 Execução continua'), shown);
  assert.ok(shown.includes('w-1') && shown.includes(`/works/w-1`), shown);
  assert.ok(shown.includes('Execução x-1'), shown);
  assert.ok(shown.includes(commit), shown);
  // The line is the designed place of the field: the Installation block does not repeat it.
  assert.ok(!text.split('<summary>Instalação</summary>')[1]!.includes('definitionTransitions'), text);
});

test('the main screen says nothing about a previous Factory definition when every Execution is in the one in force', async () => {
  const { text } = await rendered(() => list([blocked]), status);
  assert.equal(previousDefinitionLine(text), undefined, text);
  const two = await rendered(() => list([blocked]), {
    ...status,
    definitionTransitions: [
      { work_id: 'w-1', executionId: 'x-1', commit: '1'.repeat(40) },
      { work_id: 'w-2', executionId: 'x-2', commit: '2'.repeat(40) },
    ],
  } as unknown as ControlStatus);
  assert.ok(previousDefinitionLine(two.text)!.includes('2 Execuções continuam'), two.text);
});

const waiting = (credentialWaits: object[]) => ({ ...status, credentialWaits }) as unknown as ControlStatus;
const quotaWait = {
  credential: 'credentials/claude-code.json',
  state: 'exhausted',
  until: '2026-12-06T23:00:00.000Z',
  waits: [
    { reason: 'quota', observedAt: '2026-12-06T21:00:00.000Z', until: '2026-12-06T22:00:00.000Z', waitSeconds: 3600, source: 'usage-reset' },
    { reason: 'unavailable', observedAt: '2026-12-06T21:30:00.000Z', until: '2026-12-06T23:00:00.000Z', waitSeconds: 60, source: 'rate-backoff' },
  ],
  nextAction: 'Nothing to do: the wait of credentials/claude-code.json (quota, unavailable) ends by itself at 2026-12-06T23:00:00.000Z.',
};

test('the credentials that wait show their identity, what they are without, each reason with its deadline and what to do, in their own section', async () => {
  const { text } = await rendered(
    () => list([blocked]),
    waiting([quotaWait, { ...quotaWait, credential: 'login:openai', state: 'pace', waits: [quotaWait.waits[1]] }]),
  );
  const section = text.split('<h2>Credenciais em espera</h2>')[1]!.split('<h2>')[0]!;
  for (const shown of [
    'credentials/claude-code.json',
    'sem cota ou créditos',
    'login:openai',
    'só em espera de ritmo ou disponibilidade',
    'cota esgotada até <b>2026-12-06 22:00:00 UTC</b>',
    'provedor indisponível até <b>2026-12-06 23:00:00 UTC</b>',
    'até <b>2026-12-06 23:00:00 UTC</b>',
    'Nothing to do: the wait of credentials/claude-code.json',
  ])
    assert.ok(section.includes(shown), shown);
  assert.ok(!text.split('<summary>Instalação</summary>')[1]!.includes('credentialWaits'), 'shown in its place, not again in the Installation block');
  const none = await rendered(() => list([blocked]));
  assert.ok(!none.text.includes('Credenciais em espera'), 'no credential waits: no section');
});

const investigation = {
  id: 'tr-1',
  subject: 'acme/app#7',
  state: 'investigating',
  limits: { attempts: 2, investigationMinutes: 15 },
  attempts: { made: 3, charged: 1, left: 1 },
  time: { spentMs: 10 * 60_000, remainingMs: 5 * 60_000 },
  waiting: {
    credential: 'credentials/claude-code.json',
    reason: 'quota',
    code: 'WORKER_HARNESS_QUOTA_EXHAUSTED',
    until: '2026-12-06T22:00:00.000Z',
    exhausted: true,
  },
  nextAction: 'The next session starts after 2026-12-06T22:00:00.000Z.',
};

test('the investigations show the attempts made and charged, the time, the wait and what happens next, in their own section', async () => {
  const { text } = await rendered(() => list([blocked]), {
    ...status,
    triage: { investigations: [investigation] },
    retro: { repositories: [], investigations: [{ ...investigation, id: 'r-1', subject: 'acme/app', waiting: null }] },
  } as unknown as ControlStatus);
  const section = text.split('<h2>Investigações</h2>')[1]!.split('<h2>')[0]!.replace(/\s+/g, ' ');
  for (const shown of [
    'acme/app#7',
    'tentativas feitas <b>3</b>, cobradas <b>1</b> de',
    '<b>2</b>',
    'tempo gasto <b>10 min</b>, restante <b>5 min</b> de',
    '<b>15 min</b>',
    'cota esgotada até <b>2026-12-06 22:00:00 UTC</b>',
    'credentials/claude-code.json',
    'The next session starts after',
    'r-1',
  ])
    assert.ok(section.includes(shown), shown);
  assert.ok(!text.split('<summary>Instalação</summary>')[1]!.includes('investigations'), 'shown in its place, not again in the Installation block');
  const none = await rendered(() => list([blocked]));
  assert.ok(!none.text.includes('Investigações'), 'no open investigation: no section');
});

test('a blocked investigation shows its cause, its balance and the command that resumes it, in the Panel', async () => {
  const block = { code: 'WORKER_MODEL_NOT_FOUND', since: '2026-12-06T20:00:00.000Z', attempt: 'r1-1-aa', credential: 'credentials/<b>retro</b>.json' };
  const retro = {
    ...investigation,
    id: 'r-1',
    subject: 'acme/app',
    state: 'investigating',
    attempts: { made: 1, charged: 0, left: 2 },
    waiting: null,
    blocked: block,
    nextAction: 'Blocked since 2026-12-06T20:00:00.000Z: run `factory retro resume r-1`.',
  };
  const { text } = await rendered(() => list([blocked]), {
    ...status,
    triage: { investigations: [{ ...retro, id: 'tr-1', blocked: { ...block, code: 'WORKER_CREDENTIAL_REFUSED' } }] },
    retro: { repositories: [], investigations: [retro] },
  } as unknown as ControlStatus);
  const section = text.split('<h2>Investigações</h2>')[1]!.split('<h2>')[0]!.replace(/\s+/g, ' ');
  for (const shown of [
    'tentativas feitas <b>1</b>, cobradas <b>0</b> de',
    'bloqueada',
    'credencial recusada pelo provedor desde <b>2026-12-06 20:00:00 UTC</b>',
    'modelo inexistente no provedor desde <b>2026-12-06 20:00:00 UTC</b>',
    'factory retro resume r-1',
    '<code>factory triage resume &lt;id&gt;</code>',
    'atualizar a definição sozinha não libera o bloqueio',
  ])
    assert.ok(section.includes(shown), shown);
  assert.ok(!text.includes('<b>retro</b>'), 'the credential name is escaped');
});

test('a credential name is escaped, never run as markup', async () => {
  const { text } = await rendered(() => list([blocked]), waiting([{ ...quotaWait, credential: hostile }]));
  assert.ok(!text.includes(hostile) && !/<script/i.test(text));
});
