import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ControlStatus } from '../../src/control/index.js';
import { html } from '../../src/dashboard/html.js';
import { ControllerError, observer, type ControllerClient, type CycleScreen } from '../../src/dashboard/observation.js';
import type { Envelope } from '../../src/protocol/index.js';

// A controller scripted answer by answer: each `inspect` takes the next one, a run id or a failure.
type Answer = string | 'stale' | 'refused' | ControllerError;
function scripted(answers: Answer[]): ControllerClient & { sent: (string | null)[] } {
  const sent: (string | null)[] = [];
  return {
    sent,
    async inspect(query, runId) {
      sent.push(runId);
      const answer = answers.shift();
      assert.ok(answer !== undefined, 'no more scripted answers');
      if (answer instanceof ControllerError) throw answer;
      const envelope = (kind: string, payload: Record<string, unknown>, run: string) =>
        ({ protocol_version: 1, controller_run_id: run, message_id: 'm', reply_to: 'r', kind, payload }) as Envelope;
      if (answer === 'stale') return envelope('error', { code: 'STALE_CONTROLLER' }, 'other');
      if (answer === 'refused') return envelope('error', { code: 'QUERY_REFUSED' }, 'run-1');
      return envelope('view', query.kind === 'status' ? { controller_run_id: answer } : { kind: 'list' }, answer);
    },
  };
}
const at = (second: number) => new Date(Date.UTC(2026, 10, 29, 12, 0, second));
const home: CycleScreen = {
  remember: true,
  render: async (_status: ControlStatus, inspect: (query: Envelope['payload']) => Promise<Envelope>) => {
    const list = await inspect({ kind: 'list' });
    return html`<p>${list.kind === 'view' ? 'lista' : 'recusa'} de ${list.controller_run_id}</p>`;
  },
};

test('with no good answer since start there is no observation and no content', async () => {
  const logs: Record<string, unknown>[] = [];
  const cycle = observer(entry => logs.push(entry));
  const { observation, content } = await cycle(scripted([new ControllerError('unavailable')]), at(1), home);
  assert.deepEqual(observation, { state: 'unavailable', observedAt: at(1), since: at(1) });
  assert.equal(String(content), '');
  assert.deepEqual(logs, [{ event: 'controller', state: 'unavailable', at: at(1).toISOString() }]);
});

test('an unreachable controller shows the last good status and home list, never served while it answers', async () => {
  const logs: Record<string, unknown>[] = [];
  const cycle = observer(entry => logs.push(entry));
  const client = scripted(['run-1', 'run-1', new ControllerError('unavailable'), new ControllerError('unavailable'), 'run-1', 'run-1', 'run-1']);
  const first = await cycle(client, at(1), home);
  assert.equal(first.observation.state, 'available');
  assert.equal(String(first.content), '<p>lista de run-1</p>');
  assert.deepEqual(client.sent, [null, 'run-1'], 'status goes without a run id, the screen query with the one status answered');
  const down = await cycle(client, at(2), home);
  const later = await cycle(client, at(3), home);
  for (const { observation, content } of [down, later]) {
    assert.equal(observation.state, 'unavailable');
    assert.ok(observation.state === 'unavailable' && observation.since.getTime() === at(2).getTime());
    assert.deepEqual(observation.state === 'unavailable' && observation.last?.observedAt, at(1));
    assert.equal(String(content), '<p>lista de run-1</p>');
  }
  const other = await cycle(client, at(4), { remember: false, render: async () => html`<p>detalhe</p>` });
  assert.equal(String(other.content), '<p>detalhe</p>', 'the screen renders from its own fresh answer');
  const screenWhileDown = await observer(() => {})(scripted([new ControllerError('unavailable')]), at(5), { remember: false, render: async () => html`x` });
  assert.equal(String(screenWhileDown.content), '');
  assert.deepEqual(
    logs.map(entry => entry.state),
    ['available', 'unavailable', 'available'],
    'one line per transition, none per cycle',
  );
});

test('a refused home list is shown but never kept as the last observation', async () => {
  const cycle = observer(() => {});
  const client = scripted(['run-1', 'run-1', 'run-1', 'refused', new ControllerError('unavailable')]);
  await cycle(client, at(1), home);
  const refused = await cycle(client, at(2), home);
  assert.equal(String(refused.content), '<p>recusa de run-1</p>');
  const down = await cycle(client, at(3), home);
  assert.equal(String(down.content), '<p>lista de run-1</p>');
});

test('a controller that restarted mid-cycle is asked again once from status, with the restart instant', async () => {
  const logs: Record<string, unknown>[] = [];
  const cycle = observer(entry => logs.push(entry));
  const client = scripted(['run-1', 'run-1', 'run-1', 'stale', 'run-2', 'run-2', 'run-2', 'run-2']);
  await cycle(client, at(1), home);
  const { observation, content } = await cycle(client, at(2), home);
  assert.deepEqual(client.sent.slice(2), [null, 'run-1', null, 'run-2']);
  assert.ok(observation.state === 'available' && observation.restartedAt?.getTime() === at(2).getTime());
  assert.equal(String(content), '<p>lista de run-2</p>');
  const next = await cycle(client, at(3), home);
  assert.ok(next.observation.state === 'available' && !('restartedAt' in next.observation), 'the restart is told only by the cycle that saw it');
  assert.deepEqual(
    logs.map(entry => entry.state),
    ['available', 'restarted'],
  );
});

test('a new run id between page loads is a restart too, and a second restart in one cycle is unavailable', async () => {
  const logs: Record<string, unknown>[] = [];
  const cycle = observer(entry => logs.push(entry));
  const client = scripted(['run-1', 'run-1', 'run-2', 'run-2', 'run-2', 'stale', 'run-3', 'stale']);
  await cycle(client, at(1), home);
  const restarted = await cycle(client, at(2), home);
  assert.ok(restarted.observation.state === 'available' && restarted.observation.restartedAt?.getTime() === at(2).getTime());
  const twice = await cycle(client, at(3), home);
  assert.equal(twice.observation.state, 'unavailable');
  assert.deepEqual(
    logs.map(entry => entry.state),
    ['available', 'restarted', 'unavailable'],
  );
});

test('a channel closed without an answer is incompatible, and a failure of the screen itself is not the controller', async () => {
  const cycle = observer(() => {});
  const { observation } = await cycle(scripted([new ControllerError('incompatible')]), at(1), home);
  assert.equal(observation.state, 'incompatible');
  await assert.rejects(
    cycle(scripted(['run-1']), at(2), {
      remember: false,
      render: async () => {
        throw new Error('bug');
      },
    }),
    /bug/,
  );
});
