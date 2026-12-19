import {
  batchGroupOf,
  batchOverheadKey,
  budgetExceeded,
  budgetsMs,
  emptyCounts,
  fileDeadlineMs,
  formatReport,
  planBatches,
  planLanes,
  seconds,
  shuffle,
  type Batch,
  type BatchGroup,
  type Capability,
  type FileResult,
  type LaneResult,
  type Manifest,
  type RunSummary,
  type StepResult,
  type Tier,
} from './lib.ts';
import { estimatedSeconds, judgeCanonicalChanges, judgeTestFileCost, type ToleratedFileCost } from './cost-sentinel.ts';
import type { MachineLock } from './lock.ts';
import {
  changedScope,
  comparedLists,
  gateOf,
  matchesAny,
  planValidation,
  type Change,
  type IntegralRecord,
  type Level,
  type Policy,
  type ValidationPlan,
} from './selection.ts';

export interface RunOptions {
  tier: Tier;
  filters: readonly string[];
  seed?: number;
  budgetMs?: number;
  /** Stops the run from outside (cli.ts: SIGTERM, the ceiling of the nightly unit); its reason names the cause in the report. */
  interrupt?: AbortSignal;
}
/**
 * What a test file receives from its run. `deadline` (epoch ms) is the tier's budget end: a file derives any guard against a hung
 * child or condition from it instead of a fixed timeout. `shared` is a private directory of this run, removed at its end, for
 * expensive read-only preparations several files reuse (e.g. one release build), and for the compile cache the files share.
 */
export interface FileRun {
  randomSeed?: number;
  deadline?: number;
  shared?: string;
}

/** The checks of the E2E tests quality gate, in the order a run runs them. */
export const e2eChecks = ['e2e-tests', 'e2e-release'] as const;
export type E2ECheck = (typeof e2eChecks)[number];

/** Every effect the orchestration needs; real implementations live in steps.ts, tests inject doubles. */

export interface Steps {
  cpus: number;
  /** The capabilities test files may require (test/tiers.json `requires`) that this host does not have. */
  lacking?: ReadonlySet<Capability>;
  now(): number;
  log(line: string): void;
  loadAverage(): readonly number[];
  checkDependencies(): Promise<string[]>;
  loadManifest(): Promise<Manifest>;
  loadPolicy(): Promise<Policy>;
  acquireLock(tier: Tier): Promise<MachineLock>;
  /**
   * `part`, a list of check ids: only those (a documentation-only change: Guide pointers, Secrets, Avoided terms when GLOSSARY.md changed).
   * `changed`, by change: the files each changed-scope check analyzes (none: it does not run); a check left out runs over the whole tree.
   */
  staticAnalysis(
    tier: Tier,
    signal: AbortSignal,
    part?: 'all' | readonly string[],
    changed?: Readonly<Record<string, readonly string[]>>,
  ): Promise<StepResult[]>;
  /** `lists`: the test lists whose base a changed-entries scope compares (comparedLists). */
  changedSet(base: string, lists: readonly string[]): Promise<Change & { base: string; compared?: string }>;
  loadIntegral(): Promise<IntegralRecord | undefined>;
  saveIntegral(record: IntegralRecord): Promise<void>;
  headCommit(): Promise<string>;
  listTests(): Promise<string[]>;
  /** The code files under test/ (tests and their fixtures) by path, scanned for the entrypoints they run. */
  readTestSources(): Promise<Map<string, string>>;
  /** test/levels.json: the level of each test file (unit when declared, integration otherwise). */
  loadLevels(): Promise<(file: string) => Level>;
  loadTimings(): Promise<Record<string, number>>;
  /** scripts/test-runner/test-file-cost-tolerated.json: the test files tolerated over the per-file limit. */
  loadFileCostTolerance(): Promise<ToleratedFileCost[]>;
  saveTimings(timings: Record<string, number>): Promise<void>;
  runDirectory(): Promise<{ path: string; cleanup(): Promise<void> }>;
  runFile(file: string, run: FileRun, signal: AbortSignal): Promise<FileResult>;
  /** Several test files of a group in one process (a batch): see BatchRun. */
  runBatch(files: readonly string[], run: FileRun, signal: AbortSignal): Promise<BatchRun>;
  /** The Dependency vulnerabilities check (npm audit over the lockfile), run when the plan selects it. */
  audit(signal: AbortSignal): Promise<StepResult>;
  /** The Commit messages check over the commits of the branch since its merge base with the policy's base, run when the plan selects it. */
  commitMessages(base: string): Promise<StepResult>;
  /** The Mutation check (Stryker over the compiled rules, killed by the unit level), run when integral validation selects it. */
  mutation(signal: AbortSignal): Promise<StepResult>;
  /** The Go tests of the Factory's static binary (agent/, with the toolchain pinned in mise.toml), run when the plan selects them. */
  goTests(signal: AbortSignal): Promise<StepResult>;
  /** The feature files of features/ with in-process scenarios (a file tagged @release as a whole is left out), run in batches of the lanes. */
  listFeatures(): Promise<string[]>;
  /**
   * A check of the E2E tests quality gate (the scenarios of features/ over the compiled steps): `e2e-tests` in process, `e2e-release` over
   * the run's release build. `e2e-tests` runs a batch of `features` per unit of the parallel lane, in one Cucumber run; `e2e-release` after
   * the test lanes, reusing their release build.
   */
  e2e(check: E2ECheck, run: FileRun, signal: AbortSignal, features?: readonly string[]): Promise<StepResult>;
}

