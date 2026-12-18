// Selection policy of the full Entry Point: which checks run, over which scope, in each mode.
// Pure functions of the policy, the change, the dependency graph and the test list, so equivalent changes under the
// same policy select the same checks over the same scopes. Runs under Node type stripping: erasable syntax only.
import { createHash } from 'node:crypto';

export type Mode = 'change' | 'integral';
/** `branch`: the commits of the branch, whatever files they change; validation by change always runs it over its whole input. */
export type Scope = 'whole' | 'affected-tests' | 'changed' | 'branch';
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
   * A periodic check over a family of test files or scenarios, its appliesTo (declared, never inferred), that only integral validation
   * runs (it records the outcome of the family's files in the integral pass under this check). Validation by change never runs it: a
   * change that touches the import closure of these roots or of the family's own modules is blocked by a failed integral outcome.
   */
  familyRoots?: string[];
  /**
   * The canonical changes a periodic check estimates validation by change for each night, each against its own `limitSeconds`
   * (cost-sentinel.ts); one over its limit fails the check only when `judged`.
   */
  canonicalChanges?: { name: string; files: string[]; limitSeconds: number; judged: boolean }[];
  /** The nightly seconds a test file validation by change can select may cost; one over it fails this periodic check (cost-sentinel.ts). */
  fileLimitSeconds?: number;
}
export interface ConfigurationScope {
  name: string;
  files: string[];
  checks: string[];
  /** Globs of the tests it selects, or `changed-entries`: the tests whose entries in its one test list differ from the base's. */
  tests: string[] | 'changed-entries';
}
/** The test level of a file: unit when test/levels.json declares it, integration otherwise. */
export type Level = 'unit' | 'integration';
export interface Policy {
  version: number;
  budgetSeconds: number;
  base: string;
  core: string[];
  sharedConfiguration: string[];
  /** Configuration whose reach is declared: a change to it runs these checks over their whole input and selects these tests, without widening. */
  scopedConfiguration?: ConfigurationScope[];
  documentation: string[];
  /** Scenario files (Gherkin) no module imports: the checks whose appliesTo names them run on their change, without widening it. */
  scenarios?: string[];
  checks: Check[];
  policyVersion: string;
  raw: unknown;
}
/** Files changed relative to the base, or why the change set cannot be established. */
export type Change =
  | {
      files: string[];
      deleted: string[];
      /** Each changed test list a changed-entries scope compares: its text at the base and in the change (none when deleted). */
      lists?: Record<string, { base: string; work?: string }>;
      widened?: undefined;
    }
  | { widened: string; files?: undefined; deleted?: undefined; lists?: undefined };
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
/**
 * Why a composition test was selected: a changed file under src/entrypoints/ in the closure of an entrypoint it runs (`root`), any
 * changed source when it runs an entrypoint it cannot resolve (`unresolved`), or a change to the test or a test module it imports or
 * runs (`own-test`). When not selected, the changed file it was left to integral validation for: in the closure of an entrypoint it
 * runs, outside src/entrypoints/ (`root-closure`), or in its own import closure (`imports`).
 */
