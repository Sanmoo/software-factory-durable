// Gate Proofs: for each quality gate, one deliberate violation in a disposable copy, the Entry Point of the gate's tier run
// over it, and the red result attributed by scripts/test-runner/proof-attribution.ts. Kept out of both Entry Points; run it with
// the pinned Node: `node scripts/test-runner/gate-proofs.ts [gate id...] [--evidence <file>]`. The evidence it writes is
// run output, not committed; docs/gate-proofs.md records each proof's row.
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { disposableCopy, restore, warm, type Copy } from './disposable.ts';
import { analyzedExactly, attribute, type Verdict } from './proof-attribution.ts';

const project = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

export interface Proof {
  id: string;
  gate: string;
  tier: 'fast' | 'ci' | 'full';
  /** Test filters of the run: a full-tier proof runs integral validation's checks, but only the tests its violation needs. */
  filters?: string[];
  /** The single deliberate violation, applied to the change branch of the copy. */
  violation: string;
  apply(copy: Copy): void;
  /** Where the gate must report it. */
  location: string;
  /** A changed-set gate's declared input: the step that analyzes it and the files, which must be exactly what it analyzed. */
  declared?: { step: string; files: string[] };
  /** A proof whose violation changes installed dependencies runs in a fresh copy of its own, not the shared warm one. */
  isolated?: boolean;
}

const append = (line: string) => (text: string) => `${text}${line}\n`;

