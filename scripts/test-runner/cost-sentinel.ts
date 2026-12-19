// The canonical change sentinel of the Validation cost quality gate: for each canonical change the policy declares, the same planner
// validation by change uses selects what it would run, and its wall clock is estimated from that night's measurements, running
// nothing: the static stage it runs, plus its selected tests spread over the machine's lanes, with each Cucumber run of in-process scenarios
// (a batch of features) as one more unit of the lanes when the plan selects them. A judged canonical change over its limit is a finding;
// one the policy does not judge (documentation) is only reported. Under each estimate, its costliest selected test files with the night's
// time and why each was selected.
// Pure: the runner passes the night's graph, test sources, times per test file and static steps.
// Beside it, the per-file limit (check test-file-cost): a test file validation by change can select (outside the full tier and every
// periodic family) fails over the limit with tonight's time; the files over it at adoption are tolerated one by one, each with the
// ticket that will reduce it, in scripts/test-runner/test-file-cost-tolerated.json, and an entry that fits again must go.
// The budget pre-check of validation by change (estimatedSeconds) estimates its own plan over the same lanes, before any test starts.
import {
  batchGroupOf,
  batchOverheadKey,
  concurrencyFor,
  planBatches,
  planLanes,
  seconds,
  type BatchGroup,
  type LanePlan,
  type Manifest,
  type StepResult,
} from './lib.ts';
import { matchesAny, planValidation, type Graph, type Level, type Policy, type ValidationPlan } from './selection.ts';

export interface SentinelInput {
  policy: Policy;
  graph: Graph | undefined;
  tests: readonly string[];
  levelOf?: (file: string) => Level;
  sources: ReadonlyMap<string, string>;
  manifest: Manifest;
  cpus: number;
  /** Milliseconds per test file, measured by tonight's first pass. */
  measured: Readonly<Record<string, number>>;
  staticSteps: readonly StepResult[];
  /** Wall clock of tonight's whole static stage. */
  staticMs: number;
  /** Wall clock of each Cucumber run (a batch of features) of tonight's in-process scenarios (check e2e-tests). */
  scenariosMs: readonly number[];
  /** What a batch of test files of each group took tonight beyond its files' own times (the process start and the loading of its modules). */
  batchOverheadMs: Readonly<Partial<Record<BatchGroup, number>>>;
}

export interface ToleratedFileCost {
  file: string;
  ticket: string;
  reason?: string;
}

export function parseFileCostTolerance(value: unknown): ToleratedFileCost[] {
  const { schemaVersion, files } = value as { schemaVersion?: unknown; files?: unknown };
  const valid = (entry: unknown) => {
    const { file, ticket } = (entry ?? {}) as Record<string, unknown>;
    return typeof file === 'string' && /^test\/.+\.test\.ts$/.test(file) && typeof ticket === 'string' && /^#\d+$/.test(ticket);
  };
  if (schemaVersion !== 1 || !Array.isArray(files) || !files.every(valid))
    throw new Error('FILE_COST_POLICY_INVALID: needs schemaVersion 1 and a files list, each a test file with the ticket (#n) that will reduce it');
  const entries = files as ToleratedFileCost[];
  const duplicate = entries.find((entry, index) => entries.findIndex(other => other.file === entry.file) !== index);
  if (duplicate) throw new Error(`FILE_COST_POLICY_INVALID: duplicate entry for ${duplicate.file}`);
  return entries;
}

