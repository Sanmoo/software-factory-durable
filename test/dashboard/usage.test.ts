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
const ceiling = {
  limitUsd: 10,
  grantedUsd: 4,
  ceilingUsd: 14,
  spentUsd: 12.5,
  availableUsd: 1.5,
  measurement: 'partial' as const,
  ceilingWithoutMeasurement: true,
};

function usageView(scope: 'installation' | 'work'): UsageView {
  return {
    kind: 'usage',
    scope,
    at: '2026-11-29T12:00:00.000Z',
    works: [
      {
        work_id: 'work-1',
        ticket: 'acme/repo#7',
        activities: [
          { ...activity('exec-a', 'complete', 1234), activation: 'working' },
          { ...activity('exec-b', 'partial', 5678), activation: 'bootPublication' },
          { ...activity('exec-c', 'unavailable', null), role: 'spec' },
        ],
        byRole: { builder: aggregate('partial', 6912), standards: aggregate('unavailable', null), spec: aggregate('complete', 400) },
        total: aggregate('partial', 7312),
        budget: { corrections: counter, recoveries: counter, continuations: null, cost: ceiling, grants: 1 },
        time: { executions: 3, measuredMs: 125000, lowerBoundMs: 4000, unknown: 1, measurement: 'partial' },
        boots: [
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
    slots: { capacity: 3, held: 1, adapters: [{ adapter: 'lambda', capacity: 3, held: 1 }] },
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

test('each Builder activity shows its kind of activation, the working session and the publication of the boot alike; a Reviewer has none', async () => {
  const { text } = await render(workUsage, '/works/work-1/usage', usageView('work'));
  assert.ok(text.includes('<th>Ativação</th>'));
  const row = (id: string) => text.slice(text.indexOf(`<td>${id}</td>`), text.indexOf('</tr>', text.indexOf(`<td>${id}</td>`)));
  assert.match(row('exec-a'), /<td>builder<\/td>\s*<td>working<\/td>/);
  assert.match(row('exec-b'), /<td>builder<\/td>\s*<td>bootPublication<\/td>/);
  assert.match(row('exec-c'), /<td>spec<\/td>\s*<td>—<\/td>/);
});

test('the cost is labelled as the SDK estimate, not an invoice', async () => {
  const { text } = await render(workUsage, '/works/work-1/usage', usageView('work'));
  assert.ok(text.includes('estimativa do SDK, não fatura'));
});

test('the budget block shows the cost ceiling with what it covers and the mark of the ceiling without measurement', async () => {
  const { text } = await render(workUsage, '/works/work-1/usage', usageView('work'));
  const budget = text.slice(text.indexOf('Teto de custo'), text.indexOf('Concessões'));
  for (const shown of ['US$ 12.50 de US$ 14.00 consumido', 'concedido US$ 4.00', 'disponível US$ 1.50', 'limite US$ 10.00', 'parcial', 'teto sem medição'])
    assert.ok(budget.includes(shown), shown);
});

test('a Work whose Budget has no ceiling says it has none', async () => {
  const withoutCeiling = usageView('work');
  withoutCeiling.works[0]!.budget.cost = null;
  const { text } = await render(workUsage, '/works/work-1/usage', withoutCeiling);
  const budget = text.slice(text.indexOf('Teto de custo'), text.indexOf('Concessões'));
  assert.ok(budget.includes('sem teto'), budget);
  assert.ok(!budget.includes('teto sem medição'), 'a Work with no ceiling has nothing to protect');
});

test('a complete measurement draws no mark of an unmeasured ceiling', async () => {
  const complete = usageView('work');
  complete.works[0]!.budget.cost = { ...ceiling, measurement: 'complete', ceilingWithoutMeasurement: false };
  const { text } = await render(workUsage, '/works/work-1/usage', complete);
  assert.ok(!text.includes('teto sem medição'));
});

test('the sandbox compute shows the sandboxes, a readable boot time and a table per boot, with no monetary value', async () => {
  const { text } = await render(workUsage, '/works/work-1/usage', usageView('work'));
  const compute = text.slice(text.indexOf('Computação do sandbox'), text.indexOf('Total desta página'));
  for (const shown of ['Lambda Cloud', '≥ 1h 6min', 'boot-1', 'planned-swap', 'gpu_1x_a10', '1h 0min', 'em execução'])
    assert.ok(compute.includes(shown), shown);
  assert.ok(!/USD|\$/.test(compute));
});

test('the installation usage shows the environment base builds and pages by cursor', async () => {
  const { text, queries } = await render(installationUsage, '/usage', usageView('installation'), 'cursor=50');
  assert.deepEqual(queries, [{ kind: 'usage', cursor: 50 }]);
  assert.ok(text.includes('node-24') && text.includes('env-key-1'));
  assert.ok(text.includes('Builds de base de ambiente · lambda'), 'the builds of the adapter');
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
