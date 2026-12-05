// The canonical change sentinel of the Validation cost quality gate: for each canonical change the policy declares, the same planner
// validation by change uses selects what it would run, and its wall clock is estimated from that night's measurements, running
// nothing: the static stage it runs, plus its selected tests spread over the machine's lanes, with the in-process scenarios as one more
// unit of the lanes when the plan selects them. A judged canonical change over its limit is a finding; one the policy does not judge
// (documentation) is only reported. Under each estimate, its costliest selected test files with the night's time and why each was selected.
// Pure: the runner passes the night's graph, test sources, times per test file and static steps.
// Beside it, the per-file limit (check test-file-cost): a test file validation by change can select (outside the full tier and every
// periodic family) fails over the limit with tonight's time; the files over it at adoption are tolerated one by one, each with the
// ticket that will reduce it, in scripts/test-runner/test-file-cost-tolerated.json, and an entry that fits again must go.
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
  /** Wall clock of tonight's in-process scenarios (check e2e-tests). */
  scenariosMs: number;
}

const seconds = (ms: number) => (ms / 1000).toFixed(1);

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
    // The longest unit first to the least loaded lane, as the lanes take them; the serial lane runs after the parallel one.
    const lanes = planLanes('ci', selected, input.manifest, input.cpus, measured);
    const scenarios = ids.has('e2e-tests');
    const units = [...lanes.parallel.map(file => measured[file] ?? 0), ...(scenarios ? [input.scenariosMs] : [])].sort((a, b) => b - a);
    const load = Array.from({ length: lanes.concurrency }, () => 0);
    for (const ms of units) load[load.indexOf(Math.min(...load))]! += ms;
    const testsMs = Math.max(...load) + lanes.serial.reduce((sum, file) => sum + (measured[file] ?? 0), 0);
    const totalMs = staticMs + testsMs;
    const over = totalMs > canonical.limitSeconds * 1000;
    if (over && canonical.judged)
      findings.push({
        rule: 'canonical-cost:over-limit',
        location: `${canonical.name}: estimated ${seconds(totalMs)} s, over the ${canonical.limitSeconds} s limit`,
      });
    rows.push(
      `  ${over ? 'over' : 'ok'} ${canonical.name}: ${seconds(totalMs)} s of ${canonical.limitSeconds} s${canonical.judged ? '' : ', report only'}` +
        ` (static ${seconds(staticMs)} s, tests ${seconds(testsMs)} s over ${selected.length} files${scenarios ? ' and the in-process scenarios' : ''}` +
        `${plan.widened ? `; widened: ${plan.widened}` : ''})`,
    );
    const roots = new Map(plan.composition?.flatMap(decision => (decision.trigger ? [[decision.test, decision.trigger.entrypoint]] : [])));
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
