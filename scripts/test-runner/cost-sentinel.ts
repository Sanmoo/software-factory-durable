// The canonical change sentinel of the Validation cost quality gate: for each canonical change the policy declares, the same planner
// validation by change uses selects what it would run, and its wall clock is estimated from that night's measurements, running
// nothing: the static stage it runs, plus its selected tests spread over the machine's lanes. An estimate over the limit is reported, never failing the run.
// Under each estimate, its costliest selected test files with the night's time and why the planner selected each.
// Pure: the runner passes the night's graph, test sources, times per test file and static steps.
import { concurrencyFor, planLanes, type Manifest, type StepResult } from './lib.ts';
import { matchesAny, planValidation, type Graph, type Level, type Policy } from './selection.ts';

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
}

const seconds = (ms: number) => (ms / 1000).toFixed(1);
/** How many of each canonical change's selected test files the report lists, costliest first. */
const costliest = 5;

export function judgeCanonicalChanges(input: SentinelInput): { findings: { rule: string; location: string }[]; section: string[] } {
  const { policy, measured } = input;
  const check = policy.checks.find(item => item.canonicalChanges)!;
  const limitMs = check.limitSeconds! * 1000;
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
    // The longest file first to the least loaded lane, as the lanes take them; the serial lane runs after the parallel one.
    const lanes = planLanes('ci', selected, input.manifest, input.cpus, measured);
    const load = Array.from({ length: lanes.concurrency }, () => 0);
    for (const file of lanes.parallel) load[load.indexOf(Math.min(...load))]! += measured[file] ?? 0;
    const testsMs = Math.max(...load) + lanes.serial.reduce((sum, file) => sum + (measured[file] ?? 0), 0);
    const totalMs = staticMs + testsMs;
    const over = totalMs > limitMs;
    if (over)
      findings.push({
        rule: 'canonical-cost:over-limit',
        location: `${canonical.name}: estimated ${seconds(totalMs)} s, over the ${check.limitSeconds} s limit`,
      });
    rows.push(
      `  ${over ? 'over' : 'ok'} ${canonical.name}: ${seconds(totalMs)} s (static ${seconds(staticMs)} s, tests ${seconds(testsMs)} s over ${selected.length} files` +
        `${plan.widened ? `; widened: ${plan.widened}` : ''})`,
    );
    const roots = new Map(plan.composition?.flatMap(decision => (decision.trigger ? [[decision.test, decision.trigger.entrypoint]] : [])));
    const family = (file: string) => policy.checks.find(item => item.familyRoots && matchesAny(file, item.appliesTo))?.id;
    const why = (file: string) =>
      plan.widened ? 'widened' : roots.has(file) ? `composition root ${roots.get(file)}` : family(file) ? `family check ${family(file)}` : 'import graph';
    for (const file of [...selected].sort((a, b) => (measured[b] ?? 0) - (measured[a] ?? 0)).slice(0, costliest))
      rows.push(`    ${seconds(measured[file] ?? 0)} s ${file} (${why(file)})`);
  }
  return {
    findings,
    section: [
      `validation cost: canonical changes, estimated validation by change against the ${check.limitSeconds} s limit (nightly times, ${concurrencyFor('ci', input.cpus)} lanes)`,
      ...rows,
    ],
  };
}
