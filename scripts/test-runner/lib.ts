// Pure test-runner rules: tiers, the exceptions manifest, lane planning, budgets and the report.
// Runs directly under Node type stripping (no compilation step), so only erasable TypeScript syntax.
import { posix } from 'node:path';
import type { CompositionDeferral, CompositionTrigger, Graph, Level, ValidationPlan } from './selection.ts';

export type Tier = 'fast' | 'ci' | 'full';
export const tierNames: readonly Tier[] = ['fast', 'ci', 'full'];

/**
 * Wall-clock ceilings on this machine, lock wait excluded. Load from other sessions is not an excuse. `ci` (validation by change)
 * takes its ceiling from the approved budget in scripts/test-runner/policy.json; `full` (integral) is bounded by its systemd unit.
 */
export const budgetsMs: Readonly<Record<Tier, number | undefined>> = Object.freeze({ fast: 180_000, ci: undefined, full: undefined });

/**
 * A test file that stops progressing would hold its lane and the machine lock until the tier's ceiling. Each file gets its own deadline:
 * three times its recorded time plus a minute (room for the day's load and the random pass), or 15 minutes without a recorded time
 * (over four times the slowest file measured, a release test at about 200 s), never past the tier budget's end (`remainingMs`).
 */
export function fileDeadlineMs(recordedMs: number | undefined, remainingMs: number | undefined): number {
  const own = recordedMs === undefined ? 15 * 60_000 : 3 * recordedMs + 60_000;
  return remainingMs === undefined ? own : Math.min(own, remainingMs);
}

/**
 * What a test may need from the host and some supported hosts lack: the systemd user manager (the Factory's Lambda guest has none) and
 * unprivileged user namespaces (the guest under the lizard adapter's chroot refuses them).
 */
export const capabilities = ['systemd-user', 'unprivileged-namespaces'] as const;
export type Capability = (typeof capabilities)[number];

/** The report's not-coverage lines for what this host cannot run (test files, Go tests): one per capability it lacks, in that order. */
export function excludedLines(excluded: readonly { capability: Capability; name: string }[]): string[] {
  return capabilities.flatMap(capability => {
    const names = excluded.filter(item => item.capability === capability).map(item => item.name);
    return names.length ? [`excluded, this host lacks ${capability} (not coverage): ${names.join(', ')}`] : [];
  });
}

/**
 * `full`: nightly only (excluded from fast and ci), for files too expensive for the per-integration gate, except the file the change
 * edits itself, which validation by change runs. `requires`: runs only on a host with every capability listed; elsewhere it runs in no
 * tier and the report lists it as not coverage. `isolated`: a file of a group that shares processes runs alone, in its own process.
 */
export interface ManifestEntry {
  slow: boolean;
  serial: boolean;
  full: boolean;
  quarantine?: string;
  requires?: Capability[];
  isolated?: true;
  reason: string;
}
export type Manifest = ReadonlyMap<string, ManifestEntry>;