export type CompositionTrigger = { reason: 'root'; entrypoint: string; file: string } | { reason: 'unresolved' | 'own-test'; file: string };
export type CompositionDeferral = { reason: 'root-closure'; entrypoint: string; file: string } | { reason: 'imports'; file: string };
export interface CompositionDecision {
  test: string;
  entrypoints: string[] | 'unresolved';
  trigger?: CompositionTrigger;
  deferred?: CompositionDeferral;
  /** When its own test code changed: its cases that run no root (casesWithoutRoot), a warning that never fails. */
  casesWithoutRoot?: string[];
}
export interface ValidationPlan {
  mode: Mode;
  policyVersion: string;
  widened: string | undefined;
  affected: string[] | undefined;
  /**
   * The test files the change edits itself (added or modified, never deleted): validation by change runs a full-tier one instead of
   * leaving it to the nightly. Empty under integral validation and with widening, which runs no full-tier file.
   */
  editedTests?: string[];
  /** Validation by change that does not widen: each configuration scope the change selected, with its changed files. */
  configuration?: { name: string; files: string[] }[];
  entries: Entry[];
  /** Validation by change with a reduced selection: each composition test and why it was selected or not. */
  composition?: CompositionDecision[];
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const strings = (value: unknown) => Array.isArray(value) && value.every(item => typeof item === 'string');
const topKeys = new Set([
  '$comment',
  'version',
  'budgetSeconds',
  'base',
  'core',
  'sharedConfiguration',
  'scopedConfiguration',
  'documentation',
  'scenarios',
  'checks',
]);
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
  'fileLimitSeconds',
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
      if (!['whole', 'affected-tests', 'changed', 'branch'].includes(raw.scope as string)) at('scope must be whole, affected-tests, changed or branch');
      if (raw.cadence !== 'change' && raw.cadence !== 'periodic') at('cadence must be change or periodic');
      if (typeof raw.costSeconds !== 'number' || raw.costSeconds < 0) at('needs costSeconds');
      if (raw.cadence === 'periodic' && [raw.cron, raw.protectionBetweenRuns, raw.residualRisk].some(item => typeof item !== 'string' || !item))
        at('a periodic check needs cron, protectionBetweenRuns and residualRisk');
      if ('familyRoots' in raw && (raw.cadence !== 'periodic' || !strings(raw.familyRoots) || !(raw.familyRoots as string[]).length))
        at('familyRoots belong to a periodic check and name its roots');
      if ('canonicalChanges' in raw) {
        if (raw.cadence !== 'periodic') at('canonicalChanges belong to a periodic check');
        if (
          !Array.isArray(raw.canonicalChanges) ||
          !raw.canonicalChanges.length ||
          !raw.canonicalChanges.every(
            item =>
              isRecord(item) &&
              typeof item.name === 'string' &&
              item.name &&
              strings(item.files) &&
              (item.files as string[]).length &&
              typeof item.limitSeconds === 'number' &&
              item.limitSeconds > 0 &&
              typeof item.judged === 'boolean',
          )
        )
          at('every canonical change needs a name, the files it changes, a positive limitSeconds and whether it is judged');
      }
      if ('fileLimitSeconds' in raw && (raw.cadence !== 'periodic' || typeof raw.fileLimitSeconds !== 'number' || raw.fileLimitSeconds <= 0))
        at('fileLimitSeconds belongs to a periodic check and is positive');
      if ('level' in raw && raw.level !== 'unit' && raw.level !== 'integration') at('level must be unit or integration');
      if ('gateByRule' in raw && (!isRecord(raw.gateByRule) || !Object.values(raw.gateByRule).every(item => typeof item === 'string')))
        at('gateByRule maps rule prefixes to gates');
    }
  const rawChecks = Array.isArray(value.checks) ? (value.checks as unknown[]).filter(isRecord) : [];
  if (value.scopedConfiguration !== undefined && !Array.isArray(value.scopedConfiguration)) problems.push('scopedConfiguration must be a list');
  for (const raw of Array.isArray(value.scopedConfiguration) ? (value.scopedConfiguration as unknown[]) : []) {
    if (
      !isRecord(raw) ||
      typeof raw.name !== 'string' ||
      !raw.name ||
      !strings(raw.files) ||
      !(raw.files as string[]).length ||
      !strings(raw.checks) ||
      !(strings(raw.tests) || raw.tests === 'changed-entries')
    ) {
      problems.push('every configuration scope needs a name, its files, and the checks and tests it selects');
      continue;
    }
    const files = raw.files as string[];
    if (raw.tests === 'changed-entries' && (files.length !== 1 || !(files[0]! in testLists)))
      problems.push(`scopedConfiguration ${raw.name}: changed-entries needs exactly one test list in files (${Object.keys(testLists).join(', ')})`);
    for (const id of raw.checks as string[]) {
      const check = rawChecks.find(item => item.id === id);
      if (check === undefined) problems.push(`scopedConfiguration ${raw.name}: unknown check "${id}"`);
      // planValidation runs a scope's checks only when they run by change over their whole input.
      else if (check.cadence === 'periodic' || check.scope === 'affected-tests')
        problems.push(`scopedConfiguration ${raw.name}: check "${id}" is periodic or affected-tests; a scope selects tests through its tests`);
    }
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

/** The entries of each test list by test path, as comparable text; undefined when the text is not a list of that shape. */
const testLists: Record<string, (value: unknown) => Map<string, string> | undefined> = {
  'test/tiers.json': value =>
    isRecord(value) && isRecord(value.files) ? new Map(Object.entries(value.files).map(([file, entry]) => [file, JSON.stringify(entry)])) : undefined,
  'test/levels.json': value => (isRecord(value) && strings(value.unit) ? new Map((value.unit as string[]).map(file => [file, 'unit'])) : undefined),
};

/** The test lists whose base the change set reads: the files of the changed-entries scopes. */
export const comparedLists = (policy: Policy) => (policy.scopedConfiguration ?? []).flatMap(scope => (scope.tests === 'changed-entries' ? scope.files : []));

function entries(list: string, text: string | undefined): Map<string, string> | undefined {
  if (text === undefined) return new Map();
  try {
    return testLists[list]?.(JSON.parse(text));
  } catch {
    return undefined;
  }
}

/** The tests whose entries in `list` were added, removed or changed; undefined when either side cannot be read. */
function changedEntries(list: string, change: Change): string[] | undefined {
  const texts = change.lists?.[list];
  const base = texts && entries(list, texts.base),
    work = texts && entries(list, texts.work);
  if (!base || !work) return undefined;
  return [...new Set([...base.keys(), ...work.keys()])].filter(file => base.get(file) !== work.get(file));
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

/** The test and the local modules (in `sources`, not src/) it imports or runs, transitively. */
const localClosure = (test: string, sources: ReadonlyMap<string, string>, edges: ReadonlyMap<string, readonly string[]>) =>
  closure([test], edges, target => sources.has(target));

/** What a test runs as a process: entrypoints it executes, whether a mention cannot be resolved, entrypoint sources it reads as data. */
export interface Composition {
  entrypoints: string[];
  unresolved: boolean;
  reads: string[];
}

// Not a flag such as `'--import', hooks, cli, '...'`, whose quotes hold no specifier.
const importSpecifier = /(?<!-)\b(?:from|import)\s*\(?\s*(['"`])(?:(?!\1).)*\1/g;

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
export function classifyComposition(
  test: string,
  sources: ReadonlyMap<string, string>,
  edges: ReadonlyMap<string, readonly string[]>,
  local = localClosure(test, sources, edges),
): Composition {
  const found: Composition = { entrypoints: [], unresolved: false, reads: [] };
  for (const file of local) {
    const text = (sources.get(file) ?? '').replace(importSpecifier, '');
    for (const mention of text.matchAll(/src\/entrypoints(?:\/([\w/.-]*?)\.(js|ts)\b)?/g)) {
      const module = `src/entrypoints/${mention[1]}.ts`;
      if (mention[1] === undefined || !edges.has(module)) found.unresolved = true;
      else (mention[2] === 'js' ? found.entrypoints : found.reads).push(module);
    }
  }
  return { entrypoints: [...new Set(found.entrypoints)].sort(), unresolved: found.unresolved, reads: [...new Set(found.reads)].sort() };
}

/** What a test reads of src/ as data: the source files it names by path, and whether it walks the whole source tree. */
export interface SourceReads {
  files: string[];
  tree: boolean;
}

// A source path a text names outside an import specifier: `src/<path>.ts`, itself or relative (`./`, `../`), never under another root.
const sourcePath = /(?<![\w/.-])(?:\.{1,2}\/)*(src\/[\w/.-]+\.ts)\b/g;
// The src directory itself as a path of its own (`'src'`, `'./src/'`), not a segment of a path under another root (`join(root, 'src')`).
const sourceTree = /(?<!,\s*)(['"`])(?:\.\/)?src\/?\1(?!\s*,)/;
const walksDirectory = /\b(?:readdir|readdirSync|opendir|opendirSync|glob|globSync)\b/;

/**
 * Scans a test and the local modules it imports or runs (not src/) for the source it reads as data, which the import graph cannot
 * see: a src/**\/*.ts path named outside an import specifier, or a walk of the src directory (a directory read of the path `src`).
 * A heuristic of the text, as classifyComposition is: a path in a comment or a fixture string counts too, at the cost of a test more.
 */
export function sourceReads(
  test: string,
  sources: ReadonlyMap<string, string>,
  edges: ReadonlyMap<string, readonly string[]>,
  local = localClosure(test, sources, edges),
): SourceReads {
  const files = new Set<string>();
  let tree = false;
  for (const file of local) {
    const text = (sources.get(file) ?? '').replace(importSpecifier, '');
    for (const [, path] of text.matchAll(sourcePath)) files.add(path!);
    if (sourceTree.test(text) && walksDirectory.test(text)) tree = true;
  }
  return { files: [...files].sort(), tree };
}

/** The tests among `tests` that read a changed source as data: by its path, or by walking the src tree any changed source is in. */
function sourceReaders(
  tests: readonly string[],
  files: readonly string[],
  edges: ReadonlyMap<string, readonly string[]>,
  sources: ReadonlyMap<string, string>,
): string[] {
  const changed = files.filter(file => matchesAny(file, ['src/**/*.ts']));
  if (!changed.length) return [];
  return tests.filter(test => {
    const reads = sourceReads(test, sources, edges);
    return reads.tree || reads.files.some(file => changed.includes(file));
  });
}

const runsRoot = /src\/entrypoints(?:\/[\w/.-]*?\.js\b|(?!\/[\w/.-]*?\.ts\b))/;
const indent = (line: string) => line.length - line.trimStart().length;
/**
 * The last line of the statement opened at `start` (prettier's layout): the closing bracket at its indentation, or the line before the
 * next one that is not indented past it; `start` when it closes itself.
 */
function block(lines: readonly string[], start: number): number {
  if (/[;,]\s*$/.test(lines[start]!)) return start;
  let last = start;
  for (let end = start + 1; end < lines.length; end++) {
    const line = lines[end]!;
    if (!line.trim()) continue;
    if (indent(line) <= indent(lines[start]!)) {
      if (/^\s*[})\]][})\];,]*\s*$/.test(line)) return end;
      if (!/^\s*[})\]]/.test(line)) return last;
    }
    last = end;
  }
  return last;
}

