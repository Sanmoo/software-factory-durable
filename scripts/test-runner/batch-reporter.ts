// The node:test reporter of a batch: several test files in one process. The TAP output does not say which file a passing case belongs
// to, so this reporter reads the file from each event. It appends one JSON line per file to FACTORY_TEST_BATCH_RESULTS as soon as the
// file's last top-level case ends (written synchronously, so a process that dies later keeps it), and a last line when the run ends.
// A file's time is the sum of its top-level cases: the start of the process and the loading of the files are not in it. Its output, when
// a case fails, is the TAP of its own events. Diagnostics of no file (an error after a case ended) go to stdout, for the batch's output.
import { appendFileSync } from 'node:fs';
import { tap } from 'node:test/reporters';
import type { Counts } from './lib.ts';

interface TestData {
  file?: string;
  nesting: number;
  skip?: unknown;
  todo?: unknown;
  message?: string;
  details?: { type?: string; duration_ms?: number; error?: { failureType?: string } };
}
interface TestEvent {
  type: string;
  data?: TestData;
}
interface FileState {
  open: number;
  ms: number;
  ok: boolean;
  counts: Counts;
  events: TestEvent[];
}

const summaryDiagnostic = /^(tests|suites|pass|fail|cancelled|skipped|todo|duration_ms) [\d.]+$/;

async function tapOf(events: readonly TestEvent[]): Promise<string> {
  let text = '';
  for await (const line of tap(events as never)) text += String(line);
  return text;
}

// The order of the checks follows node:test's own count of a finished case: skip and todo first, then cancelled, then failed.
function count(state: FileState, event: TestEvent, data: TestData) {
  if (data.details?.type === 'suite') return;
  const failure = data.details?.error?.failureType;
  state.counts.tests++;
  if (data.skip) state.counts.skipped++;
  else if (data.todo) state.counts.todo++;
  else if (failure === 'cancelledByParent' || failure === 'testTimeoutFailure') state.counts.cancelled++;
  else if (event.type === 'test:fail') state.counts.fail++;
  else state.counts.pass++;
}

export default async function* batchReporter(source: AsyncIterable<TestEvent>): AsyncGenerator<string> {
  const results = process.env.FACTORY_TEST_BATCH_RESULTS!;
  const files = new Map<string, FileState>();
  for await (const event of source) {
    const data = event.data;
    if (data?.file === undefined) {
      if (event.type === 'test:diagnostic' && data?.message && !summaryDiagnostic.test(data.message)) yield `# ${data.message}\n`;
      continue;
    }
    const state = files.get(data.file) ?? { open: 0, ms: 0, ok: true, counts: { tests: 0, pass: 0, fail: 0, cancelled: 0, skipped: 0, todo: 0 }, events: [] };
    files.set(data.file, state);
    state.events.push(event);
    // Every top-level case of a file is enqueued while the file loads, before any case runs, so the file ends when its last one does.
    if (event.type === 'test:enqueue' && data.nesting === 0) state.open++;
    if (event.type !== 'test:pass' && event.type !== 'test:fail') continue;
    count(state, event, data);
    if (event.type === 'test:fail' && !data.todo) state.ok = false;
    if (data.nesting !== 0) continue;
    state.ms += data.details?.duration_ms ?? 0;
    if (--state.open > 0) continue;
    const line = { file: data.file, ms: Math.round(state.ms), ok: state.ok, counts: state.counts, ...(state.ok ? {} : { output: await tapOf(state.events) }) };
    appendFileSync(results, JSON.stringify(line) + '\n');
    files.delete(data.file);
  }
  appendFileSync(results, JSON.stringify({ completed: true }) + '\n');
}
