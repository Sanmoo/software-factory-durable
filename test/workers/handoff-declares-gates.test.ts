import assert from 'node:assert/strict';
import { test } from 'node:test';
import { builderHandoff } from '../../src/workers/builder-handoff.js';

// Ticket 794 (real case #790): the Factory trusts the gates the Builder declares. The handoff no longer refuses a declaration because the
// command was never called alone in `bash`, because the last exact call failed, or because its command is not documented in a preserved
// source: what the Builder declares (what ran, its result, what did not run and why) is recorded as its declaration, and a declared failure
// or a gate not run never blocks the delivery.
type Result = { content: { type: string; text?: string }[]; isError?: boolean; terminate?: boolean };
const text = (result: Result) => result.content.map(block => block.text ?? '').join('');
const call = async (gate: ReturnType<typeof builderHandoff>, args: object) => {
  gate.batch(1);
  return (await gate.tool.execute('call', args as never, undefined, undefined, undefined as never)) as Result;
};
const declaration = (extra: object = {}) => ({
  id: 'test-fast',
  source: '/artifacts/instructions/v1/AGENTS.md#Testes',
  command: 'cd /workspace/checkout && TMPDIR=/tmp npm run test:fast | tail -20',
  cwd: '/workspace',
  status: 'passed',
  ...extra,
});

test('real case #790: a gate declared passed is accepted however the Builder called it in bash, and no round is lost to a refusal', async () => {
  const gate = builderHandoff({ first: 1, max: 4 });
  const accepted = await call(gate, { gates: [declaration()] });
  assert.equal(accepted.isError, undefined);
  assert.match(text(accepted), /^Handoff accepted for capture round 1/);
  assert.equal(accepted.terminate, true);
  assert.deepEqual(
    gate.declarations()?.gates?.map(item => [item.id, item.status]),
    [['test-fast', 'passed']],
  );
  assert.deepEqual([gate.round(), gate.pending(), gate.suspended()], [1, true, true], 'the round is the handoff itself, not a refusal');
});

test('a gate declared failed or not run is accepted with its reason: a declared failure never blocks the delivery', async () => {
  const failed = builderHandoff({ first: 1, max: 4 });
  const accepted = await call(failed, {
    gates: [declaration({ id: 'e2e', status: 'failed', reason: 'the acceptance scenario fails on the browser step; asked the operator' })],
  });
  assert.match(text(accepted), /^Handoff accepted for capture round 1/);
  const notRun = builderHandoff({ first: 1, max: 4 });
  assert.equal((await call(notRun, { gates: [declaration({ id: 'ci', status: 'not-run', reason: 'GitHub-only job' })] })).terminate, true);
});

test('the handoff reports no gate reason of its own: no not-documented, not-run or failed refusal exists any more', async () => {
  const gate = builderHandoff({ first: 1, max: 4 });
  const anySource = await call(gate, {
    gates: [
      declaration({
        source: 'the repository instructions',
        command: 'Not applicable: this repository documents no gate',
        status: 'not-run',
        reason: 'nothing is documented',
      }),
    ],
  });
  assert.doesNotMatch(text(anySource), /HANDOFF_GATE_NOT_DOCUMENTED|HANDOFF_GATE_NOT_RUN|HANDOFF_GATE_FAILED/);
  assert.equal(anySource.terminate, true);
});

test('the declared gates travel with the capture exactly as the Builder gave them, and an invalid declaration still uses no round', async () => {
  const gate = builderHandoff({ first: 1, max: 4 });
  const invalid = await call(gate, { gates: [{ ...declaration(), status: 'failed' }] });
  assert.match(text(invalid), /^HANDOFF_DECLARATIONS_INVALID: no handoff happened/);
  assert.deepEqual([gate.round(), gate.suspended()], [0, false]);
  assert.equal((await call(gate, { gates: [declaration()] })).terminate, true);
});
