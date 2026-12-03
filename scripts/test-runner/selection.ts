// Selection policy of the full Entry Point: which checks run, over which scope, in each mode.
// Pure functions of the policy, the change, the dependency graph and the test list, so equivalent changes under the
// same policy select the same checks over the same scopes. Runs under Node type stripping: erasable syntax only.
import { createHash } from 'node:crypto';

export type Mode = 'change' | 'integral';
export type Scope = 'whole' | 'affected-tests' | 'changed';
export interface Check {
  id: string;
  gate: string;
  tier: 'fast' | 'full';
  appliesTo: string[];
  scope: Scope;
  cadence: 'change' | 'periodic';
  costSeconds: number;
  cron?: string;
  protectionBetweenRuns?: string;
  residualRisk?: string;
  /** The quality gate a finding belongs to, by the reporting rule's name prefix; `gate` otherwise. */
  gateByRule?: Record<string, string>;
  /** Under integral validation this check is not run separately: the named periodic check runs its whole input. */
  coveredBy?: string;
  /** An affected-tests check bound to one test level (test/levels.json). */
  level?: Level;
  /**
   * A periodic check over a family of test files, its appliesTo (declared, never inferred). Validation by change runs the family only
   * when the change touches the import closure of these roots or of the family's own test modules; integral validation records the
   * family's outcome in the integral pass under this check.
   */
  familyRoots?: string[];
  /** The canonical changes a periodic check estimates validation by change for each night, against `limitSeconds` (cost-sentinel.ts). */
  canonicalChanges?: { name: string; files: string[] }[];
  limitSeconds?: number;
}
/** The test level of a file: unit when test/levels.json declares it, integration otherwise. */
export type Level = 'unit' | 'integration';
export interface Policy {
  version: number;
  budgetSeconds: number;
  base: string;
  core: string[];
  sharedConfiguration: string[];
  documentation: string[];
  /** Scenario files (Gherkin) no module imports: the checks whose appliesTo names them run on their change, without widening it. */
  scenarios?: string[];
  checks: Check[];
  policyVersion: string;
  raw: unknown;
}
/** Files changed relative to the base, or why the change set cannot be established. */
export type Change = { files: string[]; deleted: string[]; widened?: undefined } | { widened: string; files?: undefined; deleted?: undefined };
/** Module → the modules it imports; `unresolved` holds modules with an import the graph cannot place. */
export interface Graph {
  edges: ReadonlyMap<string, readonly string[]>;
  unresolved: readonly string[];
}
export interface IntegralRecord {
  policyVersion: string;
  commit: string;
  finishedAt: string;
  checks: Record<string, 'passed' | 'failed' | 'not run'>;
}
export interface LastIntegral {
  outcome: 'passed' | 'failed' | 'not run' | 'not recorded';
  at?: string;
  commit?: string;
  policyVersion?: string;
}
export type Entry =
  | { check: Check; decision: 'run'; scope: 'whole' | 'affected' | 'changed'; files: string[] }
  | { check: Check; decision: 'not-applicable'; reason?: string }
  | { check: Check; decision: 'periodic'; last: LastIntegral; blocking: boolean }
  | { check: Check; decision: 'covered'; by: string };
