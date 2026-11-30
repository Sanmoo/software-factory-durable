import assert from 'node:assert/strict';
import { test } from 'node:test';
import { identifySurvivors, matchSurvivors, parseTolerance, type Mutant } from '../../scripts/test-runner/mutants.ts';

const text = `export function reached(elapsed, limit) {
  return elapsed >= limit;
}
export const twice = (a) => a >= 1 || a >= 1;
`;
const at = (line: number, column: number, length: number) => ({ start: { line, column }, end: { line, column: column + length } });
const boundary = (status: string, location = at(2, 10, 16)): Mutant => ({ mutatorName: 'EqualityOperator', replacement: 'elapsed > limit', status, location });

test('a mutant the unit level does not kill is identified by file, function, mutator and code, never by line', () => {
  const survivors = identifySurvivors('src/control/rules/a.ts', text, [boundary('Survived'), boundary('Killed'), boundary('NoCoverage'), boundary('Timeout')]);
  assert.deepEqual(survivors[0], {
    file: 'src/control/rules/a.ts',
    function: 'reached',
    mutator: 'EqualityOperator',
    original: 'elapsed >= limit',
    replacement: 'elapsed > limit',
  });
  assert.equal(survivors.length, 2, 'Survived and NoCoverage survive; Killed and Timeout are detected');
  const moved = identifySurvivors('src/control/rules/a.ts', `// a comment\n\n${text}`, [boundary('Survived', at(4, 10, 16))]);
  assert.deepEqual(moved[0], survivors[0]);
});

test('two survivors with one identity are told apart by order in their function', () => {
  const twin = (column: number): Mutant => ({ mutatorName: 'EqualityOperator', replacement: 'a > 1', status: 'Survived', location: at(4, column, 6) });
  const survivors = identifySurvivors('src/control/rules/a.ts', text, [twin(39), twin(29)]);
  assert.deepEqual(
    survivors.map(item => [item.function, item.original]),
    [
      ['twice', 'a >= 1'],
      ['twice (2)', 'a >= 1'],
    ],
  );
});

test('each survivor needs its own entry; an entry no survivor matches is obsolete', () => {
  const [survivor] = identifySurvivors('src/control/rules/a.ts', text, [boundary('Survived')]);
  const entry = { ...survivor!, decision: 'equivalente' };
  assert.deepEqual(matchSurvivors([survivor!], [entry]), []);
  assert.deepEqual(
    matchSurvivors([survivor!], []).map(f => f.rule),
    ['mutation:survived'],
  );
  assert.match(matchSurvivors([survivor!], [])[0]!.location, /^src\/control\/rules\/a\.ts reached: EqualityOperator `elapsed >= limit` → `elapsed > limit`$/);
  assert.deepEqual(
    matchSurvivors([], [entry]).map(f => f.rule),
    ['mutation:stale-entry'],
  );
  assert.deepEqual(
    matchSurvivors([survivor!], [entry, entry]).map(f => f.rule),
    ['mutation:duplicate-entry'],
  );
});

test('the tolerance policy needs every identity field and a decision', () => {
  const entry = { file: 'f', function: 'g', mutator: 'm', original: 'o', replacement: 'r', decision: 'equivalente' };
  assert.deepEqual(parseTolerance({ survivors: [entry] }), [entry]);
  assert.throws(() => parseTolerance({ survivors: [{ ...entry, decision: ' ' }] }), /MUTATION_POLICY_INVALID/);
  assert.throws(() => parseTolerance({}), /MUTATION_POLICY_INVALID/);
});