/**
 * What the process of a batch reported: the result of each file it finished (its time, count and failures, measured inside the process),
 * whether its test run reached the end (`completed`: a file it did not report ran no case) and whether the process exited 0. A file
 * left unreported by a process that did not complete has no result.
 */
export interface BatchRun {
  results: FileResult[];
  completed: boolean;
  ok: boolean;
  output: string;
}

export interface Outcome {
  exitCode: number;
  report: string;
}

/** What the run is doing now, named by the report of an interrupted run. */
interface Progress {
  stage: string;
  running: Set<string>;
}

/** What the units of a pass share: the run's effects, the run, the tier's signal, the last times and the overheads it measures. */
interface Pass {
  steps: Steps;
  run: FileRun;
  signal: AbortSignal;
  timings: Readonly<Record<string, number>>;
  /** What each batch of the pass took beyond its files' own times, by group, measured when it passed. */
  overheads: Map<BatchGroup, number[]>;
}

/**
 * A unit of the lanes, one process: a test file, a batch of test files or a Cucumber run over a batch of features. `names` are what it runs,
 * for the report of an interrupted run; `cost`, its last time, orders the lanes; `run` returns the results of its test files (none for the
 * features, which report themselves as a check step).
 */
interface LaneUnit {
  names: readonly string[];
  cost: number;
  run(): Promise<FileResult[]>;
}

const resultLine = (ok: boolean, ms: number, name: string) => `${ok ? 'ok  ' : 'FAIL'} ${seconds(ms).padStart(6)} s ${name}`;

/** Runs `start` under its own deadline of `ownMs`, never past the tier budget's end; `stopped`: its own deadline stopped it. */
async function underDeadline<T>(
  ownMs: number,
  pass: Pass,
  start: (signal: AbortSignal) => Promise<T>,
): Promise<{ value: T; deadlineMs: number; stopped: boolean }> {
  const remainingMs = pass.run.deadline === undefined ? undefined : pass.run.deadline - pass.steps.now();
  const deadlineMs = remainingMs === undefined ? ownMs : Math.min(ownMs, remainingMs);
  // At the tier budget's end the tier's own abort stops it; only a tighter limit needs a timer of its own.
  const own = new AbortController();
  const timer = remainingMs !== undefined && deadlineMs >= remainingMs ? undefined : setTimeout(() => own.abort(), deadlineMs);
  try {
    const value = await start(AbortSignal.any([pass.signal, own.signal]));
    return { value, deadlineMs, stopped: own.signal.aborted && !pass.signal.aborted };
  } finally {
    clearTimeout(timer);
  }
}

function fileUnit(file: string, pass: Pass): LaneUnit {
  return {
    names: [file],
    cost: pass.timings[file] ?? -1,
    run: async () => {
      const ownMs = fileDeadlineMs(pass.timings[file], undefined);
      const { value: result, deadlineMs, stopped } = await underDeadline(ownMs, pass, signal => pass.steps.runFile(file, pass.run, signal));
      if (!stopped) return [result];
      const output = `${file}: stopped after ${seconds(result.ms)} s, over its per-file deadline of ${seconds(deadlineMs)} s`;
      return [{ ...result, ok: false, pastDeadline: true, output }];
    },
  };
}

