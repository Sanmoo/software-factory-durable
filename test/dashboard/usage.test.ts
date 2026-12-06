import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ControlStatus, UsageView } from '../../src/control/index.js';
import type { Envelope } from '../../src/protocol/index.js';
import type { Screen } from '../../src/dashboard/screen.js';
import { installationUsage, workUsage } from '../../src/dashboard/usage.js';
import { hostileView, markedView } from './leaf-walk.js';

const tokens = (total: number) => ({ input: total - 30, output: 10, cacheRead: 11, cacheWrite: 9, total });
const cost = (total: number) => ({ total, unit: 'sdk-catalog-estimate' as const, currency: 'USD' });
const activity = (executionId: string, measurement: 'complete' | 'partial' | 'unavailable', total: number | null) => ({
  executionId,
  role: 'builder' as const,
  round: 1,
  attempt: 2,
  invocationId: `inv-${executionId}`,
  outcome: 'succeeded',
  session: { sessionId: `ses-${executionId}`, mode: 'continued', state: 'complete' as const },
  models: [{ provider: 'anthropic', model: 'model-a' }],
  measurement,
  code: measurement === 'unavailable' ? 'SESSION_NOT_RECORDED' : null,
  carriedEntries: 3,
  entries: 7,
  failedOrAborted: 1,
  tokens: total === null ? null : tokens(total),
  cost: total === null ? null : cost(total / 1000),
});
const aggregate = (measurement: 'complete' | 'partial' | 'unavailable', total: number | null) => ({
  measurement,
  activities: 3,
  measured: 2,
  unavailable: 1,
  tokens: total === null ? null : tokens(total),
  cost: total === null ? null : cost(total / 1000),
});
const counter = { limit: 3, granted: 1, effectiveLimit: 4, consumed: 2, reserved: 0 as const, reservedBy: null, available: 2, exhausted: false };

function usageView(scope: 'installation' | 'work'): UsageView {
  return {
    kind: 'usage',
    scope,
    at: '2026-11-29T12:00:00.000Z',
    works: [
      {
        work_id: 'work-1',
        ticket: 'acme/repo#7',
        activities: [activity('exec-a', 'complete', 1234), activity('exec-b', 'partial', 5678), activity('exec-c', 'unavailable', null)],
        byRole: { builder: aggregate('partial', 6912), standards: aggregate('unavailable', null), spec: aggregate('complete', 400) },
        total: aggregate('partial', 7312),
        budget: { corrections: counter, recoveries: counter, continuations: null, grants: 1 },
        time: { executions: 3, measuredMs: 125000, lowerBoundMs: 4000, unknown: 1, measurement: 'partial' },
        boots: [
          {
            adapter: 'gondolin',
            sandboxes: ['Gondolin'],
            unit: 'disk-second',
            seconds: 120,
            measured: 1,
            running: 0,
            unknown: 0,
            notRun: 0,
            lowerBound: false,
            measurement: 'complete',
            code: null,
            omitted: 0,
            items: [
              {
                boot: 'boot-g',
                begin: 'start',
                end: 'end',
                size: 'local',
                startedAt: '2026-11-29T09:00:00Z',
                endedAt: '2026-11-29T09:02:00Z',
                seconds: 120,
                state: 'measured',
              },
            ],
          },
          {
            adapter: 'lambda',
            sandboxes: ['Lambda Cloud'],
            unit: 'vm-second',
            seconds: 3960,
            measured: 2,
            running: 1,
            unknown: 0,
            notRun: 0,
            lowerBound: true,
            measurement: 'partial',
            code: null,
            omitted: 4,
            items: [
              {
                boot: 'boot-1',
                begin: 'start',
                end: 'planned-swap',
                size: 'gpu_1x_a10',
                startedAt: '2026-11-29T10:00:00Z',
                endedAt: '2026-11-29T11:00:00Z',
                seconds: 3600,
                state: 'measured',
              },
              {
                boot: 'boot-2',
                begin: 'planned-swap',
                end: null,
                size: 'gpu_1x_a10',
                startedAt: '2026-11-29T11:00:00Z',
                endedAt: null,
                seconds: null,
                state: 'running',
              },
            ],
          },
        ],
      },
    ],
    total: aggregate('partial', 7312),
    page: { cursor: 0, limit: 50, returned: 1, filtered: 1, total: 51, nextCursor: 50, fitted: false },
    slots: { capacity: 3, held: 1, adapters: [{ adapter: 'gondolin', capacity: 3, held: 1 }] },
    resources: { state: 'unavailable', code: 'ADAPTER_RESOURCE_METRICS_NOT_OBSERVED', note: 'Adapter RAM/CPU are not measured.' },
    ...(scope === 'installation'
      ? {
          environmentBuilds: [
            {
              adapter: 'lambda',
              status: 'reported' as const,
              builds: 5,
              omitted: 0,
              keys: [
                {
                  key: 'env-key-1',
                  name: 'node-24',
                  builds: 5,
                  works: 2,
                  last: { requestedAt: '2026-11-28T09:00:00Z', settledAt: null, outcome: 'requested' as const },
                },
              ],
            },
            { adapter: 'gondolin', status: 'unavailable' as const, code: 'ENVIRONMENT_BUILDS_NOT_RECORDED' },
          ],
        }
      : {}),
    limitations: ['Figures are SDK estimates.'],
  };
}