/** Why a composition test was selected: the entrypoint whose closure holds a changed file (`unresolved`: any source). */
export interface CompositionDecision {
  test: string;
  entrypoints: string[] | 'unresolved';
  trigger?: { entrypoint: string; file: string };
}
export interface ValidationPlan {
  mode: Mode;
  policyVersion: string;
  widened: string | undefined;
  affected: string[] | undefined;
  entries: Entry[];
  /** Validation by change with a reduced selection: each composition test and why it was selected or not. */
  composition?: CompositionDecision[];
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const strings = (value: unknown) => Array.isArray(value) && value.every(item => typeof item === 'string');
const topKeys = new Set(['$comment', 'version', 'budgetSeconds', 'base', 'core', 'sharedConfiguration', 'documentation', 'scenarios', 'checks']);
const checkKeys = new Set([
  'id',
  'gate',
  'tier',
  'appliesTo',
  'scope',
  'cadence',
  'costSeconds',
  'cron',
  'protectionBetweenRuns',
  'residualRisk',
  'gateByRule',
  'coveredBy',
  'level',
  'familyRoots',
  'canonicalChanges',
  'limitSeconds',
  '$comment',
]);

export function parsePolicy(value: unknown, text: string): Policy {
  const problems: string[] = [];
  if (!isRecord(value)) throw new Error('POLICY_INVALID: scripts/test-runner/policy.json\n  must be an object');
  for (const key of Object.keys(value)) if (!topKeys.has(key)) problems.push(`unknown top-level key "${key}"`);
  if (!Number.isInteger(value.version)) problems.push('version must be an integer');
  if (typeof value.budgetSeconds !== 'number' || value.budgetSeconds <= 0) problems.push('budgetSeconds must be positive');
  if (typeof value.base !== 'string' || !value.base) problems.push('base must name a branch');
  for (const key of ['core', 'sharedConfiguration', 'documentation'] as const) if (!strings(value[key])) problems.push(`${key} must be a list of globs`);
  if (value.scenarios !== undefined && !strings(value.scenarios)) problems.push('scenarios must be a list of globs');
  const ids = new Set<string>();
  if (!Array.isArray(value.checks) || !value.checks.length) problems.push('checks must be a non-empty list');
  else
    for (const raw of value.checks as unknown[]) {
      if (!isRecord(raw) || typeof raw.id !== 'string') {
        problems.push('every check needs an id');
        continue;
      }
      const at = (message: string) => problems.push(`${raw.id as string}: ${message}`);
      if (ids.has(raw.id)) at('duplicate id');
      ids.add(raw.id);
      for (const key of Object.keys(raw)) if (!checkKeys.has(key)) at(`unknown key "${key}"`);
      if (typeof raw.gate !== 'string' || !raw.gate) at('needs gate');
      if (raw.tier !== 'fast' && raw.tier !== 'full') at('tier must be fast or full');
      if (!strings(raw.appliesTo) || !(raw.appliesTo as string[]).length) at('needs appliesTo globs');
      if (!['whole', 'affected-tests', 'changed'].includes(raw.scope as string)) at('scope must be whole, affected-tests or changed');
      if (raw.cadence !== 'change' && raw.cadence !== 'periodic') at('cadence must be change or periodic');
      if (typeof raw.costSeconds !== 'number' || raw.costSeconds < 0) at('needs costSeconds');
      if (raw.cadence === 'periodic' && [raw.cron, raw.protectionBetweenRuns, raw.residualRisk].some(item => typeof item !== 'string' || !item))
        at('a periodic check needs cron, protectionBetweenRuns and residualRisk');
      if ('familyRoots' in raw && (raw.cadence !== 'periodic' || !strings(raw.familyRoots) || !(raw.familyRoots as string[]).length))
        at('familyRoots belong to a periodic check and name its roots');
      if ('canonicalChanges' in raw) {
        if (raw.cadence !== 'periodic') at('canonicalChanges belong to a periodic check');
        if (typeof raw.limitSeconds !== 'number' || raw.limitSeconds <= 0) at('canonicalChanges need a positive limitSeconds');
        if (
          !Array.isArray(raw.canonicalChanges) ||
          !raw.canonicalChanges.length ||
          !raw.canonicalChanges.every(
            item => isRecord(item) && typeof item.name === 'string' && item.name && strings(item.files) && (item.files as string[]).length,
          )
        )
          at('every canonical change needs a name and the files it changes');
      }
      if ('level' in raw && raw.level !== 'unit' && raw.level !== 'integration') at('level must be unit or integration');
      if ('gateByRule' in raw && (!isRecord(raw.gateByRule) || !Object.values(raw.gateByRule).every(item => typeof item === 'string')))
        at('gateByRule maps rule prefixes to gates');
    }
  if (Array.isArray(value.checks))
    for (const raw of value.checks as Record<string, unknown>[])
      if (
        isRecord(raw) &&
        'coveredBy' in raw &&
        !(value.checks as Record<string, unknown>[]).some(other => other.id === raw.coveredBy && other.cadence === 'periodic')
      )
        problems.push(`${String(raw.id)}: coveredBy must name a periodic check`);
  if (problems.length) throw new Error(`POLICY_INVALID: scripts/test-runner/policy.json\n  ${problems.join('\n  ')}`);
  const version = `${String(value.version)}+sha256:${createHash('sha256').update(text).digest('hex').slice(0, 12)}`;
  return { ...(value as unknown as Policy), policyVersion: version, raw: value };
}

/** A policy glob (`**`, `*`) as an anchored regular expression. */
export function globToRegExp(glob: string): RegExp {
  let pattern = '',
    braced = false;
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (c === '{' || c === '}' || (c === ',' && braced)) {
      if (c !== ',') braced = c === '{';
      pattern += c === '{' ? '(?:' : c === '}' ? ')' : '|';
    } else if (c === '*' && glob[i + 1] === '*') {
      const slash = glob[i + 2] === '/';
      pattern += slash ? '(?:.*/)?' : '.*';
      i += slash ? 2 : 1;
    } else if (c === '*') pattern += '[^/]*';
    else pattern += /[.+?^${}()|[\]\\]/.test(c) ? `\\${c}` : c;
  }
  return new RegExp(`^${pattern}$`);
}