/** A batch costs its files' weights (planBatches) plus its group's last measured overhead. */
const batchUnit = (batch: Batch, pass: Pass): LaneUnit => ({
  names: batch.files,
  cost: batch.ms + (pass.timings[batchOverheadKey(batch.group)] ?? 0),
  run: () => runBatchUnit(batch, pass),
});

/**
 * A batch runs in one process under the sum of its files' deadlines, never past the tier budget's end. Each file reported keeps its result;
 * a file without one fails, named in the report; a process that fails with no failing file fails every file of the batch.
 */
async function runBatchUnit({ group, files }: Batch, pass: Pass): Promise<FileResult[]> {
  const { steps, signal } = pass;
  const ownMs = files.reduce((sum, file) => sum + fileDeadlineMs(pass.timings[file], undefined), 0);
  const started = steps.now();
  const { value: outcome, deadlineMs, stopped } = await underDeadline(ownMs, pass, own => steps.runBatch(files, pass.run, own));
  const wallMs = steps.now() - started;
  const byFile = new Map(outcome.results.map(result => [result.file, result]));
  const missing = (file: string): FileResult => {
    if (outcome.completed) return { file, ms: 0, ok: true, counts: emptyCounts() };
    const failure = signal.aborted
      ? `${file}: stopped by the tier budget or an interruption`
      : stopped
        ? `${file}: no result, its batch stopped at its deadline of ${seconds(deadlineMs)} s (the sum of its files' deadlines)`
        : `${file}: no result, the process of its batch ended before reporting it`;
    return { file, ms: 0, ok: false, counts: emptyCounts(), noResult: true, failure };
  };
  // The process's output says why it ended (a crash, an error after a case ended); a failing case is in its own file's output.
  if (!outcome.ok && outcome.output) steps.log(outcome.output.trimEnd());
  // A case node:test reports under a module that is no file of the batch (a helper that declares it) belongs to no file: its output is logged.
  for (const result of outcome.results) if (!files.includes(result.file) && !result.ok && result.output) steps.log(result.output.trimEnd());
  const results = files.map(file => byFile.get(file) ?? missing(file));
  // The start of the process and the loading of its modules are in no file's time: the batch's own, measured when it passed.
  if (outcome.completed && outcome.ok)
    pass.overheads.set(group, [...(pass.overheads.get(group) ?? []), Math.max(0, wallMs - results.reduce((sum, result) => sum + result.ms, 0))]);
  // A batch held past its deadline after reporting every file (a handle left open) fails them all: no file says which one held it.
  const failure =
    stopped && results.every(result => !result.noResult)
      ? (file: string) => `${file}: its batch stopped at its deadline of ${seconds(deadlineMs)} s (the sum of its files' deadlines)`
      : !outcome.ok && outcome.completed && results.every(result => result.ok)
        ? (file: string) => `${file}: the process of its batch failed with no failing case (see its output)`
        : undefined;
  return failure ? results.map(result => (result.ok ? { ...result, ok: false, failure: failure(result.file) } : result)) : results;
}

async function lane(name: string, units: readonly LaneUnit[], concurrency: number, steps: Steps, signal: AbortSignal, progress: Progress): Promise<LaneResult> {
  const started = steps.now(),
    results: FileResult[] = [],
    queue = [...units];
  progress.stage = `lane ${name}`;
  const worker = async () => {
    for (let unit = queue.shift(); unit !== undefined && !signal.aborted; unit = queue.shift()) {
      for (const item of unit.names) progress.running.add(item);
      for (const result of await unit.run()) {
        results.push(result);
        steps.log(resultLine(result.ok, result.ms, result.file));
        const detail = result.output ?? result.failure;
        if (!result.ok && detail) steps.log(detail.trimEnd());
      }
      for (const item of unit.names) progress.running.delete(item);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, units.length) }, worker));
  return { name, concurrency, ms: steps.now() - started, files: results };
}

/** Static steps name the check they realize; a failing finding is reported under the quality gate it belongs to. */
function staticFailures(steps: readonly StepResult[], policy: Policy): string[] {
  const failures: string[] = [];
  for (const step of steps)
    if (!step.ok) {
      const check = policy.checks.find(item => item.id === step.check);
      if (!check) {
        failures.push(`static ${step.name} failed`);
        continue;
      }
      if (!step.findings?.length) failures.push(`quality gate ${check.gate} (${check.id}): ${step.name} failed without a reported finding`);
      for (const finding of step.findings ?? [])
        failures.push(`quality gate ${gateOf(check, finding.rule)} (${check.id}): ${finding.rule} at ${finding.location}`);
    }
  return failures;
}