const entryKeys = new Set(['slow', 'serial', 'full', 'quarantine', 'requires', 'isolated', 'reason']);
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** `test/tiers.json`: only exceptions. An unlisted file is fast and parallel. */
export function parseManifest(value: unknown, exists: (file: string) => boolean): Manifest {
  const problems: string[] = [];
  const entries = new Map<string, ManifestEntry>();
  if (!isRecord(value)) problems.push('manifest must be an object');
  else {
    if (value.schemaVersion !== 1) problems.push('schemaVersion must be 1');
    for (const key of Object.keys(value)) if (key !== 'schemaVersion' && key !== 'files') problems.push(`unknown top-level key "${key}"`);
    if (!isRecord(value.files)) problems.push('files must be an object');
    else
      for (const [file, raw] of Object.entries(value.files)) {
        const at = (message: string) => problems.push(`${file}: ${message}`);
        if (!/^test\/.+\.test\.ts$/.test(file)) {
          at('not a test/**/*.test.ts path');
          continue;
        }
        if (!exists(file)) at('listed file does not exist');
        if (!isRecord(raw)) {
          at('entry must be an object');
          continue;
        }
        for (const key of Object.keys(raw)) if (!entryKeys.has(key)) at(`unknown key "${key}"`);
        for (const flag of ['slow', 'serial', 'full', 'isolated'] as const) if (flag in raw && raw[flag] !== true) at(`${flag} must be true when present`);
        if ('quarantine' in raw && (typeof raw.quarantine !== 'string' || !raw.quarantine.trim())) at('quarantine must name its ticket');
        const requires = raw.requires;
        const validRequires =
          Array.isArray(requires) &&
          requires.length > 0 &&
          new Set(requires).size === requires.length &&
          requires.every(item => capabilities.includes(item as Capability));
        if ('requires' in raw && !validRequires) at(`requires must list distinct capabilities among ${capabilities.join(', ')}`);
        if (raw.slow !== true && raw.serial !== true && raw.full !== true && raw.isolated !== true && !('quarantine' in raw) && !('requires' in raw))
          at('needs slow, serial, full, quarantine, requires or isolated');
        if (typeof raw.reason !== 'string' || !raw.reason.trim()) at('needs a non-empty reason');
        const entry: ManifestEntry = { slow: raw.slow === true, serial: raw.serial === true, full: raw.full === true, reason: String(raw.reason ?? '') };
        if (typeof raw.quarantine === 'string') entry.quarantine = raw.quarantine;
        if (validRequires) entry.requires = requires as Capability[];
        if (raw.isolated === true) entry.isolated = true;
        entries.set(file, entry);
      }
  }
  if (problems.length) throw new Error(`TIERS_MANIFEST_INVALID: test/tiers.json\n  ${problems.join('\n  ')}`);
  return entries;
}

/**
 * Lanes of the test pass. fast leaves half the cores to the session that runs it. ci/full run one lane more than the cores: a test file waits
 * on the disk (SQLite commits), on timers and on the processes it starts for part of its time, and with one lane per core those waits left
 * a quarter of two cores idle.
 */
export function concurrencyFor(tier: Tier, cpus: number): number {
  return tier === 'fast' ? Math.max(1, Math.floor(cpus / 2)) : cpus + 1;
}

const byName = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

export interface LanePlan {
  parallel: string[];
  serial: string[];
  concurrency: number;
  quarantined: string[];
  skippedSlow: string[];
  skippedFull: string[];
  /** The full files the change edits itself, which validation by change runs instead of leaving them to the nightly. */
  fullEdited: string[];
  fullEditedLeftOut: FullEditLeftOut[];
  unsupported: Unsupported[];
}
/** A file left out because the host lacks capabilities it requires. */
export interface Unsupported {
  file: string;
  lacking: Capability[];
}
/** A full file the change edits itself that this run cannot run: quarantined, or requiring a capability the host lacks. */
export interface FullEditLeftOut {
  file: string;
  quarantine?: string;
  lacking?: Capability[];
}

/**
 * Longest known duration first; without history, slow-listed first; then by name. `lacking`: the capabilities this host does not have.
 * `editedTests`: the test files the change edits itself, only under validation by change and only without widening: a full file here runs,
 * because a change is never left green on the file it edits without running it.
 */