export function judgeTestFileCost(input: {
  policy: Policy;
  manifest: Manifest;
  /** Milliseconds per test file, measured by tonight's first pass. */
  measured: Readonly<Record<string, number>>;
  tolerated: readonly ToleratedFileCost[];
}): { findings: { rule: string; location: string }[]; section: string[] } {
  const { policy, manifest, measured, tolerated } = input;
  const limit = policy.checks.find(item => item.id === 'test-file-cost')!.fileLimitSeconds!;
  const families = policy.checks.filter(item => item.familyRoots);
  const selectable = (file: string) => !manifest.get(file)?.full && !families.some(family => matchesAny(file, family.appliesTo));
  const over = Object.keys(measured)
    .filter(file => selectable(file) && measured[file]! > limit * 1000)
    .sort((a, b) => measured[b]! - measured[a]!);
  const ticketOf = new Map(tolerated.map(entry => [entry.file, entry.ticket]));
  const findings = over
    .filter(file => !ticketOf.has(file))
    .map(file => ({ rule: 'file-cost:over-limit', location: `${file}: ${seconds(measured[file]!)} s tonight, over the ${limit} s limit` }));
  for (const { file, ticket } of tolerated)
    if (!over.includes(file))
      findings.push({
        rule: 'file-cost:stale-entry',
        location: `${file} (${ticket}): ${
          measured[file] === undefined || !selectable(file)
            ? 'not judged tonight (not measured, full tier or a family)'
            : `${seconds(measured[file])} s tonight, within the ${limit} s limit`
        }; remove its entry`,
      });
  return {
    findings,
    section: [
      `validation cost: test files validation by change can select, against the ${limit} s limit per file (nightly times)`,
      ...over.map(
        file => `  ${ticketOf.has(file) ? 'tolerated' : 'over'} ${seconds(measured[file]!)} s ${file}${ticketOf.has(file) ? ` (${ticketOf.get(file)})` : ''}`,
      ),
    ],
  };
}

/**
 * Estimated wall clock of the lanes: the longest unit first to the least loaded parallel lane, as the lanes take them, `units` (the
 * in-process scenarios) and the batches of each group (`groupOf`; the sum of their files each plus the group's measured overhead, batched by
 * `timings` as the run batches them) among the parallel files; the serial lane runs after the parallel one.
 */
function lanesMs(
  plan: LanePlan,
  costOf: (file: string) => number,
  units: readonly number[],
  groupOf: (file: string) => BatchGroup | undefined,
  timings: Readonly<Record<string, number>>,
  overheadOf: (group: BatchGroup) => number,
): number {
  const { batches, alone } = planBatches(plan.parallel, groupOf, plan.concurrency, timings);
  const batchMs = batches.map(batch => batch.files.reduce((total, file) => total + costOf(file), overheadOf(batch.group)));
  const costs = [...batchMs, ...alone.map(costOf), ...units].sort((a, b) => b - a);
  const load = Array.from({ length: plan.concurrency }, () => 0);
  for (const ms of costs) load[load.indexOf(Math.min(...load))]! += ms;
  return Math.max(...load) + plan.serial.reduce((sum, file) => sum + costOf(file), 0);
}

/** What the estimate of validation by change reads besides the plan: the lanes as the run plans them, the last times, the static stage. */
export interface EstimateInput {
  levelOf?: (file: string) => Level;
  manifest: Manifest;
  /** The test sources, read for the files that swap a module and so run alone. */
  sources: ReadonlyMap<string, string>;
  cpus: number;
  /** Milliseconds of the last measurement per test file and per scenario feature, and of each group's batch overhead (batchOverheadKey). */
  timings: Readonly<Record<string, number>>;
  /** The scenario features, run in batches of the lanes when the plan selects the in-process scenarios. */
  features: readonly string[];
  /** Wall clock of the static stage, already run when the estimate is made. */
  staticMs: number;
}

/**
 * Estimated seconds of validation by change, as the canonical change sentinel estimates it: the static stage, then Dependency
 * vulnerabilities and the Go tests alone when selected, then the selected tests and the batches of scenario features spread over the lanes. A
 * file or feature without a last time costs its declared share: an affected-tests check's costSeconds over its level's tests, e2e-tests'
 * over the features. Each batch, of test files or of features, also costs its group's last measured overhead (none before the first).
 */
export function estimatedSeconds(plan: ValidationPlan, tests: readonly string[], input: EstimateInput): number {
  const { levelOf = () => 'integration', timings } = input;
  const declared = new Map<string, number>();
  let featureMs: Record<string, number> = {},
    serialMs = 0;
  for (const entry of plan.entries) {
    if (entry.decision !== 'run') continue;
    const declaredMs = entry.check.costSeconds * 1000;
    if (entry.check.scope === 'affected-tests') {
      const pool = entry.check.level ? tests.filter(file => levelOf(file) === entry.check.level).length : tests.length;
      for (const file of entry.files) if (!declared.has(file)) declared.set(file, declaredMs / pool);
    } else if (entry.check.id === 'e2e-tests')
      featureMs = Object.fromEntries(input.features.map(feature => [feature, timings[feature] ?? declaredMs / input.features.length]));
    else if (entry.check.id === 'vulnerabilities' || entry.check.id === 'go-tests') serialMs += declaredMs;
  }
  const lanes = planLanes('ci', [...declared.keys()], input.manifest, input.cpus, timings);
  const groupOf = batchGroupOf(levelOf, input.manifest, input.sources);
  const overheadOf = (group: BatchGroup) => timings[batchOverheadKey(group)] ?? 0;
  const features = planBatches(Object.keys(featureMs), () => 'features', lanes.concurrency, featureMs);
  const units = [...features.batches.map(batch => batch.files), ...features.alone.map(feature => [feature])].map(batch =>
    batch.reduce((sum, feature) => sum + featureMs[feature]!, overheadOf('features')),
  );
  return (input.staticMs + serialMs + lanesMs(lanes, file => timings[file] ?? declared.get(file)!, units, groupOf, timings, overheadOf)) / 1000;
}