export const proofs: Proof[] = [
  {
    id: 'types',
    gate: 'Types',
    tier: 'fast',
    location: 'src/control/rules/budget.ts',
    violation: 'pass a string where `timeoutReached` takes a number, in src/control/rules/budget.ts',
    apply: copy => copy.edit('src/control/rules/budget.ts', append("export const proofTypes = timeoutReached('1', 1);")),
  },
  {
    id: 'boundaries',
    gate: 'Context boundaries',
    tier: 'fast',
    location: 'src/records/index.ts',
    violation: 'import the non-public module src/contracts/environment.ts of another context from src/records/index.ts',
    apply: copy => copy.edit('src/records/index.ts', append("import '../contracts/environment.js';")),
  },
  {
    id: 'dependency-rule',
    gate: 'Dependency rule',
    tier: 'fast',
    location: 'src/control/rules/budget.ts',
    // A package import (an entry under its dist/), the violation class the unanchored exclusion used to hide.
    violation: 'import the yaml package (infrastructure) in the pure domain rule src/control/rules/budget.ts',
    apply: copy => copy.edit('src/control/rules/budget.ts', append("import 'yaml';")),
  },
  {
    id: 'guide-pointers',
    gate: 'Guide pointers',
    tier: 'fast',
    location: 'docs/guides/architecture.md',
    violation: 'point a link in docs/guides/architecture.md at a file that does not exist',
    apply: copy => copy.edit('docs/guides/architecture.md', append('- [Removido](../../src/control/removed.ts).')),
  },
  {
    id: 'format',
    gate: 'Format',
    tier: 'fast',
    location: 'src/control/rules/budget.ts',
    declared: { step: 'prettier', files: ['src/control/rules/budget.ts'] },
    violation: 'misindent one line of src/control/rules/budget.ts',
    apply: copy => copy.edit('src/control/rules/budget.ts', text => text.replace('\nexport function timeoutReached(', '\n   export function timeoutReached(')),
  },
  {
    id: 'lint',
    gate: 'Lint',
    tier: 'fast',
    location: 'src/control/rules/budget.ts',
    declared: { step: 'eslint', files: ['src/control/rules/budget.ts'] },
    violation: 'add an unused variable to src/control/rules/budget.ts',
    apply: copy => copy.edit('src/control/rules/budget.ts', append('function proofLint() {\n  const unused = 1;\n}\nexport const proofLintUsed = proofLint;')),
  },
  {
    id: 'lint-empty-catch',
    gate: 'Lint',
    tier: 'fast',
    location: 'src/control/rules/budget.ts',
    declared: { step: 'eslint', files: ['src/control/rules/budget.ts'] },
    violation: 'swallow a rejection with `.catch(() => {})` and no comment in src/control/rules/budget.ts',
    apply: copy => copy.edit('src/control/rules/budget.ts', append('export const proofEmptyCatch = (pending: Promise<unknown>) => pending.catch(() => {});')),
  },
  {
    id: 'lint-empty-catch-src',
    gate: 'Lint',
    tier: 'fast',
    location: 'src/workers/session-copy.ts',
    declared: { step: 'eslint', files: ['src/workers/session-copy.ts'] },
    violation: 'swallow a rejection with `.catch(() => {})` and no comment in src/workers/session-copy.ts, outside Control',
    apply: copy => copy.edit('src/workers/session-copy.ts', append('export const proofEmptyCatch = (pending: Promise<unknown>) => pending.catch(() => {});')),
  },
  {
    id: 'lint-suppression',
    gate: 'Lint',
    tier: 'fast',
    location: 'src/control/rules/budget.ts',
    violation: 'suppress no-restricted-syntax with an eslint-disable directive that has no entry in the Lint tolerance policy',
    apply: copy =>
      copy.edit(
        'src/control/rules/budget.ts',
        append(
          "export function proofSuppressed() {\n  // eslint-disable-next-line no-restricted-syntax -- Gate Proof: a suppression without an entry.\n  return import(String('proof'));\n}",
        ),
      ),
  },
  {
    id: 'secrets',
    gate: 'Secrets',
    tier: 'fast',
    location: 'docs/proof-credentials.txt',
    violation: 'add a file holding a well-formed fake AWS access key id and secret',
    apply: copy =>
      copy.write(
        'docs/proof-credentials.txt',
        `aws_access_key_id = ${'AKIA' + 'Z7QX4L2M3N5P6R7S'}\naws_secret_access_key = ${'q8Vt2LmX9pR4sN7w' + 'K1zB6yH3cJ0dF5gA2eU8iO4t'}\n`,
      ),
  },
  {
    id: 'static-metrics',
    gate: 'Static metrics',
    tier: 'fast',
    location: 'src/control/rules/budget.ts proofBranches',
    violation: 'add a function with eleven independent branches to src/control/rules/budget.ts',
    apply: copy =>
      copy.edit(
        'src/control/rules/budget.ts',
        append(
          `export function proofBranches(n: number): number {\n${Array.from({ length: 11 }, (_, i) => `  if (n === ${i}) return ${i};\n`).join('')}  return -1;\n}`,
        ),
      ),
  },
  {
    id: 'avoided-terms',
    gate: 'Avoided terms',
    tier: 'fast',
    location: 'src/control/rules/budget.ts',
    violation: 'name a Slot identifier with the avoided synonym seat in src/control/rules/budget.ts',
    apply: copy => copy.edit('src/control/rules/budget.ts', append('export const seatLimit = 1;')),
  },
  {
    id: 'commit-messages',
    // The violation is a commit, which restore() does not undo: a copy of its own keeps it out of the other proofs.
    isolated: true,
    gate: 'Commit messages',
    tier: 'ci',
    location: '"WIP: automatic Factory checkpoint"',
    violation: 'commit on the change branch with the subject of the Factory checkpoint, WIP: automatic Factory checkpoint, which has no type prefix',
    apply: copy => copy.commit('WIP: automatic Factory checkpoint'),
  },
  {
    id: 'unit-tests',
    gate: 'Unit tests',
    tier: 'fast',
    location: 'test/control/budget-rules.test.ts',
    violation: 'invert the boundary of timeoutReached (>= to >) in the domain rule src/control/rules/budget.ts',
    apply: copy => copy.edit('src/control/rules/budget.ts', text => text.replace('elapsedMs >= timeoutSeconds * 1000', 'elapsedMs > timeoutSeconds * 1000')),
  },
  {
    id: 'integration-tests',
    gate: 'Integration tests',
    tier: 'ci',
    location: 'test/entrypoints/github-admission-reads.test.ts',
    violation: "break the label mapping of the GitHub issue-tracker adapter (src/issue-tracker/index.ts reports each label's name upper-cased)",
    apply: copy =>
      copy.edit('src/issue-tracker/index.ts', text =>
        text.replace(
          'labels: issue.labels.map(label => ({ id: label.id, name: label.name })),',
          'labels: issue.labels.map(label => ({ id: label.id, name: label.name.toUpperCase() })),',
        ),
      ),
  },
  {
    id: 'e2e-tests',
    gate: 'E2E tests',
    tier: 'ci',
    location: 'features/entrega.feature:29',
    violation:
      'swap the expectation of a "Então" in features/entrega.feature: after the merge, the CLI shows the Work waiting for the check "build", not Entregue',
    apply: copy =>
      copy.edit('features/entrega.feature', text =>
        text.replace('Então a CLI mostra o Trabalho como Entregue', 'Então a CLI mostra que o Trabalho espera o check "build"'),
      ),
  },
  {
    id: 'mutation',
    gate: 'Mutation',
    tier: 'full',
    filters: ['test/control/budget-rules.test.ts'],
    location: 'src/control/rules/budget.ts timeoutReached: EqualityOperator',
    violation:
      'drop the two assertions at the exact timeout from test/control/budget-rules.test.ts, so the `>=` to `>` mutant of timeoutReached survives the unit level',
    apply: copy =>
      copy.edit('test/control/budget-rules.test.ts', text =>
        text
          .replace('  assert.equal(timeoutReached(120, 120000), true);\n', '')
          .replace("  assert.equal(classifyOverrun({ timeoutSeconds: 60, measuredMs: 60000, lowerBoundMs: null }), 'proven');\n", ''),
      ),
  },
  {
    id: 'vulnerabilities',
    isolated: true,
    gate: 'Dependency vulnerabilities',
    tier: 'ci',
    location: 'minimist',
    violation: 'lock minimist 0.0.8 (critical advisory GHSA-xvch-5gv4-984h, prototype pollution) as a dependency',
    apply: copy => {
      execFileSync('npm', ['install', '--save-exact', '--no-audit', '--no-fund', 'minimist@0.0.8'], { cwd: copy.dir, stdio: 'ignore' });
    },
  },
];

