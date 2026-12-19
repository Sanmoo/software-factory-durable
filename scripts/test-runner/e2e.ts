// The E2E tests quality gate: what one Cucumber run over features/ says, read from its message stream (NDJSON). Pure, so the rules that
// keep a run from passing without proving anything are tested (test/runner/scenario-executor.test.ts runs them over real Cucumber runs).
import type { StepResult } from './lib.ts';
import type { E2ECheck } from './runner.ts';

type Timestamp = { seconds: number; nanos: number };
type Location = { line: number };
type StepList = { steps: { id: string; location: Location }[] };
interface Message {
  gherkinDocument?: { uri: string; feature?: { children: { scenario?: StepList; background?: StepList }[] } };
  pickle?: { id: string; uri: string; name: string; location: Location; steps: { id: string; text: string; astNodeIds: string[] }[] };
  testCase?: { id: string; pickleId: string; testSteps: { id: string; pickleStepId?: string }[] };
  testCaseStarted?: { id: string; testCaseId: string; timestamp: Timestamp };
  testStepFinished?: { testCaseStartedId: string; testStepId: string; testStepResult: { status: string; message?: string } };
  testCaseFinished?: { testCaseStartedId: string; timestamp: Timestamp };
}

const seconds = (time: Timestamp) => time.seconds + time.nanos / 1e9;
/** A step that did not pass makes the scenario fail; SKIPPED is only what follows such a step. */
const failing = new Set(['FAILED', 'UNDEFINED', 'PENDING', 'AMBIGUOUS', 'UNKNOWN']);

export interface E2ERun {
  /** The Cucumber process: its exit code, its combined output and its wall clock. */
  code: number | null;
  output: string;
  ms: number;
  /** Its message stream, empty when it wrote none. */
  messages: string;
}

/**
 * The check's step: green only when Cucumber exited zero, ran at least one scenario and no step of any scenario failed, was undefined,
 * pending or ambiguous. Each finding is located at the step (`features/x.feature:line`); a scenario's time goes to the report.
 */
export function e2eResult(run: E2ERun, check: E2ECheck = 'e2e-tests'): StepResult {
  const messages = run.messages
    .split('\n')
    .filter(Boolean)
    .map(line => JSON.parse(line) as Message);
  const stepLines = new Map<string, number>();
  const documents = messages.flatMap(message => (message.gherkinDocument ? [message.gherkinDocument] : []));
  for (const document of documents)
    for (const child of document.feature?.children ?? [])
      for (const step of [...(child.background?.steps ?? []), ...(child.scenario?.steps ?? [])]) stepLines.set(step.id, step.location.line);
  const pickles = new Map(messages.flatMap(message => (message.pickle ? [[message.pickle.id, message.pickle] as const] : [])));
  const cases = new Map(messages.flatMap(message => (message.testCase ? [[message.testCase.id, message.testCase] as const] : [])));
  const started = new Map(messages.flatMap(message => (message.testCaseStarted ? [[message.testCaseStarted.id, message.testCaseStarted] as const] : [])));
  const pickleOf = (startedId: string) => pickles.get(cases.get(started.get(startedId)?.testCaseId ?? '')?.pickleId ?? '');

  const findings: { rule: string; location: string }[] = [];
  for (const { testStepFinished: finished } of messages) {
    if (!finished || !failing.has(finished.testStepResult.status)) continue;
    const pickle = pickleOf(finished.testCaseStartedId);
    const testCase = cases.get(started.get(finished.testCaseStartedId)?.testCaseId ?? '');
    const pickleStep = pickle?.steps.find(step => step.id === testCase?.testSteps.find(item => item.id === finished.testStepId)?.pickleStepId);
    // A hook (the world that does not come up, the end of the scenario) is located at its scenario.
    const line = pickleStep ? stepLines.get(pickleStep.astNodeIds[0] ?? '') : pickle?.location.line;
    const why = (finished.testStepResult.message ?? '').split('\n')[0]!.slice(0, 300);
    findings.push({
      rule: `e2e:${finished.testStepResult.status.toLowerCase()}`,
      location: `${pickle?.uri ?? '?'}:${line ?? '?'} ${pickleStep ? pickleStep.text : 'hook'}${why ? ` — ${why}` : ''}`,
    });
  }
  const scenarios = messages.flatMap(message => (message.testCaseFinished ? [message.testCaseFinished] : []));
  // A run that broke before or between scenarios (steps that do not load) names its first line of output; a clean run of nothing is empty.
  const broken = {
    rule: 'e2e:not-run',
    location:
      run.output
        .split('\n')
        .find(line => line.trim())
        ?.trim() ?? `exit ${run.code}`,
  };
  if (!scenarios.length) findings.push(run.code === 0 ? { rule: 'e2e:no-scenarios', location: 'features/' } : broken);
  else if (run.code !== 0 && !findings.length) findings.push(broken);

  const timed = scenarios.map(finished => {
    const pickle = pickleOf(finished.testCaseStartedId);
    const ms = (seconds(finished.timestamp) - seconds(started.get(finished.testCaseStartedId)!.timestamp)) * 1000;
    return { ms, uri: pickle?.uri ?? '?', line: `  scenario ${(ms / 1000).toFixed(2)} s ${pickle?.uri}:${pickle?.location.line} ${pickle?.name}` };
  });
  const setupMs = Math.max(0, run.ms - timed.reduce((sum, item) => sum + item.ms, 0));
  // A feature's time is the sum of its scenarios: the setup and loading of the run are the run's, reported once. A feature the run read
  // and ran no scenario of (all left out by the tags) costs nothing.
  const byFeature = new Map<string, typeof timed>();
  for (const item of timed) byFeature.set(item.uri, [...(byFeature.get(item.uri) ?? []), item]);
  const features = Object.fromEntries([
    ...documents.map(document => [document.uri, 0] as const),
    ...[...byFeature].map(([uri, items]) => [uri, items.reduce((sum, item) => sum + item.ms, 0)] as const),
  ]);
  return {
    name: `cucumber (${scenarios.length} scenarios)`,
    ms: run.ms,
    ok: run.code === 0 && !findings.length,
    check,
    findings,
    output: findings.length ? `${findings.map(f => `${f.rule}: ${f.location}`).join('\n')}\n${run.output}` : '',
    features,
    section: [
      `e2e: ${scenarios.length} scenarios; suite setup and loading ${(setupMs / 1000).toFixed(2)} s`,
      ...[...byFeature].flatMap(([uri, items]) => [
        `  feature ${(features[uri]! / 1000).toFixed(2)} s ${uri} (${items.length} scenarios)`,
        ...items.map(item => item.line),
      ]),
    ],
  };
}