export function planLanes(
  tier: Tier,
  files: readonly string[],
  manifest: Manifest,
  cpus: number,
  timings: Readonly<Record<string, number>>,
  lacking: ReadonlySet<Capability> = new Set(),
  editedTests: ReadonlySet<string> = new Set(),
): LanePlan {
  const plan: LanePlan = {
    parallel: [],
    serial: [],
    concurrency: concurrencyFor(tier, cpus),
    quarantined: [],
    skippedSlow: [],
    skippedFull: [],
    fullEdited: [],
    fullEditedLeftOut: [],
    unsupported: [],
  };
  const byCost = (a: string, b: string) =>
    (timings[b] ?? -1) - (timings[a] ?? -1) || Number(manifest.get(b)?.slow ?? false) - Number(manifest.get(a)?.slow ?? false) || byName(a, b);
  for (const file of [...files].sort(byCost)) {
    const entry = manifest.get(file);
    const missing = (entry?.requires ?? []).filter(capability => lacking.has(capability));
    // A full file the change edits itself runs; one this run cannot run is reported as not coverage, never as left to the nightly.
    const editedFull = tier === 'ci' && entry?.full === true && editedTests.has(file);
    let runs = false;
    if (entry?.quarantine) {
      if (editedFull) plan.fullEditedLeftOut.push({ file, quarantine: entry.quarantine });
      else plan.quarantined.push(file);
    } else if (tier !== 'full' && entry?.full) {
      if (!editedFull) plan.skippedFull.push(file);
      else if (missing.length) plan.fullEditedLeftOut.push({ file, lacking: missing });
      else {
        plan.fullEdited.push(file);
        runs = true;
      }
    } else if (tier === 'fast' && entry?.slow) plan.skippedSlow.push(file);
    else if (missing.length) plan.unsupported.push({ file, lacking: missing });
    else runs = true;
    if (runs) (entry?.serial ? plan.serial : plan.parallel).push(file);
  }
  plan.serial.sort(byName);
  plan.quarantined.sort(byName);
  plan.skippedSlow.sort(byName);
  plan.skippedFull.sort(byName);
  plan.fullEdited.sort(byName);
  plan.fullEditedLeftOut.sort((a, b) => byName(a.file, b.file));
  plan.unsupported.sort((a, b) => byName(a.file, b.file));
  return plan;
}

