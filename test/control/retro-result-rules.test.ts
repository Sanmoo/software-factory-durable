import assert from 'node:assert/strict';
import { test } from 'node:test';
import { builderNoteMaxChars } from '../../src/contracts/index.js';
import { retroCategories, validateRetroResult, type RetroResultContext } from '../../src/control/rules/retro-result.js';

// The result of a Retrospector as the Factory validates it: the states of the handed Works, the reference of an addressed Work in the clone,
// the Candidates and the ones that fall alone with the reason. Pure: no storage, no clock and no agent.
const commit = 'a'.repeat(40);
const context: RetroResultContext = {
  handed: [
    { work_id: 'w-1', ticket: 'acme/project#1' },
    { work_id: 'w-2', ticket: 'acme/project#2' },
  ],
  investigatedWorks: 1,
  outputs: { repository: true, factory: true },
  commits: [commit, 'b'.repeat(40)],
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
const check = (input: unknown, overrides: Partial<RetroResultContext> = {}) => validateRetroResult(input, { ...context, ...overrides });
const codes = (input: unknown, overrides: Partial<RetroResultContext> = {}) => {
  const checked = check(input, overrides);
  return checked.valid ? [] : checked.errors.map(error => error.code);
};

test('a well formed result states every handed Work and records its Candidates in the order given', () => {
  const checked = check(result());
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
  assert.deepEqual([checked.discarded, checked.rejected], [0, []]);
});

test('a result outside the format is refused as a whole, and the refusal says what to correct', () => {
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
    // A state outside the three leaves that Work without one, and the result as a whole must still state every Work.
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
  assert.deepEqual(codes(result({ candidates: [candidate({ evidence: [{ work_id: 'w-1' }] })] })), ['RETRO_RESULT_EVIDENCE_INVALID']);
  assert.deepEqual(codes(result({ candidates: [candidate({ title: 'x'.repeat(300) })] })), ['RETRO_RESULT_CANDIDATE_INVALID']);
});

test('an addressed Work names a commit of the clone; one the clone does not hold is refused', () => {
  const addressed = (reference: string) =>
    check(
      result({
        works: [
          { work_id: 'w-1', state: 'addressed', reference },
          { work_id: 'w-2', state: 'not-reached' },
        ],
      }),
    );
  const withCommit = addressed(commit);
  assert.equal(withCommit.valid, true, JSON.stringify(withCommit));
  if (withCommit.valid) assert.equal(withCommit.works[0]?.reference, commit);
  assert.equal(addressed(commit.slice(0, 7)).valid, true, 'an unambiguous prefix of a commit of the clone names it');
  const unknown = {
    works: [
      { work_id: 'w-1', state: 'addressed', reference: 'c'.repeat(40) },
      { work_id: 'w-2', state: 'not-reached' },
    ],
    candidates: [],
  };
  assert.deepEqual(codes(unknown), ['RETRO_RESULT_REFERENCE_UNKNOWN', 'RETRO_RESULT_WORK_MISSING']);
  const notCommit = {
    works: [
      { work_id: 'w-1', state: 'addressed', reference: 'not-a-commit' },
      { work_id: 'w-2', state: 'not-reached' },
    ],
    candidates: [],
  };
  assert.deepEqual(codes(notCommit), ['RETRO_RESULT_REFERENCE_UNKNOWN', 'RETRO_RESULT_WORK_MISSING']);
});

test('a Candidate citing a Work outside the handed ones falls alone with its reason, and the others stay', () => {
  const checked = check(result({ candidates: [candidate({ evidence: [{ work_id: 'w-9', moment: 'x' }] }), candidate()] }));
  assert.equal(checked.valid, true, JSON.stringify(checked));
  if (!checked.valid) return;
  assert.equal(checked.candidates.length, 1, 'the other Candidate of the result goes on');
  assert.deepEqual(
    checked.rejected.map(item => [item.position, item.reason]),
    [[1, 'RETRO_CANDIDATE_EVIDENCE_UNKNOWN']],
  );
  assert.equal(checked.rejected[0]!.title, 'Um check para o total', 'the title of a Candidate that fell alone is shown');
  assert.match(checked.rejected[0]!.message, /Candidate 1 cites a Work that was not handed to this Retro/);
});

test('a Candidate with a known secret, control characters or size above the Nota do Builder limit falls alone, and the others stay', () => {
  const secret = 'synthetic-secret';
  const withheld = check(result({ candidates: [candidate({ title: secret, text: `A chave é ${secret}` }), candidate()] }), { secretCandidates: [0] });
  assert.equal(withheld.valid, true, JSON.stringify(withheld));
  if (withheld.valid) {
    assert.equal(withheld.candidates.length, 1, 'the other Candidate of the result goes on');
    assert.deepEqual(
      withheld.rejected.map(item => [item.position, item.reason]),
      [[1, 'RETRO_CANDIDATE_CONTAINS_SECRET']],
    );
    assert.equal(withheld.rejected[0]!.title, null, 'the withheld Candidate shows no title');
    assert.ok(!JSON.stringify(withheld.rejected).includes(secret), 'the reason never shows the secret');
  }
  const control = check(result({ candidates: [candidate({ text: 'Causa\u0007medida' }), candidate()] }));
  assert.equal(control.valid, true, JSON.stringify(control));
  if (control.valid)
    assert.deepEqual(
      control.rejected.map(item => [item.position, item.reason]),
      [[1, 'RETRO_CANDIDATE_CONTROL_CHARACTERS']],
    );
  const long = check(result({ candidates: [candidate({ text: 'a'.repeat(builderNoteMaxChars + 1) }), candidate()] }));
  assert.equal(long.valid, true, JSON.stringify(long));
  if (long.valid) {
    assert.deepEqual(
      long.rejected.map(item => [item.position, item.reason]),
      [[1, 'RETRO_CANDIDATE_TOO_LONG']],
    );
    assert.equal(long.candidates.length, 1);
  }
  const atLimit = check(result({ candidates: [candidate({ text: 'a'.repeat(builderNoteMaxChars) })] }));
  assert.equal(atLimit.valid, true, JSON.stringify(atLimit));
  if (atLimit.valid) assert.deepEqual([atLimit.candidates.length, atLimit.rejected], [1, []], 'the limit itself is accepted');
});

test('a Candidate of a destination that is off is discarded, and every category is accepted', () => {
  const off = check(result({ candidates: [candidate(), candidate({ destination: 'factory', audience: 'maintainer' })] }), {
    outputs: { repository: true, factory: false },
  });
  assert.equal(off.valid, true, JSON.stringify(off));
  if (!off.valid) return;
  assert.deepEqual(
    off.candidates.map(item => item.destination),
    ['repository'],
    'the Candidate of the destination that is off never appears, and the others stay',
  );
  assert.deepEqual([off.discarded, off.rejected], [1, []]);
  for (const category of retroCategories) assert.deepEqual(codes(result({ candidates: [candidate({ category })] })), [], category);
});

test('a Candidate may cite a Work a leftover of the memory cited; one outside the handed and the memory still falls alone', () => {
  const memory = { works: [{ work_id: 'w-old', ticket: 'acme/project#7' }], issues: [] };
  const cited = check(result({ candidates: [candidate({ evidence: [{ work_id: 'w-old', moment: '2ª Correção' }] })] }), { memory });
  assert.equal(cited.valid, true, JSON.stringify(cited));
  if (cited.valid) {
    assert.deepEqual(
      cited.candidates.map(item => item.works.map(work => [work.work_id, work.ticket])),
      [[['w-old', 'acme/project#7']]],
      'the Work the leftover cited is accepted with its ticket',
    );
    assert.deepEqual(cited.rejected, []);
  }
  const unknown = check(
    result({ candidates: [candidate({ evidence: [{ work_id: 'w-old', moment: 'x' }] }), candidate({ evidence: [{ work_id: 'w-9', moment: 'x' }] })] }),
    { memory },
  );
  assert.equal(unknown.valid, true, JSON.stringify(unknown));
  if (unknown.valid) {
    assert.deepEqual(
      unknown.candidates.map(item => item.works.map(work => work.work_id)),
      [['w-old']],
    );
    assert.deepEqual(
      unknown.rejected.map(item => [item.position, item.reason]),
      [[2, 'RETRO_CANDIDATE_EVIDENCE_UNKNOWN']],
    );
    assert.match(unknown.rejected[0]!.message, /not handed to this Retro nor cited by a leftover of the memory/);
  }
});

test('an addressed Work names a commit of the clone or an issue of the memory; an issue outside the memory is refused', () => {
  const memory = {
    works: [],
    issues: [
      { reference: '#12', url: 'https://github.com/acme/project/issues/12' },
      { reference: 'PAG-42', url: 'https://equipe.atlassian.net/browse/PAG-42' },
    ],
  };
  const addressed = (reference: string) =>
    check(
      result({
        works: [
          { work_id: 'w-1', state: 'addressed', reference },
          { work_id: 'w-2', state: 'not-reached' },
        ],
        candidates: [],
      }),
      { memory },
    );
  const byNumber = addressed('#12');
  assert.equal(byNumber.valid, true, JSON.stringify(byNumber));
  if (byNumber.valid) assert.equal(byNumber.works[0]?.reference, '#12');
  assert.equal(addressed('https://github.com/acme/project/issues/12').valid, true, 'the URL of a memory issue names it too');
  assert.equal(addressed('PAG-42').valid, true, 'a Jira Card of the memory is named by its key');
  assert.equal(addressed('https://equipe.atlassian.net/browse/PAG-42').valid, true, 'and by its URL');
  const outside = addressed('#13');
  assert.equal(outside.valid, false);
  if (!outside.valid)
    assert.deepEqual(
      outside.errors.map(error => error.code),
      ['RETRO_RESULT_REFERENCE_UNKNOWN', 'RETRO_RESULT_WORK_MISSING'],
    );
  const withoutMemory = validateRetroResult(
    {
      works: [
        { work_id: 'w-1', state: 'addressed', reference: '#12' },
        { work_id: 'w-2', state: 'not-reached' },
      ],
      candidates: [],
    },
    context,
  );
  assert.equal(withoutMemory.valid, false, 'without a memory no issue is known');
  if (!withoutMemory.valid)
    assert.deepEqual(
      withoutMemory.errors.map(error => error.code),
      ['RETRO_RESULT_REFERENCE_UNKNOWN', 'RETRO_RESULT_WORK_MISSING'],
    );
});