export const matchesAny = (file: string, globs: readonly string[]) => globs.some(glob => globToRegExp(glob).test(file));

/** Files that depend on any of `files`, transitively, from a module → imports map. */
export function dependents(files: readonly string[], edges: ReadonlyMap<string, readonly string[]>): string[] {
  const reverse = new Map<string, Set<string>>();
  for (const [module, imports] of edges)
    for (const target of imports) {
      if (!reverse.has(target)) reverse.set(target, new Set());
      reverse.get(target)!.add(module);
    }
  const seen = new Set(files),
    queue = [...files];
  for (let next = queue.shift(); next !== undefined; next = queue.shift())
    for (const parent of reverse.get(next) ?? [])
      if (!seen.has(parent)) {
        seen.add(parent);
        queue.push(parent);
      }
  return [...seen].filter(file => !files.includes(file)).sort();
}

/** Files `files` import, transitively, themselves included. */
function closure(files: readonly string[], edges: ReadonlyMap<string, readonly string[]>, within: (file: string) => boolean = () => true): string[] {
  const seen = new Set(files),
    queue = [...files];
  for (let next = queue.shift(); next !== undefined; next = queue.shift())
    for (const target of edges.get(next) ?? [])
      if (!seen.has(target) && within(target)) {
        seen.add(target);
        queue.push(target);
      }
  return [...seen];
}

/** What a test runs as a process: entrypoints it executes, whether a mention cannot be resolved, entrypoint sources it reads as data. */
export interface Composition {
  entrypoints: string[];
  unresolved: boolean;
  reads: string[];
}