async function render(screen: Screen, path: string, view: unknown, search = '') {
  const queries: Envelope['payload'][] = [];
  const match = path.match(path === '/usage' ? /^\/usage$/ : /^\/works\/([^/]+)\/usage$/)!;
  const text = String(
    await screen.render({
      match,
      query: new URLSearchParams(search),
      status: {} as ControlStatus,
      inspect: async query => {
        queries.push(query);
        return { protocol_version: 1, controller_run_id: 'run-1', message_id: 'm', reply_to: 'q', kind: 'view', payload: view as Envelope['payload'] };
      },
    }),
  );
  return { text, queries };
}

test('complete, partial and unavailable usage are told apart, and unavailable is never a zero', async () => {
  const { text, queries } = await render(workUsage, '/works/work-1/usage', usageView('work'));
  assert.deepEqual(queries, [{ kind: 'usage', work_id: 'work-1' }]);
  const row = (id: string) => text.slice(text.indexOf(`<td>${id}</td>`), text.indexOf('</tr>', text.indexOf(`<td>${id}</td>`)));
  assert.ok(row('exec-a').includes('>1234<') && !row('exec-a').includes('≥'));
  assert.ok(row('exec-b').includes('≥ 5678'));
  assert.ok(row('exec-c').includes('indisponível'));
  assert.ok(!/>\s*0\s*</.test(row('exec-c')), 'an unavailable activity shows no zero');
});

test('the cost is labelled as the SDK estimate, not an invoice', async () => {
  const { text } = await render(workUsage, '/works/work-1/usage', usageView('work'));
  assert.ok(text.includes('estimativa do SDK, não fatura'));
});

test('the sandbox compute shows the sandboxes, a readable boot time and a table per boot, with no monetary value', async () => {
  const { text } = await render(workUsage, '/works/work-1/usage', usageView('work'));
  const compute = text.slice(text.indexOf('Computação do sandbox'), text.indexOf('Total desta página'));
  for (const shown of ['Lambda Cloud', '≥ 1h 6min', 'boot-1', 'planned-swap', 'gpu_1x_a10', '1h 0min', 'em execução'])
    assert.ok(compute.includes(shown), shown);
  assert.ok(!/USD|\$/.test(compute));
});

test('a Work that ran on two adapters shows the compute of each adapter apart, each in its own unit', async () => {
  const { text } = await render(workUsage, '/works/work-1/usage', usageView('work'));
  const gondolin = text.slice(text.indexOf('Computação do sandbox · gondolin'), text.indexOf('Computação do sandbox · lambda'));
  const lambda = text.slice(text.indexOf('Computação do sandbox · lambda'), text.indexOf('Total desta página'));
  assert.ok(gondolin.includes('disk-second') && gondolin.includes('boot-g') && !gondolin.includes('boot-1'), gondolin);
  assert.ok(lambda.includes('vm-second') && lambda.includes('boot-1') && !lambda.includes('boot-g'), lambda);
});

test('the installation usage shows the environment base builds and pages by cursor', async () => {
  const { text, queries } = await render(installationUsage, '/usage', usageView('installation'), 'cursor=50');
  assert.deepEqual(queries, [{ kind: 'usage', cursor: 50 }]);
  assert.ok(text.includes('node-24') && text.includes('env-key-1'));
  assert.ok(text.includes('Builds de base de ambiente · lambda') && text.includes('Builds de base de ambiente · gondolin'), 'the builds of each adapter');
  assert.ok(text.includes('href="/usage?cursor=50"'), 'the next page follows nextCursor');
  assert.ok(text.includes('href="/usage"'), 'the first page');
});

test('a Work the controller does not know shows its answer and next step', async () => {
  const { text } = await render(workUsage, '/works/nope/usage', { kind: 'work-not-found', work_id: 'nope', nextStep: 'use `factory list`' });
  assert.ok(text.includes('Trabalho não encontrado') && text.includes('use `factory list`'), text);
});

// The discriminants choose which view or variant the page draws, so they keep their values.
const discriminants = new Set(['kind', 'status', 'scope']);
// The Slots repeat `status`; Triages are not shown by the Painel.
const omitted = ['slots', 'triage'];
const views = [
  { screen: workUsage, path: '/works/work-1/usage', view: usageView('work') },
  { screen: installationUsage, path: '/usage', view: usageView('installation') },
];

test('a hostile text in any leaf of the usage view never reaches the page raw', async () => {
  for (const { screen, path, view } of views) {
    const { text } = await render(screen, path, hostileView(view, discriminants));
    assert.ok(!text.includes('<script>'), path);
  }
});

test('every leaf of the usage view appears on its page', async () => {
  for (const { screen, path, view } of views) {
    const marked = markedView(Object.fromEntries(Object.entries(view).filter(([key]) => !omitted.includes(key))), discriminants);
    const { text } = await render(screen, path, marked.view);
    const missing = [...marked.markers].filter(([marker]) => !text.includes(marker)).map(([, at]) => at);
    assert.deepEqual(missing, [], path);
  }
});