const isDocumentation = (policy: Policy, change: Change) => change.widened === undefined && change.files.every(file => matchesAny(file, policy.documentation));

/** Preconditions (deps, manifest, policy) → lock (ci/full) → budget clock → static → [selection] → lanes → report. */
export async function runTier(options: RunOptions, steps: Steps): Promise<Outcome> {
  const { tier } = options;
  const precondition = (message: string): Outcome => {
    steps.log(message);
    return { exitCode: 2, report: message };
  };
  const problems = await steps.checkDependencies();
  if (problems.length) return precondition(`DEPENDENCIES_MISMATCH: node_modules does not match package-lock.json; run \`npm ci\`.\n  ${problems.join('\n  ')}`);
  let manifest: Manifest, policy: Policy, levelOf: (file: string) => Level;
  try {
    manifest = await steps.loadManifest();
  } catch (error) {
    return precondition((error as Error).message);
  }
  try {
    policy = await steps.loadPolicy();
  } catch (error) {
    return precondition((error as Error).message);
  }
  try {
    levelOf = await steps.loadLevels();
  } catch (error) {
    return precondition((error as Error).message);
  }
  const mode = tier === 'ci' ? 'change' : tier === 'full' ? 'integral' : undefined;

  const lock = tier === 'fast' ? undefined : await steps.acquireLock(tier);
  try {
    const budgetMs = options.budgetMs ?? (mode === 'change' ? policy.budgetSeconds * 1000 : budgetsMs[tier]);
    const started = steps.now(),
      load = steps.loadAverage();
    const controller = new AbortController();
    const timer = budgetMs === undefined ? undefined : setTimeout(() => controller.abort(), budgetMs);
    const progress: Progress = { stage: 'static analysis', running: new Set() };
    let interrupted: string | undefined;
    const interrupt = () => {
      interrupted ??= `${progress.stage}${progress.running.size ? ` (in progress: ${[...progress.running].sort().join(', ')})` : ''}`;
      controller.abort();
    };
    if (options.interrupt?.aborted) interrupt();
    options.interrupt?.addEventListener('abort', interrupt, { once: true });
    const summary: RunSummary = {
      tier,
      lockWaitMs: lock?.waitedMs ?? 0,
      totalMs: 0,
      budgetMs,
      load: { start: load, end: load },
      static: [],
      lanes: [],
      quarantined: [],
      skippedSlow: [],
      filtered: options.filters.length > 0,
      failures: [],
    };
    let shared: { path: string; cleanup(): Promise<void> } | undefined;
    let plan: ValidationPlan | undefined;
    const outcomes: Record<string, 'passed' | 'failed' | 'not run'> = {};
    const selects = (id: string) => !controller.signal.aborted && plan?.entries.some(entry => entry.check.id === id && entry.decision === 'run') === true;
    /** A check step run outside the static stage: reported with the static steps, its findings under its quality gate. */
    const record = (step: StepResult) => {
      summary.static.push(step);
      if (!step.ok && step.output) steps.log(step.output.trimEnd());
      summary.failures.push(...staticFailures([step], policy));
      // A check of several units (a batch of features each) fails when any of them does.
      if (step.check) outcomes[step.check] = outcomes[step.check] === 'failed' || !step.ok ? 'failed' : 'passed';
    };
    try {
      const change = mode === 'change' ? await steps.changedSet(policy.base, comparedLists(policy)) : { files: [], deleted: [] };
      const documentationOnly = mode === 'change' && isDocumentation(policy, change);
      // A documentation-only plan needs no graph, so it is known before the static stage and narrows it to the checks it runs.
      const documentationChecks = documentationOnly
        ? planValidation('change', policy, change, undefined, [], undefined).entries.flatMap(entry => (entry.decision === 'run' ? [entry.check.id] : []))
        : 'all';
      const scoped =
        mode === 'change'
          ? Object.fromEntries(
              policy.checks
                .filter(check => check.scope === 'changed')
                .map(check => [check.id, changedScope(check, policy, change)] as const)
                .filter((item): item is [string, string[]] => item[1] !== 'whole'),
            )
          : undefined;
      const staticStarted = steps.now();
      summary.static = await steps.staticAnalysis(tier, controller.signal, documentationChecks, scoped);
      const staticMs = steps.now() - staticStarted;
      for (const step of summary.static) if (!step.ok && step.output) steps.log(step.output.trimEnd());
      summary.failures.push(...staticFailures(summary.static, policy));
      for (const step of summary.static) if (step.check) outcomes[step.check] = outcomes[step.check] === 'failed' || !step.ok ? 'failed' : 'passed';
      const listed = await steps.listTests();
      const timings = await steps.loadTimings();
      const sources = await steps.readTestSources();
      let features: string[] = [];
      const graph = summary.static.find(step => step.graph)?.graph;
      if (mode !== undefined) {
        plan =
          mode === 'change'
            ? planValidation(mode, policy, change, graph, listed, await steps.loadIntegral(), levelOf, sources)
            : planValidation(mode, policy, change, graph, listed, undefined, levelOf);
        if (selects('e2e-tests')) features = await steps.listFeatures();
        summary.validation = {
          plan,
          base: 'base' in change ? `${change.base}${change.compared ? ` (compared ${change.compared.slice(0, 12)})` : ''}` : undefined,
          estimatedSeconds: estimatedSeconds(plan, listed, { levelOf, manifest, sources, cpus: steps.cpus, timings, staticMs, features }),
          outcomes,
        };
        for (const entry of plan.entries)
          if (entry.decision === 'periodic' && entry.blocking)
            summary.failures.push(
              `periodic check ${entry.check.id} (quality gate ${entry.check.gate}) failed in the last integral validation` +
                ` at ${entry.last.commit ?? '?'}; this change verifies files in its scope, so its failure requires treatment`,
            );
        // An estimate over the budget is a warning, never a refusal: only the run reaching the budget stops the tests, as BUDGET_EXCEEDED.
        if (mode === 'change' && summary.validation.estimatedSeconds > policy.budgetSeconds)
          summary.validation.overBudget =
            `required validation is estimated at ${Math.round(summary.validation.estimatedSeconds)} s, over the ${policy.budgetSeconds} s budget;` +
            ` the tests still run, and a run still going at ${policy.budgetSeconds} s is aborted as BUDGET_EXCEEDED.`;
        // Commit messages reads the branch, not the files: it runs before the tests, and its failure stops validation by change like a static one.
        if (selects('commit-messages')) {
          progress.stage = 'commit-messages';
          record(await steps.commitMessages(policy.base));
        }
        // Dependency vulnerabilities runs before the tests when the plan selects it; its failure stops validation by change like a static one.
        if (selects('vulnerabilities')) {
          progress.stage = 'vulnerabilities';
          record(await steps.audit(controller.signal));
        }
      }
      const proceed = !controller.signal.aborted && (mode === 'integral' || !summary.failures.length);
      if (proceed) {
        progress.stage = 'test preparation';
        // fast: the unit level (a filter, a convenience that is never a gate, may still reach any level); ci: the plan's affected
        // tests of each level; full: every test.
        const testEntries = (plan?.entries ?? []).filter(entry => entry.check.scope === 'affected-tests');
        const selected =
          mode === 'change'
            ? [...new Set(testEntries.flatMap(entry => (entry.decision === 'run' ? entry.files : [])))].sort()
            : mode === undefined && !options.filters.length
              ? listed.filter(file => levelOf(file) === 'unit')
              : listed;
        const files = options.filters.length ? selected.filter(file => options.filters.some(filter => file.includes(filter))) : selected;
        const lanePlan = planLanes(tier, files, manifest, steps.cpus, timings, steps.lacking, new Set(plan?.editedTests ?? []));
        summary.quarantined = lanePlan.quarantined;
        summary.unsupported = lanePlan.unsupported;
        summary.skippedSlow = lanePlan.skippedSlow;
        summary.skippedFull = lanePlan.skippedFull;
        summary.fullEdited = lanePlan.fullEdited;
        summary.fullEditedLeftOut = lanePlan.fullEditedLeftOut;
        shared = await steps.runDirectory();
        const run: FileRun = { shared: shared.path, ...(budgetMs === undefined ? {} : { deadline: started + budgetMs }) };
        // The files of each batch group (batchGroupOf) share a process per batch, one unit of the parallel lane each, placed by the sum of
        // their files' last times.
        const batchPlan = planBatches(lanePlan.parallel, batchGroupOf(levelOf, manifest, sources), lanePlan.concurrency, timings);
        const testUnits = (pass: Pass) =>
          [...batchPlan.batches.map(batch => batchUnit(batch, pass)), ...batchPlan.alone.map(file => fileUnit(file, pass))].sort((a, b) => b.cost - a.cost);
        const firstPass: Pass = { steps, run, signal: controller.signal, timings, overheads: new Map() };
        // The features of in-process scenarios run in batches, by the same rule as the test files', one Cucumber run each: one more unit of
        // the parallel lane, placed by the sum of its features' last times and the last overhead of a run as the costliest files (first when
        // one has none). Each feature's time is saved under its path, beside the test files'.
        const parallel = testUnits(firstPass);
        const featureBatches = planBatches(features, () => 'features', lanePlan.concurrency, timings);
        for (const batch of [...featureBatches.batches.map(item => item.files), ...featureBatches.alone.map(feature => [feature])]) {
          const unit: LaneUnit = {
            names: batch,
            cost: batch.reduce((sum, feature) => sum + (timings[feature] ?? Infinity), timings[batchOverheadKey('features')] ?? 0),
            run: async () => {
              const step = await steps.e2e('e2e-tests', run, controller.signal, batch);
              steps.log(resultLine(step.ok, step.ms, `${batch.join(' ')} (e2e-tests, ${step.name})`));
              record({ ...step, name: `${step.name} ${batch.join(' ')}` });
              Object.assign(timings, step.features);
              // The setup and loading of the run are in no feature's time: the run's own, measured when it passed.
              const featuresMs = Object.values(step.features ?? {}).reduce((sum, ms) => sum + ms, 0);
              if (step.ok) firstPass.overheads.set('features', [...(firstPass.overheads.get('features') ?? []), Math.max(0, step.ms - featuresMs)]);
              return [];
            },
          };
          const at = parallel.findIndex(item => item.cost < unit.cost);
          parallel.splice(at === -1 ? parallel.length : at, 0, unit);
        }
        const first = [
          await lane('parallel', parallel, lanePlan.concurrency, steps, controller.signal, progress),
          await lane(
            'serial',
            lanePlan.serial.map(file => fileUnit(file, firstPass)),
            1,
            steps,
            controller.signal,
            progress,
          ),
        ];
        summary.lanes.push(...first);
        // Each group's overhead is the mean of its batches tonight: the estimates add it to each batch of the group.
        const batchOverheadMs = Object.fromEntries(
          [...firstPass.overheads].map(([group, values]) => [group, values.reduce((sum, ms) => sum + ms, 0) / values.length]),
        ) as Partial<Record<BatchGroup, number>>;
        const firstOk = first.every(item => item.files.every(file => file.ok));
        const failedFirst = new Set(first.flatMap(item => item.files.filter(file => !file.ok).map(file => file.file)));
        if (mode === 'change')
          for (const entry of testEntries)
            if (entry.decision === 'run') outcomes[entry.check.id] = entry.files.some(file => failedFirst.has(file)) ? 'failed' : 'passed';
        if (mode === 'integral') outcomes['integral-pass'] = firstOk ? 'passed' : 'failed';
        // A declared family runs inside the integral pass; its periodic check is the outcome of its files there.
        for (const check of mode === 'integral' ? policy.checks.filter(item => item.familyRoots) : []) {
          const family = first.flatMap(item => item.files).filter(file => matchesAny(file.file, check.appliesTo));
          if (family.length) outcomes[check.id] = family.every(file => file.ok) ? 'passed' : 'failed';
        }
        if (tier === 'full') {
          const seed = options.seed ?? Math.floor(Math.random() * 2 ** 31);
          summary.seed = seed;
          const random: Pass = { ...firstPass, run: { ...run, randomSeed: seed }, overheads: new Map() };
          const second = [
            await lane('random-parallel', shuffle(testUnits(random), seed), lanePlan.concurrency, steps, controller.signal, progress),
            await lane(
              'random-serial',
              shuffle(lanePlan.serial, seed).map(file => fileUnit(file, random)),
              1,
              steps,
              controller.signal,
              progress,
            ),
          ];
          summary.lanes.push(...second);
          outcomes['random-order'] = second.every(item => item.files.every(file => file.ok)) ? 'passed' : 'failed';
        }
        // Each failing file is reported under the quality gate of its level (the random-order pass under its own periodic check).
        const levelCheck = (file: string) => policy.checks.find(check => check.scope === 'affected-tests' && check.level === levelOf(file));
        for (const item of summary.lanes)
          for (const result of item.files) {
            if (!result.pastDeadline && !result.noResult) timings[result.file] = result.ms;
            if (result.ok) continue;
            const check = item.name.startsWith('random') ? policy.checks.find(entry => entry.id === 'random-order') : levelCheck(result.file);
            const failure = (result.pastDeadline && result.output) || result.failure || `${result.file} failed`;
            summary.failures.push(check ? `quality gate ${check.gate} (${check.id}): ${failure}` : failure);
          }
        for (const [group, ms] of Object.entries(batchOverheadMs)) timings[batchOverheadKey(group as BatchGroup)] = ms;
        if (!summary.filtered && !controller.signal.aborted) await steps.saveTimings(timings);
        // Only tonight's first pass: never the times of a validation by change, measured under the day's load.
        // A file without a result (its batch ended first) has no time: unmeasured, not 0 s.
        const measured = Object.fromEntries(first.flatMap(item => item.files.flatMap(file => (file.noResult ? [] : [[file.file, file.ms]]))));
        if (selects('e2e-release')) {
          progress.stage = 'e2e-release';
          record(await steps.e2e('e2e-release', run, controller.signal));
        }
        if (selects('go-tests')) {
          progress.stage = 'go-tests';
          record(await steps.goTests(controller.signal));
        }
        // The canonical changes are planned as validation by change would plan them, with tonight's graph and times; nothing runs.
        // Each Cucumber run's time, measured in tonight's lanes, is one unit of each estimate that selects the scenarios; a judged canonical change over its limit fails the check.
        progress.stage = 'after the test lanes';
        if (selects('canonical-change-cost')) {
          const sentinelStarted = steps.now();
          const judged = judgeCanonicalChanges({
            policy,
            graph,
            tests: listed,
            levelOf,
            sources,
            manifest,
            cpus: steps.cpus,
            measured,
            staticSteps: summary.static,
            staticMs,
            scenariosMs: summary.static.filter(step => step.check === 'e2e-tests').map(step => step.ms),
            batchOverheadMs,
          });
          record({
            name: 'canonical-change-cost',
            ms: steps.now() - sentinelStarted,
            ok: !judged.findings.length,
            check: 'canonical-change-cost',
            findings: judged.findings,
            section: judged.section,
          });
        }
        if (selects('test-file-cost')) {
          const judged = judgeTestFileCost({ policy, manifest, measured, tolerated: await steps.loadFileCostTolerance() });
          record({ name: 'test-file-cost', ms: 0, ok: !judged.findings.length, check: 'test-file-cost', findings: judged.findings, section: judged.section });
        }
        // Mutation runs over the compiled tree the lanes ran on, after them: its mutants are killed by the unit level only.
        if (selects('mutation')) {
          progress.stage = 'mutation';
          record(await steps.mutation(controller.signal));
        }
      }
    } finally {
      if (timer) clearTimeout(timer);
      options.interrupt?.removeEventListener('abort', interrupt);
      await shared?.cleanup();
    }
    summary.totalMs = steps.now() - started;
    summary.load.end = steps.loadAverage();
    const exceeded =
      budgetExceeded(tier, summary.totalMs, budgetMs) ??
      (controller.signal.aborted && interrupted === undefined ? budgetExceeded(tier, Math.max(summary.totalMs, (budgetMs ?? 0) + 1), budgetMs) : undefined);
    if (exceeded) summary.failures.unshift(exceeded);
    if (interrupted !== undefined)
      summary.failures.unshift(
        `INTERRUPTED: tier ${tier} stopped by ${String(options.interrupt?.reason)} after ${seconds(summary.totalMs)} s, during ${interrupted}`,
      );
    if (mode === 'integral' && plan && !summary.filtered) {
      for (const entry of plan.entries) if (entry.decision === 'run' && !(entry.check.id in outcomes)) outcomes[entry.check.id] = 'not run';
      await steps.saveIntegral({
        policyVersion: plan.policyVersion,
        commit: await steps.headCommit(),
        finishedAt: new Date(steps.now()).toISOString(),
        checks: outcomes,
      });
    }
    const report = formatReport(summary);
    steps.log(report);
    const exitCode = summary.failures.length ? 1 : 0;
    return { exitCode, report };
  } finally {
    lock?.release();
  }
}
