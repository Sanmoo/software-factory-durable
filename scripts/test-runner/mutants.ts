// The tolerance part of the Mutation quality gate: every mutant of the mutated pure rules (src/control/rules/**,
// scripts/release/rules/**) that the unit level does not kill
// (Stryker's Survived and NoCoverage) is a finding, tolerated one by one in scripts/test-runner/mutation-tolerated.json. A
// mutant is identified by file, the function that holds it (complexity.ts's identities), its mutator and its normalized code
// before and after, never by line: an edit elsewhere in the file never moves an identity. Pure: the caller runs Stryker and
// reads the files.
import { functionsOf } from './complexity.ts';

/** Stryker's report position: line and column both 1-based. */
interface Position {
  line: number;
  column: number;
}
export interface Mutant {
  mutatorName: string;
  replacement: string;
  status: string;
  location: { start: Position; end: Position };
}
export interface Survivor {
  file: string;
  function: string;
  mutator: string;
  original: string;
  replacement: string;
}
export interface Entry extends Survivor {
  decision: string;
}

/** A mutant the unit level does not kill; a Timeout is detected, and an invalid mutant (compile or runtime error) proves nothing. */
export const survives = (status: string) => status === 'Survived' || status === 'NoCoverage';
export const detected = (status: string) => status === 'Killed' || status === 'Timeout';

const normalize = (code: string) => code.replace(/\s+/g, ' ').trim();

/**
 * The surviving mutants of one file at their identities. `text` is the code Stryker mutated; `file` the source the identity
 * names. Two survivors with one identity are told apart by order, as complexity.ts does.
 */
export function identifySurvivors(file: string, text: string, mutants: readonly Mutant[]): Survivor[] {
  const offsets = [0];
  for (let index = 0; index < text.length; index++) if (text[index] === '\n') offsets.push(index + 1);
  const at = (position: Position) => offsets[position.line - 1]! + position.column - 1;
  const functions = functionsOf(file, text);
  const seen = new Map<string, number>();
  return mutants
    .filter(mutant => survives(mutant.status))
    .map(mutant => ({ mutant, start: at(mutant.location.start), end: at(mutant.location.end) }))
    .sort((a, b) => a.start - b.start || a.end - b.end)
    .map(({ mutant, start, end }) => {
      const holder = functions.filter(f => f.start <= start && end <= f.end).sort((a, b) => a.end - a.start - (b.end - b.start))[0];
      const survivor = {
        file,
        function: holder?.identity ?? '(module)',
        mutator: mutant.mutatorName,
        original: normalize(text.slice(start, end)),
        replacement: normalize(mutant.replacement),
      };
      const id = key(survivor);
      const count = (seen.get(id) ?? 0) + 1;
      seen.set(id, count);
      return count > 1 ? { ...survivor, function: `${survivor.function} (${count})` } : survivor;
    });
}

const key = (item: Survivor) => JSON.stringify([item.file, item.function, item.mutator, item.original, item.replacement]);
const describe = (item: Survivor) => `${item.file} ${item.function}: ${item.mutator} \`${item.original}\` → \`${item.replacement}\``;

export function parseTolerance(value: unknown): Entry[] {
  const entries = (value as { survivors?: unknown }).survivors;
  if (!Array.isArray(entries)) throw new Error('MUTATION_POLICY_INVALID: survivors must be a list');
  return entries.map((raw, index) => {
    const entry = raw as Record<string, unknown>;
    const fields = ['file', 'function', 'mutator', 'original', 'replacement', 'decision'];
    if (!fields.every(field => typeof entry[field] === 'string') || !(entry.decision as string).trim())
      throw new Error(`MUTATION_POLICY_INVALID: survivor entry ${index} needs file, function, mutator, original, replacement and the decision`);
    return entry as unknown as Entry;
  });
}

/** One entry tolerates one survivor. A survivor without an entry fails; an entry no survivor matches is obsolete and fails. */
export function matchSurvivors(survivors: readonly Survivor[], tolerated: readonly Entry[]): { rule: string; location: string }[] {
  const failures: { rule: string; location: string }[] = [];
  const entries = new Set<string>();
  for (const entry of tolerated) {
    if (entries.has(key(entry))) failures.push({ rule: 'mutation:duplicate-entry', location: describe(entry) });
    entries.add(key(entry));
  }
  const seen = new Set<string>();
  for (const survivor of survivors) {
    seen.add(key(survivor));
    if (!entries.has(key(survivor))) failures.push({ rule: 'mutation:survived', location: describe(survivor) });
  }
  for (const entry of tolerated)
    if (!seen.has(key(entry))) failures.push({ rule: 'mutation:stale-entry', location: `${describe(entry)}: killed now, remove the entry` });
  return failures.sort((a, b) => a.location.localeCompare(b.location));
}
