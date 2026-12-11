// The Mutation quality gate: Stryker (pinned) mutates the pure rules, src/control/rules/** and scripts/release/rules/**, and only the
// unit level (test/levels.json) may kill a mutant. It runs on the compiled tree the unit level runs on (dist/), so a mutant is the compiled
// JavaScript of a rule; types are erased and never mutated. Every mutant the unit level does not kill is matched one by one to
// scripts/test-runner/mutation-tolerated.json (mutants.ts). Incremental: a run reuses the results of mutants whose code and
// covering tests did not change, from a file outside the tree that survives between nights (FACTORY_MUTATION_INCREMENTAL).
// Run by integral validation after a compile; `node scripts/test-runner/mutation.ts [--json]` runs it alone over the built tree.
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { detected, identifySurvivors, matchSurvivors, parseTolerance, survives, type Mutant, type Survivor } from './mutants.ts';
import { readLevels } from './steps.ts';

/** The pure rules the gate mutates; no other code is mutated. */
export const scopes = ['src/control/rules', 'scripts/release/rules'];
const policyFile = 'scripts/test-runner/mutation-tolerated.json';
const compiled = (source: string) => join('dist', source.replace(/\.ts$/, '.js'));

/** Where incremental results live between runs: next to the integral record, outside the tree. */
export const mutationIncrementalPath = (env: NodeJS.ProcessEnv) =>
  env.FACTORY_MUTATION_INCREMENTAL || join(env.XDG_STATE_HOME || join(homedir(), '.local/state'), 'software-factory/nightly-tests/mutation-incremental.json');

export async function scanMutation(root: string, env: NodeJS.ProcessEnv): Promise<{ findings: { rule: string; location: string }[]; summary: string }> {
  const tolerated = parseTolerance(JSON.parse(await readFile(join(root, policyFile), 'utf8')));
  const { unit } = await readLevels(root);
  const { Stryker } = await import('@stryker-mutator/core');
  const temporary = await mkdtemp(join(tmpdir(), 'sf-mutation-'));
  let results;
  try {
    results = await new Stryker({
      testRunner: 'tap',
      plugins: ['@stryker-mutator/tap-runner'],
      coverageAnalysis: 'perTest',
      mutate: scopes.map(scope => compiled(`${scope}/**/*.ts`)),
      tap: { testFiles: unit.map(compiled), nodeArgs: ['--experimental-test-module-mocks', '--test-reporter=tap'], forceBail: true },
      // The sandbox holds only what the unit level loads: the build (no unit test loads the Pi package: the boundaries cruise refuses it).
      ignorePatterns: ['/*', '!/dist', '!/package.json'],
      incremental: true,
      incrementalFile: mutationIncrementalPath(env),
      tempDirName: join(temporary, 'stryker'),
      reporters: ['progress-append-only'],
    }).runMutationTest();
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
  const byFile = new Map<string, Mutant[]>();
  for (const result of results) {
    const file = relative(root, result.fileName);
    byFile.set(file, [...(byFile.get(file) ?? []), result as Mutant]);
  }
  const survivors: Survivor[] = [];
  for (const [file, mutants] of byFile)
    survivors.push(...identifySurvivors(file.replace(/^dist\//, '').replace(/\.js$/, '.ts'), await readFile(join(root, file), 'utf8'), mutants));
  const killed = results.filter(result => detected(result.status)).length;
  const surviving = results.filter(result => survives(result.status)).length;
  return {
    findings: matchSurvivors(survivors, tolerated),
    summary: `mutation: ${results.length} mutants of ${scopes.map(scope => `${scope}/`).join(' and ')}, ${killed} killed by the unit level, ${surviving} not (${tolerated.length} tolerated entries)`,
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const result = await scanMutation(process.cwd(), process.env).catch((error: Error) => ({
    findings: [{ rule: 'mutation-unavailable', location: error.message.split('\n')[0]! }],
    summary: 'mutation not measured',
  }));
  if (process.argv.includes('--json')) console.log(JSON.stringify(result));
  else {
    console.log(result.summary);
    for (const finding of result.findings) console.log(`${finding.rule}: ${finding.location}`);
  }
  process.exitCode = result.findings.length ? 1 : 0;
}