/** How many of each canonical change's selected test files the report lists, costliest first. */
const costliest = 5;

export function judgeCanonicalChanges(input: SentinelInput): { findings: { rule: string; location: string }[]; section: string[] } {
  const { policy, measured } = input;
  const check = policy.checks.find(item => item.canonicalChanges)!;
  const findings: { rule: string; location: string }[] = [];
  const rows: string[] = [];
  for (const canonical of check.canonicalChanges!) {
    const change = { files: canonical.files, deleted: [] };
    const plan = planValidation('change', policy, change, input.graph, input.tests, undefined, input.levelOf, input.sources);
    const running = plan.entries.flatMap(entry => (entry.decision === 'run' ? [entry] : []));
    const selected = [...new Set(running.flatMap(entry => (entry.check.scope === 'affected-tests' ? entry.files : [])))];
    // A documentation-only change runs just its few static checks, in parallel; any other change, the whole static stage.
    const documentation = canonical.files.every(file => matchesAny(file, policy.documentation));
    const ids = new Set(running.map(entry => entry.check.id));
    const staticMs = documentation
      ? Math.max(0, ...input.staticSteps.filter(step => step.check !== undefined && ids.has(step.check)).map(step => step.ms))
      : input.staticMs;
    const scenarios = ids.has('e2e-tests');
    const lanes = planLanes('ci', selected, input.manifest, input.cpus, measured);
    const groupOf = batchGroupOf(input.levelOf ?? (() => 'integration'), input.manifest, input.sources);
    const overheadOf = (group: BatchGroup) => input.batchOverheadMs[group] ?? 0;
    const testsMs = lanesMs(lanes, file => measured[file] ?? 0, scenarios ? input.scenariosMs : [], groupOf, measured, overheadOf);
    const totalMs = staticMs + testsMs;
    const over = totalMs > canonical.limitSeconds * 1000;
    if (over && canonical.judged)
      findings.push({
        rule: 'canonical-cost:over-limit',
        location: `${canonical.name}: estimated ${seconds(totalMs)} s, over the ${canonical.limitSeconds} s limit`,
      });
    rows.push(
      `  ${over ? 'over' : 'ok'} ${canonical.name}: ${seconds(totalMs)} s of ${canonical.limitSeconds} s${canonical.judged ? '' : ', report only'}` +
        ` (static ${seconds(staticMs)} s, tests ${seconds(testsMs)} s over ${selected.length} files${scenarios ? ` and ${input.scenariosMs.length} scenario runs` : ''}` +
        `${plan.widened ? `; widened: ${plan.widened}` : ''})`,
    );
    const roots = new Map(
      plan.composition?.flatMap(decision =>
        decision.trigger ? [[decision.test, decision.trigger.reason === 'root' ? decision.trigger.entrypoint : decision.trigger.reason]] : [],
      ),
    );
    const why = (file: string) => (plan.widened ? 'widened' : roots.has(file) ? `composition root ${roots.get(file)}` : 'import graph');
    for (const file of [...selected].sort((a, b) => (measured[b] ?? 0) - (measured[a] ?? 0)).slice(0, costliest))
      rows.push(`    ${seconds(measured[file] ?? 0)} s ${file} (${why(file)})`);
  }
  return {
    findings,
    section: [
      `validation cost: canonical changes, estimated validation by change against the limit of each (nightly times, ${concurrencyFor('ci', input.cpus)} lanes)`,
      ...rows,
    ],
  };
}