export interface Evidence {
  id: string;
  gate: string;
  tier: string;
  entryPoint: string;
  violation: string;
  exitCode: number | null;
  verdict: Verdict;
  failures: string[];
  commit: string;
  /** The report's static line: the steps that ran and, for a changed-set step, the files it analyzed ('unavailable' when absent). */
  analyzed: string;
}

function run(proof: Proof, shared: Copy): Evidence {
  const copy = proof.isolated ? disposableCopy(project, `proof-${proof.id}`) : shared;
  try {
    proof.apply(copy);
    const args = [proof.tier, ...(proof.filters ?? [])];
    const entryPoint = `scripts/test-runner/run ${args.join(' ')}`;
    const result = spawnSync(join(copy.dir, 'scripts/test-runner/run'), args, {
      cwd: copy.dir,
      encoding: 'utf8',
      env: {
        ...process.env,
        FACTORY_INTEGRAL_RECORD: join(copy.dir, '.integral-result.json'),
        FACTORY_MUTATION_INCREMENTAL: join(copy.dir, '.mutation-incremental.json'),
        VALIDATION_BASE: 'main',
      },
    });
    const report = `${result.stdout}${result.stderr}`;
    let verdict = attribute({ exitCode: result.status, report }, proof.gate, proof.location);
    const staticLine = report.split('\n').find(line => line.startsWith('static: ')) ?? '';
    if (proof.declared && verdict.proved) {
      const scope = analyzedExactly(staticLine, proof.declared.step, proof.declared.files);
      if (!scope.ok)
        verdict = {
          ...verdict,
          proved: false,
          reason: `${proof.gate} analyzed ${JSON.stringify(scope.analyzed)}, not the declared ${JSON.stringify(proof.declared.files)}`,
        };
    }
    const commit = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: project, encoding: 'utf8' }).stdout.trim();
    return {
      id: proof.id,
      gate: proof.gate,
      tier: proof.tier,
      entryPoint,
      violation: proof.violation,
      exitCode: result.status,
      verdict,
      commit,
      failures: report.split('\n').filter(line => line.startsWith('FAILURE: ')),
      analyzed: staticLine || 'unavailable',
    };
  } finally {
    // The violation is bound to its run: restored (or its copy removed) even after a failure.
    if (proof.isolated) copy.remove();
    else restore(copy);
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = process.argv.slice(2);
  const at = args.indexOf('--evidence');
  const evidencePath = at >= 0 ? args.splice(at, 2)[1] : undefined;
  const selected = args.length ? proofs.filter(proof => args.includes(proof.id)) : proofs;
  if (args.length && selected.length !== args.length) {
    console.error(`unknown proof: ${args.filter(id => !proofs.some(p => p.id === id)).join(', ')}`);
    process.exit(2);
  }
  const evidence: Evidence[] = [];
  // One warm template per run: every proof starts from the same built tree, as a working checkout would.
  const template = warm(disposableCopy(project, 'proof-template'));
  for (const proof of selected) {
    const item = run(proof, template);
    evidence.push(item);
    console.log(`${item.verdict.proved ? 'PROVED' : 'NOT PROVED'} ${item.gate} (${item.entryPoint}, exit ${item.exitCode}): ${item.verdict.reason}`);
    for (const failure of item.failures) console.log(`  ${failure}`);
  }
  template.remove();
  if (evidencePath) {
    mkdirSync(dirname(resolve(evidencePath)), { recursive: true });
    writeFileSync(evidencePath, JSON.stringify(evidence, null, 1) + '\n');
  }
  process.exitCode = evidence.every(item => item.verdict.proved) ? 0 : 1;
}