// A relative import of a test module (`from './x.js'`, `import('../y.ts')`): the module it loads, among the sources of test/.
const relativeImport = /\b(?:from|import)\s*\(?\s*(['"])(\.{1,2}\/[^'"]+)\1/g;

/** Whether `file` or a module of test/ it imports, transitively (by its relative imports), swaps a module with `mock.module`. */
function swapsModule(file: string, sources: ReadonlyMap<string, string>): boolean {
  const seen = new Set([file]),
    queue = [file];
  for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
    const text = sources.get(next) ?? '';
    if (/\bmock\.module\(/.test(text)) return true;
    for (const [, , specifier] of text.matchAll(relativeImport)) {
      const path = posix.join(posix.dirname(next), specifier!);
      const module = sources.has(path) ? path : path.replace(/\.js$/, '.ts');
      if (sources.has(module) && !seen.has(module)) {
        seen.add(module);
        queue.push(module);
      }
    }
  }
  return false;
}

/**
 * The groups of files that share processes: the unit level, and the other files of test/control, of test/workers and of test/entrypoints,
 * one group per folder. A file that swaps a module with `mock.module` (the swap reaches the whole process), found in its source or in a
 * module of test/ it imports, or that test/tiers.json declares isolated, runs alone.
 */
export const batchGroupOf =
  (levelOf: (file: string) => Level, manifest: Manifest, sources: ReadonlyMap<string, string>) =>
  (file: string): BatchGroup | undefined => {
    if (manifest.get(file)?.isolated || swapsModule(file, sources)) return undefined;
    if (levelOf(file) === 'unit') return 'unit';
    if (file.startsWith('test/control/')) return 'control';
    if (file.startsWith('test/workers/')) return 'workers';
    return file.startsWith('test/entrypoints/') ? 'entrypoints' : undefined;
  };

/**
 * The groups whose files share a process per batch: the test files of the unit level, of test/control, of test/workers and of
 * test/entrypoints, and the scenario features.
 */
export type BatchGroup = 'unit' | 'control' | 'workers' | 'entrypoints' | 'features';

/** A batch: the files of one group run in one process, and its cost (the sum of its files' weights, as planBatches weighs them). */
export interface Batch {
  group: BatchGroup;
  files: string[];
  ms: number;
}

/** The parallel lane's files that share processes: each group's batches (one process each), and the files that run alone, one process each. */
export interface BatchPlan {
  batches: Batch[];
  alone: string[];
}

/**
 * The key of the last measured time a batch of `group` takes beyond its files' own (the process start and the loading of its modules),
 * kept with the times of the test files and features.
 */
export const batchOverheadKey = (group: BatchGroup) => `batch overhead: ${group}`;

/**
 * A file of a group (`groupOf`, the unit level) shares a process with other files of its group: the group splits into as many batches as
 * `lanes`, the longest known time first (a file without one keeps the lane order), each into the least loaded batch; a file without a
 * known time weighs the mean of its group's known times (all weigh the same when none is known). Groups never mix. `parallel` is the
 * parallel lane only, so a serial, full, quarantined or unsupported file keeps its own process. A batch that would hold one file runs it
 * alone, as a group of one file.
 */
export function planBatches(
  parallel: readonly string[],
  groupOf: (file: string) => BatchGroup | undefined,
  lanes: number,
  timings: Readonly<Record<string, number>>,
): BatchPlan {
  const groups = new Map<BatchGroup, string[]>();
  for (const file of [...parallel].sort((a, b) => (timings[b] ?? -1) - (timings[a] ?? -1))) {
    const group = groupOf(file);
    if (group !== undefined) groups.set(group, [...(groups.get(group) ?? []), file]);
  }
  const batches = [...groups].flatMap(([group, files]) => {
    const known = files.flatMap(file => timings[file] ?? []);
    const unknownMs = known.length ? known.reduce((sum, ms) => sum + ms, 0) / known.length : 1;
    const loads: Batch[] = Array.from({ length: lanes }, () => ({ group, files: [], ms: 0 }));
    for (const file of files) {
      const least = loads.reduce((min, batch) => (batch.ms < min.ms ? batch : min));
      least.files.push(file);
      least.ms += timings[file] ?? unknownMs;
    }
    return loads.filter(batch => batch.files.length > 1);
  });
  const batched = new Set(batches.flatMap(batch => batch.files));
  return { batches, alone: parallel.filter(file => !batched.has(file)) };
}

export const seconds = (ms: number) => (ms / 1000).toFixed(1);

export function budgetExceeded(tier: Tier, elapsedMs: number, budgetMs: number | undefined): string | undefined {
  if (budgetMs === undefined || elapsedMs <= budgetMs) return undefined;
  return (
    `BUDGET_EXCEEDED: tier ${tier} took ${seconds(elapsedMs)} s, over its ${budgetMs / 1000} s ceiling (lock wait excluded). ` +
    'Reclassify the slow files in test/tiers.json or optimize them; load from other sessions is not an excuse.'
  );
}

/** Deterministic Fisher-Yates (mulberry32) so a random-order failure is reproducible from its seed. */
export function shuffle<T>(items: readonly T[], seed: number): T[] {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const result = [...items];
  for (let i = result.length - 1; i > 0; i--) {
    const j = Math.floor(next() * (i + 1));
    [result[i], result[j]] = [result[j]!, result[i]!];
  }
  return result;
}

export interface Counts {
  tests: number;
  pass: number;
  fail: number;
  cancelled: number;
  skipped: number;
  todo: number;
}
export interface FileResult {
  file: string;
  ms: number;
  ok: boolean;
  counts: Counts;
  output?: string;
  /** Stopped at its per-file deadline (fileDeadlineMs): its time is not a measurement. */
  pastDeadline?: boolean;
  /** Its batch's process ended before reporting it: it has no time. */
  noResult?: boolean;
  /** The report's failure line for this file, when the plain "failed" does not say why (a batch that gave it no result, for one). */
  failure?: string;
}
/** A static step: the policy check it realizes, the findings that failed it (rule and location) and, for the cruise, the graph. */
export interface StepResult {
  name: string;
  ms: number;
  ok: boolean;
  output?: string;
  check?: string;
  findings?: { rule: string; location: string }[];
  graph?: Graph;
  /** A run of in-process scenarios: the time of each of its features (the sum of its scenarios), by path. */
  features?: Record<string, number>;
  /** Lines this step adds to the report. */
  section?: string[];
}
export interface ValidationSummary {
  plan: ValidationPlan;
  base: string | undefined;
  estimatedSeconds: number;
  outcomes: Record<string, 'passed' | 'failed' | 'not run'>;
  /** The plan's estimate is over the budget: reported as a warning, and the tests still run (only the budget itself stops them). */
  overBudget?: string;
}
export interface LaneResult {
  name: string;
  concurrency: number;
  ms: number;
  files: FileResult[];
}
export interface RunSummary {
  tier: Tier;
  lockWaitMs: number;
  totalMs: number;
  budgetMs: number | undefined;
  load: { start: readonly number[]; end: readonly number[] };
  static: StepResult[];
  lanes: LaneResult[];
  quarantined: string[];
  skippedSlow: string[];
  skippedFull?: string[];
  /** The full files the change edits itself, which this run ran and the report names with their times. */
  fullEdited?: string[];
  /** The full files the change edits that this run could not run: the report names them as not coverage, citing the edit. */
  fullEditedLeftOut?: FullEditLeftOut[];
  unsupported?: Unsupported[];
  filtered: boolean;
  failures: string[];
  seed?: number;
  validation?: ValidationSummary;
}

export const emptyCounts = (): Counts => ({ tests: 0, pass: 0, fail: 0, cancelled: 0, skipped: 0, todo: 0 });

/** Totals from the trailer of node:test's TAP reporter. */
export function parseTapCounts(output: string): Counts {
  const counts = emptyCounts();
  for (const match of output.matchAll(/^# (tests|pass|fail|cancelled|skipped|todo) (\d+)$/gm)) counts[match[1] as keyof Counts] += Number(match[2]);
  return counts;
}

export function formatReport(summary: RunSummary): string {
  const all = summary.lanes.flatMap(lane => lane.files);
  const totals = all.reduce((sum, file) => {
    for (const key of Object.keys(sum) as (keyof Counts)[]) sum[key] += file.counts[key];
    return sum;
  }, emptyCounts());
  const load = (values: readonly number[]) => values.map(value => value.toFixed(2)).join(' ');
  const lines = [
    `== test-runner: tier ${summary.tier} ==`,
    `lock wait: ${seconds(summary.lockWaitMs)} s (not counted in the budget)`,
    `static: ${summary.static.map(step => `${step.name} ${seconds(step.ms)} s${step.ok ? '' : ' FAILED'}`).join(', ') || 'none'}`,
    ...summary.lanes.map(lane => `lane ${lane.name}: ${lane.files.length} files, N=${lane.concurrency}, ${seconds(lane.ms)} s`),
    `tests: ${totals.tests} (pass ${totals.pass}, fail ${totals.fail}, cancelled ${totals.cancelled}, skipped ${totals.skipped}, todo ${totals.todo})`,
    `total: ${seconds(summary.totalMs)} s${summary.budgetMs === undefined ? ' (no ceiling)' : ` of ${summary.budgetMs / 1000} s budget`}`,
    `load average: start ${load(summary.load.start)}, end ${load(summary.load.end)}`,
  ];
  if (summary.seed !== undefined) lines.push(`random-order seed: ${summary.seed}`);
  if (summary.skippedSlow.length) lines.push(`slow, left to ci: ${summary.skippedSlow.length} files`);
  if (summary.skippedFull?.length) lines.push(`full only, left to the nightly: ${summary.skippedFull.join(', ')}`);
  for (const file of summary.fullEdited ?? []) {
    const measured = all.find(result => result.file === file);
    lines.push(`full, run because the change edits it: ${file} (${measured === undefined ? 'no time recorded' : `${seconds(measured.ms)} s`})`);
  }
  for (const item of summary.fullEditedLeftOut ?? [])
    lines.push(
      `not coverage, a full file the change edits cannot run here (${item.quarantine === undefined ? `this host lacks ${(item.lacking ?? []).join(', ')}` : `quarantined, ${item.quarantine}`}): ${item.file}`,
    );
  if (summary.quarantined.length) lines.push(`quarantined (not coverage): ${summary.quarantined.join(', ')}`);
  lines.push(...excludedLines((summary.unsupported ?? []).flatMap(item => item.lacking.map(capability => ({ capability, name: item.file })))));
  lines.push('slowest files:');
  [...all]
    .sort((a, b) => b.ms - a.ms)
    .slice(0, 10)
    .forEach((file, index) => lines.push(`  ${index + 1}. ${seconds(file.ms)} s ${file.file}`));
  if (summary.validation) lines.push(...validationLines(summary.validation));
  for (const step of summary.static) lines.push(...(step.section ?? []));
  for (const failure of summary.failures) lines.push(`FAILURE: ${failure}`);
  const scope =
    summary.validation?.plan.mode === 'change'
      ? summary.validation.plan.widened
        ? ' (validation by change, widened: every applicable check over its whole input; periodic checks not run)'
        : ` (validation by change: the ${summary.validation.plan.affected?.length ?? 0} affected files only, not the whole application)`
      : summary.validation?.plan.mode === 'integral'
        ? ' (integral validation of this tree: every check over its whole input)'
        : '';
  lines.push(summary.failures.length ? 'RESULT: FAIL' : `RESULT: PASS${scope}${summary.filtered ? ' (filtered run: convenience only, never a gate)' : ''}`);
  return lines.join('\n');
}

function selectedBy(trigger: CompositionTrigger): string {
  switch (trigger.reason) {
    case 'root':
      return `${trigger.file} changed under src/entrypoints/ in the closure of ${trigger.entrypoint}`;
    case 'unresolved':
      return `${trigger.file} changed under src/`;
    case 'own-test':
      return `${trigger.file}, its own test code, changed`;
  }
}

function deferredBy(deferred: CompositionDeferral): string {
  return deferred.reason === 'imports'
    ? `${deferred.file} changed in its own import closure`
    : `${deferred.file} changed in its closure outside src/entrypoints/`;
}

function validationLines(validation: ValidationSummary): string[] {
  const { plan } = validation;
  const lines = [
    `mode: ${plan.mode === 'change' ? 'validation by change' : 'integral validation'}, policy ${plan.policyVersion}` +
      (validation.base ? `, base ${validation.base}` : ''),
  ];
  if (plan.mode === 'change')
    lines.push(
      plan.widened ? `selection widened: ${plan.widened}` : `selection: ${plan.affected?.length ?? 0} affected files (changed files and their dependents)`,
    );
  for (const item of plan.configuration ?? [])
    lines.push(`  configuration scope ${item.name} selected: ${item.files.join(', ')} (its declared checks and tests, without widening)`);
  for (const item of plan.composition ?? []) {
    const runs = item.entrypoints === 'unresolved' ? 'an entrypoint it cannot resolve (any source)' : item.entrypoints.join(', ');
    let why = `not selected: runs ${runs}; no changed file in its closure`;
    if (item.trigger) why = `selected: runs ${runs}; ${selectedBy(item.trigger)}`;
    else if (item.deferred) why = `not selected: runs ${runs}; ${deferredBy(item.deferred)}, left to integral validation`;
    lines.push(`  composition test ${item.test} ${why}`);
    if (item.casesWithoutRoot)
      lines.push(
        `  warning: composition test ${item.test} has cases that run no root (by import, selected by no change to what they import): ${item.casesWithoutRoot.join('; ')}`,
      );
  }
  lines.push(`estimated cost: ${Math.round(validation.estimatedSeconds)} s`);
  if (validation.overBudget) lines.push(`WARNING: ${validation.overBudget}`);
  for (const entry of plan.entries) {
    const label = `${entry.check.id} [${entry.check.gate}]`;
    if (entry.decision === 'run') {
      const scope = entry.scope === 'whole' ? 'whole input' : `${entry.scope}, ${entry.files.length} files`;
      lines.push(`  ran ${label}: ${validation.outcomes[entry.check.id] ?? 'not run'} (${scope})`);
    } else if (entry.decision === 'not-applicable') lines.push(`  not applicable ${label}: ${entry.reason ?? 'no affected input'}`);
    else if (entry.decision === 'covered') lines.push(`  covered ${label}: by ${entry.by}`);
    else
      lines.push(
        `  periodic ${label}: left to integral validation (${entry.check.cron}); last integral result: ${entry.last.outcome}` +
          (entry.last.at ? ` at ${entry.last.commit?.slice(0, 12)} on ${entry.last.at}` : '') +
          (entry.blocking ? ' — BLOCKS this change' : ''),
      );
  }
  return lines;
}
