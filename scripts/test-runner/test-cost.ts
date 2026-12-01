// The test file ceiling of the Validation cost quality gate: a test file measured by the integral validation over 15 s fails,
// unless scripts/test-runner/test-cost-tolerated.json tolerates it with its recorded time and reason. The list is a ratchet: a
// tolerated file that worsens past 120% of its recorded time fails, and an entry whose file is no longer over the ceiling, or no
// longer exists, fails asking for its removal. Pure: the runner passes the times measured that night and the tolerance list.
// The 20% margin is a guess from a single measured night; changing it is a versioned decision.

export const ceilingMs = 15_000;
export const margin = 1.2;

export interface Entry {
  file: string;
  seconds: number;
  reason: string;
}

export function parseTestCostTolerance(value: unknown): Entry[] {
  const { schemaVersion, entries } = value as { schemaVersion?: unknown; entries?: unknown };
  if (schemaVersion !== 1 || !Array.isArray(entries)) throw new Error('TEST_COST_POLICY_INVALID: needs schemaVersion 1 and an entries list');
  const seen = new Set<string>();
  return entries.map((raw, index) => {
    const entry = raw as Record<string, unknown>;
    if (typeof entry.file !== 'string' || typeof entry.seconds !== 'number' || entry.seconds <= 0 || typeof entry.reason !== 'string' || !entry.reason.trim())
      throw new Error(`TEST_COST_POLICY_INVALID: entry ${index} needs file, the recorded seconds and the reason`);
    if (seen.has(entry.file)) throw new Error(`TEST_COST_POLICY_INVALID: duplicate entry for ${entry.file}`);
    seen.add(entry.file);
    return { file: entry.file, seconds: entry.seconds, reason: entry.reason };
  });
}

const seconds = (ms: number | undefined) => (ms === undefined ? '-' : `${(ms / 1000).toFixed(1)} s`);

/** Findings of the gate and its report section: every file over the ceiling or tolerated, with its state. */
export function judgeTestCost(
  measured: Readonly<Record<string, number>>,
  tolerated: readonly Entry[],
  exists: (file: string) => boolean,
): { findings: { rule: string; location: string }[]; section: string[] } {
  const findings: { rule: string; location: string }[] = [];
  const rows: string[] = [];
  const row = (state: string, file: string, recorded?: number) =>
    rows.push(`  ${state} ${file}: measured ${seconds(measured[file])}, recorded ${recorded === undefined ? '-' : `${recorded.toFixed(1)} s`}`);
  const entries = new Map(tolerated.map(entry => [entry.file, entry]));
  for (const [file, ms] of Object.entries(measured).sort(([a], [b]) => a.localeCompare(b)))
    if (ms > ceilingMs && !entries.has(file)) {
      findings.push({ rule: 'test-cost:over-ceiling', location: `${file}: ${seconds(ms)}, over the ${ceilingMs / 1000} s ceiling and not tolerated` });
      row('new', file);
    }
  for (const entry of [...tolerated].sort((a, b) => a.file.localeCompare(b.file))) {
    const ms = measured[entry.file];
    if (!exists(entry.file)) {
      findings.push({ rule: 'test-cost:missing-file', location: `${entry.file}: no such test file; remove its entry` });
      row('must leave', entry.file, entry.seconds);
    } else if (ms === undefined) row('not measured', entry.file, entry.seconds);
    else if (ms <= ceilingMs) {
      findings.push({
        rule: 'test-cost:under-ceiling',
        location: `${entry.file}: ${seconds(ms)}, not over the ${ceilingMs / 1000} s ceiling now; remove its entry`,
      });
      row('must leave', entry.file, entry.seconds);
    } else if (ms > entry.seconds * 1000 * margin) {
      findings.push({
        rule: 'test-cost:worsened',
        location: `${entry.file}: ${seconds(ms)}, over ${Math.round(margin * 100)}% of the recorded ${entry.seconds.toFixed(1)} s`,
      });
      row('worsened', entry.file, entry.seconds);
    } else row('tolerated', entry.file, entry.seconds);
  }
  return { findings, section: [`validation cost: test files over the ${ceilingMs / 1000} s ceiling (nightly times)`, ...rows] };
}