const importSpecifier = /\b(?:from|import)\s*\(?\s*(['"`])(?:(?!\1).)*\1/g;

/**
 * The test modules (under test/) each test source names by a compiled path outside an import, which it runs as a process: an edge
 * the import graph cannot see. A path resolves to the one source it ends with; a path that fits none or several is no test module.
 */
export function executedModules(sources: ReadonlyMap<string, string>): Map<string, string[]> {
  const modules = [...sources.keys()];
  const runs = new Map<string, string[]>();
  for (const [file, text] of sources) {
    const found = new Set<string>();
    for (const [, path, extension] of text.replace(importSpecifier, '').matchAll(/([\w.-]+(?:\/[\w.-]+)*)\.(m?js)\b/g)) {
      const tail = `${path!.replace(/^(?:\.{1,2}\/)*(?:dist\/)?/, '')}.${extension === 'js' ? 'ts' : 'mjs'}`;
      const matches = modules.filter(module => module === tail || module.endsWith(`/${tail}`));
      if (matches.length === 1 && matches[0] !== file) found.add(matches[0]!);
    }
    if (found.size) runs.set(file, [...found].sort());
  }
  return runs;
}

/** The import graph plus the test modules each test source runs as a process. */
export function withExecutedModules(edges: ReadonlyMap<string, readonly string[]>, sources: ReadonlyMap<string, string>): Map<string, string[]> {
  const result = new Map([...edges].map(([module, imports]) => [module, [...imports]]));
  for (const [file, runs] of executedModules(sources)) result.set(file, [...new Set([...(result.get(file) ?? []), ...runs])].sort());
  return result;
}

/**
 * Scans a test and the local modules it imports or runs (not src/) for the entrypoints it runs. Import specifiers are loading, not
 * running, and are left out (the graph already sees them); a compiled path (`.js`) is run, a source path (`.ts`) is read as data.
 * `edges` is the import graph with the executed test modules (withExecutedModules).
 */
export function classifyComposition(test: string, sources: ReadonlyMap<string, string>, edges: ReadonlyMap<string, readonly string[]>): Composition {
  const found: Composition = { entrypoints: [], unresolved: false, reads: [] };
  for (const file of closure([test], edges, target => sources.has(target))) {
    const text = (sources.get(file) ?? '').replace(importSpecifier, '');
    for (const mention of text.matchAll(/src\/entrypoints(?:\/([\w/.-]*?)\.(js|ts)\b)?/g)) {
      const module = `src/entrypoints/${mention[1]}.ts`;
      if (mention[1] === undefined || !edges.has(module)) found.unresolved = true;
      else (mention[2] === 'js' ? found.entrypoints : found.reads).push(module);
    }
  }
  return { entrypoints: [...new Set(found.entrypoints)].sort(), unresolved: found.unresolved, reads: [...new Set(found.reads)].sort() };
}

/** The composition tests among `tests` the change selects, each with why it was selected or not. */
function compositionDecisions(
  tests: readonly string[],
  files: readonly string[],
  edges: ReadonlyMap<string, readonly string[]>,
  sources: ReadonlyMap<string, string>,
): { selected: string[]; decisions: CompositionDecision[] } {
  const selected: string[] = [],
    decisions: CompositionDecision[] = [];
  for (const test of tests) {
    const found = classifyComposition(test, sources, edges);
    if (found.reads.some(file => files.includes(file))) selected.push(test);
    if (!found.unresolved && !found.entrypoints.length) continue;
    const triggers = found.unresolved
      ? files.filter(file => file.startsWith('src/')).map(file => ({ entrypoint: 'unresolved', file }))
      : found.entrypoints.flatMap(entrypoint =>
          closure([entrypoint], edges)
            .filter(file => files.includes(file))
            .map(file => ({ entrypoint, file })),
        );
    const decision: CompositionDecision = { test, entrypoints: found.unresolved ? 'unresolved' : found.entrypoints };
    const [trigger] = triggers;
    if (trigger) {
      decision.trigger = trigger;
      selected.push(test);
    }
    decisions.push(decision);
  }
  return { selected, decisions };
}

const code = /\.(?:[cm]?[jt]s|[jt]sx)$/;
const inGraphRoots = (file: string) => /^(src|test|scripts)\//.test(file);

/** Why the change's impact cannot be reduced, or undefined when it can. */
export function wideningReason(change: Change, policy: Policy, graph: Graph | undefined): string | undefined {
  if (change.widened !== undefined) return `impact unknown: ${change.widened}`;
  // Documentation wins: a .md under scripts/ documents the runner, it does not configure it.
  const shared = change.files.filter(file => matchesAny(file, policy.sharedConfiguration) && !matchesAny(file, policy.documentation));
  if (shared.length) return `shared configuration changed: ${shared.join(', ')}`;
  const placeable = change.files.filter(file => !matchesAny(file, policy.documentation) && !matchesAny(file, policy.scenarios ?? []));
  if (!placeable.length) return undefined;
  if (graph === undefined) return 'impact unknown: the dependency graph could not be built';
  const unresolved = placeable.filter(file => graph.unresolved.includes(file));
  if (unresolved.length) return `impact unknown: the graph cannot place an import in ${unresolved.join(', ')}`;
  const deleted = placeable.filter(file => code.test(file) && inGraphRoots(file) && change.deleted.includes(file));
  if (deleted.length) return `impact unknown: deleted modules have no place in the graph: ${deleted.join(', ')}`;
  const unplaced = placeable.filter(file => !change.deleted.includes(file) && !(code.test(file) && graph.edges.has(file)));
  if (unplaced.length) return `impact unknown: the graph cannot place ${unplaced.join(', ')}`;
  return undefined;
}

/**
 * The files a check of scope `changed` analyzes by change: the changed files that still exist and that it applies to; `whole` when
 * the change widens validation to everything before the graph is read (an unknown change set or shared configuration).
 */
export function changedScope(check: Check, policy: Policy, change: Change): string[] | 'whole' {
  if (change.widened !== undefined || change.files.some(file => matchesAny(file, policy.sharedConfiguration))) return 'whole';
  return change.files.filter(file => !change.deleted.includes(file) && matchesAny(file, check.appliesTo)).sort();
}

function lastIntegral(check: Check, integral: IntegralRecord | undefined): LastIntegral {
  const outcome = integral?.checks[check.id];
  if (integral === undefined || outcome === undefined) return { outcome: 'not recorded' };
  return { outcome, at: integral.finishedAt, commit: integral.commit, policyVersion: integral.policyVersion };
}

/** The plan of one mode. `tests` are the test files that exist in the tree; a level-bound check selects among its level's. */
export function planValidation(
  mode: Mode,
  policy: Policy,
  change: Change,
  graph: Graph | undefined,
  tests: readonly string[],
  integral: IntegralRecord | undefined,
  levelOf: (file: string) => Level = () => 'integration',
  sources: ReadonlyMap<string, string> = new Map(),
): ValidationPlan {
  const allTests = [...tests].sort();
  const testsOf = (check: Check) => (check.level ? allTests.filter(file => levelOf(file) === check.level) : allTests);
  if (mode === 'integral')
    return {
      mode,
      policyVersion: policy.policyVersion,
      widened: 'integral validation runs every check over its whole input',
      affected: undefined,
      entries: policy.checks.map((check): Entry =>
        check.coveredBy
          ? { check, decision: 'covered', by: check.coveredBy }
          : { check, decision: 'run', scope: 'whole', files: check.scope === 'affected-tests' ? testsOf(check) : [] },
      ),
    };
  const widened = wideningReason(change, policy, graph);
  const files = change.files ?? [];
  let affected: string[] | undefined, reached: string[] | undefined, composition: CompositionDecision[] | undefined;
  const scenarioFamilies = new Set<string>();
  if (widened === undefined) {
    const edges = withExecutedModules(graph?.edges ?? new Map(), sources);
    const set = new Set([...files, ...dependents(files, edges)]);
    // The graph cannot see a test that runs an entrypoint as a process: it depends on the closure of that entrypoint.
    const runtime = compositionDecisions(allTests, files, edges, sources);
    for (const test of runtime.selected) set.add(test);
    // A family runs whole when the change touches its roots' closure or its own test modules, and is left to its periodic check otherwise.
    const deferred = new Set<string>();
    for (const check of policy.checks) {
      if (!check.familyRoots) continue;
      const family = allTests.filter(test => matchesAny(test, check.appliesTo));
      // The family's members are declared by path: test files, or scenarios and the step modules that run them.
      const triggers = [...closure(check.familyRoots, edges), ...closure(check.appliesTo, edges, file => !file.startsWith('src/'))];
      const triggered = triggers.some(file => files.includes(file));
      for (const test of family) (triggered ? set : deferred).add(test);
      // A family of scenarios has no test file to run in the lanes: its own check runs it.
      if (triggered && !family.length) scenarioFamilies.add(check.id);
    }
    reached = [...set].sort();
    composition = runtime.decisions.filter(decision => !deferred.has(decision.test));
    affected = reached.filter(file => !deferred.has(file));
  }
  const deleted = change.deleted ?? [];
  // A documentation file is input only to a check that applies to every file or names it (Guide pointers, Secrets, Avoided terms).
  const reads = (check: Check, file: string) =>
    matchesAny(file, policy.documentation) ? check.appliesTo.some(glob => glob === '**' || glob === file) : matchesAny(file, check.appliesTo);
  const entries = policy.checks.map((check): Entry => {
    // A widened change runs every test, a family of test files included; a family of scenarios runs with them.
    const scenarioFamily = check.familyRoots && !allTests.some(test => matchesAny(test, check.appliesTo));
    if (scenarioFamilies.has(check.id) || (scenarioFamily && widened !== undefined)) return { check, decision: 'run', scope: 'whole', files: [] };
    if (check.cadence === 'periodic') {
      const last = lastIntegral(check, integral);
      const inScope = reached === undefined || reached.some(file => reads(check, file));
      return { check, decision: 'periodic', last, blocking: last.outcome === 'failed' && inScope };
    }
    if (check.scope === 'changed') {
      const scoped = changedScope(check, policy, change);
      if (scoped === 'whole') return { check, decision: 'run', scope: 'whole', files: [] };
      return scoped.length
        ? { check, decision: 'run', scope: 'changed', files: scoped }
        : { check, decision: 'not-applicable', reason: 'no changed file it applies to' };
    }
    if (affected === undefined) return { check, decision: 'run', scope: 'whole', files: check.scope === 'affected-tests' ? testsOf(check) : [] };
    if (!affected.some(file => reads(check, file))) return { check, decision: 'not-applicable' };
    if (check.scope === 'affected-tests') {
      const own = testsOf(check);
      const selected = affected.filter(file => own.includes(file) && !deleted.includes(file));
      return selected.length ? { check, decision: 'run', scope: 'affected', files: selected } : { check, decision: 'not-applicable' };
    }
    return { check, decision: 'run', scope: 'whole', files: [] };
  });
  return { mode, policyVersion: policy.policyVersion, widened, affected, entries, ...(composition ? { composition } : {}) };
}

/** The quality gate a finding of `rule` reported by `check` belongs to. */
export function gateOf(check: Check, rule: string): string {
  const prefix = Object.keys(check.gateByRule ?? {})
    .filter(key => rule === key || rule.startsWith(key))
    .sort((a, b) => b.length - a.length)[0];
  return prefix === undefined ? check.gate : check.gateByRule![prefix]!;
}

/** Estimated seconds of the checks the plan runs; an affected-tests check costs its share of its level's tests. */
export function estimatedSeconds(plan: ValidationPlan, tests: readonly string[], levelOf: (file: string) => Level = () => 'integration'): number {
  return plan.entries.reduce((sum, entry) => {
    if (entry.decision !== 'run') return sum;
    const pool = entry.check.level ? tests.filter(file => levelOf(file) === entry.check.level).length : tests.length;
    if (entry.check.scope === 'affected-tests') return sum + (pool > 0 ? (entry.check.costSeconds * entry.files.length) / pool : 0);
    return sum + entry.check.costSeconds;
  }, 0);
}
