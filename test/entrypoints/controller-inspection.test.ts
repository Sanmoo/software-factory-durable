// #567: a view too large for one frame is refused with a narrower next step, never the refused command again.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { answerInspection } from '../../src/entrypoints/controller/inspection.js';

test('#567: a VIEW_TOO_LARGE refusal of a page of one never names the refused command as the next step', async () => {
  const work = '00000000-0000-4000-8000-000000000001';
  const huge = { inspect: async () => ({ kind: 'list', blob: 'z'.repeat(70 * 1024) }) } as unknown as Parameters<typeof answerInspection>[0];
  for (const [query, refused] of [
    [{ kind: 'list', limit: 1 }, 'factory list --limit 1'],
    [{ kind: 'show', work_id: work, limit: 1 }, `factory show ${work} --limit 1`],
    [{ kind: 'history', work_id: work, limit: 1 }, `factory history ${work} --limit 1`],
    [{ kind: 'logs', work_id: work, limit: 1 }, `factory logs ${work} --limit 1`],
  ] as const) {
    const answer = await answerInspection(huge, query);
    const { code, nextStep } = answer.payload as { code: string; nextStep: string };
    assert.equal(code, 'VIEW_TOO_LARGE');
    assert.ok(!nextStep.includes(refused), `${query.kind}: ${nextStep}`);
  }
});
