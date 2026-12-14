import assert from 'node:assert/strict';
import { test } from 'node:test';
import { retroCategories, validateRetroResult, type RetroResultContext } from '../../src/control/rules/retro-result.js';

// The result of a Retrospector as the Factory validates it: the two lists of the spec, the states of the handed Works and the Candidates
// with their evidence. Pure: no storage, no clock and no agent.
const context: RetroResultContext = {
  handed: [
    { work_id: 'w-1', ticket: 'acme/project#1' },
    { work_id: 'w-2', ticket: 'acme/project#2' },
  ],
  investigatedWorks: 1,
  outputs: { repository: true, factory: true },
};
const candidate = (patch: Record<string, unknown> = {}) => ({
  destination: 'repository',
  category: 'automated-check',
  title: 'Um check para o total',
  text: 'O mesmo erro voltou duas vezes: um teste evitaria a Correção.',
  evidence: [{ work_id: 'w-1', moment: 'Correção c-1' }],
  ...patch,
});
const result = (patch: Record<string, unknown> = {}) => ({
  works: [
    { work_id: 'w-1', state: 'investigated' },
    { work_id: 'w-2', state: 'not-reached' },
  ],
  candidates: [candidate()],
  ...patch,
});
const codes = (input: unknown, overrides: Partial<RetroResultContext> = {}) => {
  const checked = validateRetroResult(input, { ...context, ...overrides });
  return checked.valid ? [] : checked.errors.map(error => error.code);
};

test('AC6: a well formed result states every handed Work and records its Candidates in the order given', () => {
  const checked = validateRetroResult(result(), context);
  assert.equal(checked.valid, true, JSON.stringify(checked));
  if (!checked.valid) return;
  assert.deepEqual(
    checked.works.map(work => [work.ticket, work.state, work.reference]),
    [
      ['acme/project#1', 'investigated', null],
      ['acme/project#2', 'not-reached', null],
    ],
    'the Works come in the order the Retro handed them',
  );
  assert.deepEqual(
    checked.candidates.map(item => [item.destination, item.audience, item.category, item.works.map(cited => cited.ticket)]),
    [['repository', null, 'automated-check', ['acme/project#1']]],
  );
});

test('AC7: a result outside the format is refused as a whole, and the refusal says what to correct', () => {
  assert.deepEqual(codes({}), ['RETRO_RESULT_WORKS_INVALID', 'RETRO_RESULT_CANDIDATES_INVALID']);
  assert.deepEqual(codes(result({ works: [{ work_id: 'w-1', state: 'investigated' }] })), ['RETRO_RESULT_WORK_MISSING']);
  assert.deepEqual(
    codes(
      result({
        works: [
          { work_id: 'w-9', state: 'investigated' },
          { work_id: 'w-1', state: 'investigated' },
        ],
      }),
    ),
    ['RETRO_RESULT_WORK_UNKNOWN', 'RETRO_RESULT_WORK_MISSING'],
  );
  assert.deepEqual(
    codes(
      result({
        works: [
          { work_id: 'w-1', state: 'closed' },
          { work_id: 'w-2', state: 'not-reached' },
        ],
      }),
    ),
    // A state outside the three of the spec leaves that Work without one, and the result as a whole must still state every Work.
    ['RETRO_RESULT_WORK_INVALID', 'RETRO_RESULT_WORK_MISSING'],
  );
  assert.deepEqual(
    codes(
      result({
        works: [
          { work_id: 'w-1', state: 'investigated' },
          { work_id: 'w-2', state: 'investigated' },
        ],
      }),
    ),
    ['RETRO_RESULT_INVESTIGATED_OVER_CEILING'],
    'no more Works are investigated than the configuration allows',
  );
  assert.deepEqual(
    codes(
      result({
        works: [
          { work_id: 'w-1', state: 'addressed' },
          { work_id: 'w-2', state: 'not-reached' },
        ],
      }),
    ),
    ['RETRO_RESULT_REFERENCE_MISSING', 'RETRO_RESULT_WORK_MISSING'],
  );
  assert.deepEqual(
    codes(
      result({
        works: [
          { work_id: 'w-1', state: 'not-reached', reference: 'abc' },
          { work_id: 'w-2', state: 'not-reached' },
        ],
      }),
    ),
    ['RETRO_RESULT_REFERENCE_UNEXPECTED', 'RETRO_RESULT_WORK_MISSING'],
  );
  assert.deepEqual(codes(result({ candidates: [{ destination: 'repository' }] })), ['RETRO_RESULT_CANDIDATE_INVALID']);
  assert.deepEqual(codes(result({ candidates: [candidate({ category: 'guess' })] })), ['RETRO_RESULT_CANDIDATE_INVALID']);
  assert.deepEqual(codes(result({ candidates: [candidate({ destination: 'factory' })] })), ['RETRO_RESULT_AUDIENCE_MISSING']);
  assert.deepEqual(codes(result({ candidates: [candidate({ audience: 'operator' })] })), ['RETRO_RESULT_AUDIENCE_UNEXPECTED']);
  assert.deepEqual(codes(result({ candidates: [candidate({ evidence: [] })] })), ['RETRO_RESULT_EVIDENCE_MISSING']);
  assert.deepEqual(codes(result({ candidates: [candidate({ evidence: [{ work_id: 'w-9', moment: 'x' }] })] })), ['RETRO_RESULT_EVIDENCE_INVALID']);
  assert.deepEqual(codes(result({ candidates: [candidate({ title: 'x'.repeat(300) })] })), ['RETRO_RESULT_CANDIDATE_INVALID']);
});

test('AC6: an addressed Work names the commit that treated it, and a Candidate of a destination that is off is discarded', () => {
  const addressed = validateRetroResult(
    result({
      works: [
        { work_id: 'w-1', state: 'addressed', reference: 'a'.repeat(40) },
        { work_id: 'w-2', state: 'not-reached' },
      ],
    }),
    context,
  );
  assert.equal(addressed.valid, true, JSON.stringify(addressed));
  if (addressed.valid) assert.equal(addressed.works[0]?.reference, 'a'.repeat(40));

  const off = validateRetroResult(result({ candidates: [candidate(), candidate({ destination: 'factory', audience: 'maintainer' })] }), {
    ...context,
    outputs: { repository: true, factory: false },
  });
  assert.equal(off.valid, true, JSON.stringify(off));
  if (!off.valid) return;
  assert.deepEqual(
    off.candidates.map(item => item.destination),
    ['repository'],
    'the Candidate of the destination that is off never appears, and the others stay',
  );
  assert.equal(off.discarded, 1);
  // Every category of the spec is accepted, whatever the destination.
  for (const category of retroCategories) assert.deepEqual(codes(result({ candidates: [candidate({ category })] })), [], category);
});