interface Statement {
  name: string;
  text: string;
}

/** The cases and hooks of `test`, and the declarations of every file in its local closure, each with the text of its statement. */
function statements(test: string, sources: ReadonlyMap<string, string>, local: readonly string[]) {
  const cases: Statement[] = [],
    declarations: Statement[] = [];
  let hooks = '';
  for (const file of local) {
    const lines = (sources.get(file) ?? '').replace(importSpecifier, '').split('\n');
    for (let i = 0; i < lines.length; i++) {
      const isCase = file === test && /^\s*(?:test|it)(?:\.\w+)?\(/.test(lines[i]!);
      const hook = file === test && /^\s*(?:before|beforeEach|after|afterEach)\(/.test(lines[i]!);
      const declared = /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:function\*?\s+(\w+)|(?:const|let|var|class)\s+(\w+))/.exec(lines[i]!);
      if (!isCase && !hook && !declared) continue;
      const end = block(lines, i);
      const text = lines.slice(i, end + 1).join('\n');
      if (isCase) cases.push({ name: /(['"`])((?:(?!\1).)*)\1/.exec(text)?.[2] ?? lines[i]!.trim(), text });
      else if (hook) hooks += text;
      else declarations.push({ name: (declared![1] ?? declared![2])!, text });
      i = end;
    }
  }
  return { cases, declarations, hooks };
}

/** Whether a text runs a root: it names one, or calls a declaration that does, transitively (to a fixed point). */
function runsRootThrough(declarations: readonly Statement[]): (text: string) => boolean {
  const runners = new Set<string>();
  const runs = (text: string) => runsRoot.test(text) || [...runners].some(name => new RegExp(`\\b${name}\\b`).test(text));
  for (let grew = true; grew;) {
    grew = false;
    for (const declaration of declarations)
      if (!runners.has(declaration.name) && runs(declaration.text)) {
        runners.add(declaration.name);
        grew = true;
      }
  }
  return runs;
}

/**
 * The cases of a composition test that run no root: their body, the hooks of the file and the helpers and fixtures they call (by name,
 * through the test's local modules) never name an entrypoint it runs. A heuristic of the source's text: a case it names proves
 * something by import, which belongs in a test that runs no root; it never fails a validation.
 */
export function casesWithoutRoot(
  test: string,
  sources: ReadonlyMap<string, string>,
  edges: ReadonlyMap<string, readonly string[]>,
  local = localClosure(test, sources, edges),
): string[] {
  const { cases, declarations, hooks } = statements(test, sources, local);
  const runs = runsRootThrough(declarations);
  if (runs(hooks)) return [];
  return cases.filter(item => !runs(item.text)).map(item => item.name);
}

/**
 * The composition tests among `tests` the change selects, each with why it was selected or not. A composition test is selected only
 * by its roots, the entrypoint sources it reads, or its own test code; what it reaches through its imports alone is left to integral
 * validation.
 */
function compositionDecisions(
  tests: readonly string[],
  files: readonly string[],
  edges: ReadonlyMap<string, readonly string[]>,
  sources: ReadonlyMap<string, string>,
): { selected: string[]; decisions: CompositionDecision[] } {
  const selected: string[] = [],
    decisions: CompositionDecision[] = [];
  for (const test of tests) {
    const local = localClosure(test, sources, edges);
    const found = classifyComposition(test, sources, edges, local);
    if (found.reads.some(file => files.includes(file))) selected.push(test);
    if (!found.unresolved && !found.entrypoints.length) continue;
    const decision: CompositionDecision = { test, entrypoints: found.unresolved ? 'unresolved' : found.entrypoints };
    // An entrypoint it cannot resolve makes any source its root: no closure narrows it.
    const reached = (found.unresolved ? [] : found.entrypoints).flatMap(entrypoint =>
      closure([entrypoint], edges)
        .filter(file => files.includes(file))
        .map(file => ({ entrypoint, file })),
    );
    const source = found.unresolved ? files.find(file => file.startsWith('src/')) : undefined;
    const root = reached.find(change => change.file.startsWith('src/entrypoints/'));
    const own = local.find(file => files.includes(file));
    let trigger: CompositionTrigger | undefined;
    if (source) trigger = { reason: 'unresolved', file: source };
    else if (root) trigger = { reason: 'root', ...root };
    else if (own) trigger = { reason: 'own-test', file: own };
    if (trigger) {
      decision.trigger = trigger;
      selected.push(test);
      const byImport = own && !found.unresolved ? casesWithoutRoot(test, sources, edges, local) : [];
      if (byImport.length) decision.casesWithoutRoot = byImport;
    } else if (reached[0]) decision.deferred = { reason: 'root-closure', ...reached[0] };
    else {
      const imported = closure([test], edges).find(file => files.includes(file));
      if (imported) decision.deferred = { reason: 'imports', file: imported };
    }
    decisions.push(decision);
  }
  return { selected, decisions };
}

const code = /\.(?:[cm]?[jt]s|[jt]sx)$/;
const inGraphRoots = (file: string) => /^(src|test|scripts)\//.test(file);
/** A test file: nothing imports it, so deleting it affects only itself. */
const isTestFile = (file: string) => /^test\/.+\.test\.ts$/.test(file);

/** The first configuration scope that declares `file`'s reach, if any. */
const scopeOf = (file: string, policy: Policy) => policy.scopedConfiguration?.find(scope => matchesAny(file, scope.files));
const isScoped = (file: string, policy: Policy) => scopeOf(file, policy) !== undefined;
/**
 * Shared configuration that widens to everything. Documentation wins (a .md under scripts/ documents the runner, it does not
 * configure it), and so does a declared scope (it selects only what it reaches).
 */
const widensAll = (file: string, policy: Policy) =>
  matchesAny(file, policy.sharedConfiguration) && !matchesAny(file, policy.documentation) && !isScoped(file, policy);

/** Why the change's impact cannot be reduced, or undefined when it can. */
export function wideningReason(change: Change, policy: Policy, graph: Graph | undefined): string | undefined {
  if (change.widened !== undefined) return `impact unknown: ${change.widened}`;
  const shared = change.files.filter(file => widensAll(file, policy));
  if (shared.length) return `shared configuration changed: ${shared.join(', ')}`;
  const uncompared = change.files.filter(file => scopeOf(file, policy)?.tests === 'changed-entries' && changedEntries(file, change) === undefined);
  if (uncompared.length) return `impact unknown: ${uncompared.join(', ')} cannot be compared with the base`;
  const placeable = change.files.filter(
    file => !matchesAny(file, policy.documentation) && !matchesAny(file, policy.scenarios ?? []) && !isScoped(file, policy),
  );
  if (!placeable.length) return undefined;
  if (graph === undefined) return 'impact unknown: the dependency graph could not be built';
  const unresolved = placeable.filter(file => graph.unresolved.includes(file));
  if (unresolved.length) return `impact unknown: the graph cannot place an import in ${unresolved.join(', ')}`;
  // A deleted test file has no dependents; a deleted module's dependents are unknown, since it no longer has a place in the graph.
  const deleted = placeable.filter(file => code.test(file) && inGraphRoots(file) && !isTestFile(file) && change.deleted.includes(file));
  if (deleted.length) return `impact unknown: deleted modules have no place in the graph: ${deleted.join(', ')}`;
  const unplaced = placeable.filter(file => !change.deleted.includes(file) && !(code.test(file) && graph.edges.has(file)));
  if (unplaced.length) return `impact unknown: the graph cannot place ${unplaced.join(', ')}`;
  return undefined;
}

/**
 * The files a check of scope `changed` analyzes by change: the changed files that still exist and that it applies to; `whole` when
 * the change widens validation to everything before the graph is read (an unknown change set or shared configuration), or changes
 * configuration whose declared scope runs the check. A file of a configuration scope is input only to that scope's checks.
 */
export function changedScope(check: Check, policy: Policy, change: Change): string[] | 'whole' {
  if (change.widened !== undefined || change.files.some(file => widensAll(file, policy) || scopeOf(file, policy)?.checks.includes(check.id))) return 'whole';
  return change.files.filter(file => !change.deleted.includes(file) && matchesAny(file, check.appliesTo) && !isScoped(file, policy)).sort();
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
  const families = policy.checks.filter(check => check.familyRoots);
  // Validation by change never runs a family's test files, not even when it widens.
  const familyTests = new Set(mode === 'change' ? allTests.filter(file => families.some(check => matchesAny(file, check.appliesTo))) : []);
  const runnable = allTests.filter(file => !familyTests.has(file));
  const testsOf = (check: Check) => (check.level ? runnable.filter(file => levelOf(file) === check.level) : runnable);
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
  // A change is never left green on a test file it edits itself without running it, so a full-tier one is named here to run.
  const editedTests = widened === undefined ? (change.files ?? []).filter(file => isTestFile(file) && !(change.deleted ?? []).includes(file)).sort() : [];
  // A file of a configuration scope selects what its scope declares, never through the graph.
  const files = (change.files ?? []).filter(file => !isScoped(file, policy));
  const configuration =
    widened === undefined
      ? (policy.scopedConfiguration ?? []).flatMap(scope => {
          const changed = (change.files ?? []).filter(file => scopeOf(file, policy) === scope).sort();
          return changed.length ? [{ scope, files: changed }] : [];
        })
      : [];
  const scopedChecks = new Set(configuration.flatMap(item => item.scope.checks));
  // Not widened, so wideningReason compared every changed list.
  const listed = configuration.flatMap(item => (item.scope.tests === 'changed-entries' ? item.files.flatMap(list => changedEntries(list, change) ?? []) : []));
  const declaredTests = allTests.filter(
    test => listed.includes(test) || configuration.some(({ scope }) => scope.tests !== 'changed-entries' && matchesAny(test, scope.tests)),
  );
  let affected: string[] | undefined, reached: string[] | undefined, composition: CompositionDecision[] | undefined;
  // Composition tests a change reaches only outside src/entrypoints/: left to integral validation, whose failure still blocks it.
  let deferred: string[] = [];
  const reachedFamilies = new Set<string>();
  if (widened === undefined) {
    const edges = withExecutedModules(graph?.edges ?? new Map(), sources);
    const set = new Set([...files, ...dependents(files, edges)]);
    // A composition test is selected by the root it runs, never by its own import closure: the graph cannot see the process boundary.
    const runtime = compositionDecisions(allTests, files, edges, sources);
    for (const decision of runtime.decisions) set.delete(decision.test);
    for (const test of runtime.selected) set.add(test);
    // A test that reads a changed source as data is selected by it, whatever else it runs: the graph cannot see a read.
    for (const test of sourceReaders(allTests, files, edges, sources)) set.add(test);
    deferred = runtime.decisions.filter(decision => decision.deferred).map(decision => decision.test);
    // A family is left to integral validation; a change that touches its roots' closure or its own modules reaches it for blocking.
    for (const check of families) {
      // The family's members are declared by path: test files, or scenarios and the step modules that run them.
      const triggers = [...closure(check.familyRoots!, edges), ...closure(check.appliesTo, edges, file => !file.startsWith('src/'))];
      if (triggers.some(file => files.includes(file))) reachedFamilies.add(check.id);
    }
    reached = [...set].sort();
    composition = runtime.decisions.filter(decision => !familyTests.has(decision.test));
    affected = reached.filter(file => !familyTests.has(file));
  }
  const deleted = change.deleted ?? [];
  // A documentation file is input only to a check that applies to every file or names it (Guide pointers, Secrets, Avoided terms).
  const reads = (check: Check, file: string) =>
    matchesAny(file, policy.documentation) ? check.appliesTo.some(glob => glob === '**' || glob === file) : matchesAny(file, check.appliesTo);
  const entries = policy.checks.map((check): Entry => {
    if (check.scope === 'branch' && check.cadence === 'change') return { check, decision: 'run', scope: 'whole', files: [] };
    if (scopedChecks.has(check.id) && check.cadence === 'change' && check.scope !== 'affected-tests')
      return { check, decision: 'run', scope: 'whole', files: [] };
    if (check.cadence === 'periodic') {
      const last = lastIntegral(check, integral);
      const inScope = reached === undefined || reachedFamilies.has(check.id) || [...reached, ...declaredTests, ...deferred].some(file => reads(check, file));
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
    const applies = affected.some(file => reads(check, file));
    if (check.scope === 'affected-tests') {
      const own = testsOf(check);
      const candidates = new Set([...(applies ? affected : []), ...declaredTests]);
      const selected = [...candidates].filter(file => own.includes(file) && !deleted.includes(file)).sort();
      return selected.length ? { check, decision: 'run', scope: 'affected', files: selected } : { check, decision: 'not-applicable' };
    }
    if (!applies) return { check, decision: 'not-applicable' };
    return { check, decision: 'run', scope: 'whole', files: [] };
  });
  return {
    mode,
    policyVersion: policy.policyVersion,
    widened,
    affected,
    editedTests,
    ...(configuration.length ? { configuration: configuration.map(item => ({ name: item.scope.name, files: item.files })) } : {}),
    entries,
    ...(composition ? { composition } : {}),
  };
}

/** The quality gate a finding of `rule` reported by `check` belongs to. */
export function gateOf(check: Check, rule: string): string {
  const prefix = Object.keys(check.gateByRule ?? {})
    .filter(key => rule === key || rule.startsWith(key))
    .sort((a, b) => b.length - a.length)[0];
  return prefix === undefined ? check.gate : check.gateByRule![prefix]!;
}
