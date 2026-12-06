// Child controller of recovery-crash.test.ts and review28-crash.test.ts: real Control + Pi Durable/SQLite + Records with the file-backed host double. It drives the
// polling clock until the requested cut point, prints CUT, then waits to be SIGKILLed: the process dies with the Execution in flight and its
// doubled boot left active (a survivor), exactly what the next controller boot must reconcile.
import { openControl } from '../../src/control/index.js';
import type { ListView } from '../../src/control/types.js';
import { githubDoubles, manualClock, remoteIssue, scope } from './doubles.js';
import { readHost, recoveryDoubles, type RecoveryScript } from './recovery-doubles.js';

const [dir, mode] = [process.argv[2]!, process.argv[3]!];
const scripts: Record<string, RecoveryScript[]> = {
  tool: [{ kind: 'hang' }],
  'review28-lost': [{ kind: 'handoff' }],
  'review28-lost-former': [{ kind: 'handoff' }],
  'review28-retry': [{ kind: 'handoff' }],
};
const doubles = recoveryDoubles(dir, scripts[mode]!, {
  capacity: 1,
  ...(mode === 'review28-lost-former' ? { review28: 'lost' as const, formerlyRequired: ['/workspace/checkout/a.ts'] } : {}),
  ...(mode === 'review28-lost' ? { review28: 'lost' as const } : mode === 'review28-retry' ? { review28: 'retry' as const } : {}),
});
const github = githubDoubles({ pulls: {}, issues: [remoteIssue(3)] });
const time = manualClock();
const control = await openControl({
  storagePath: `${dir}/control.sqlite`,
  runtimeInventory: 'empty',
  execution: doubles.ports,
  access: {
    tracker: github.tracker,
    repository: github.repository,
    repositories: [scope],
    sources: [{ tracker: 'github', repository: scope.repository, discover: true }],
  },
  polling: { intervalSeconds: 60, clock: time.clock },
});
void control.run(new AbortController().signal);
const reached = async () => {
  const works = ((await control.inspect({ kind: 'list' })) as ListView).works;
  const log = readHost(dir).log;
  // Partial review recovery cuts: Standards' complete opinion is in Records (notification lost) while both reviewers run; or Spec's retry is
  // recorded and waiting (the retry intent, with no reservation on the Work recoveries).
  if (mode.startsWith('review28-lost')) {
    const round = works[0]?.execution?.review?.rounds[0];
    return round?.reviewers.spec.state === 'started' && round.reviewers.standards.state === 'started' && log.some(item => item.kind === 'opinion-recorded');
  }
  if (mode === 'review28-retry') {
    const spec = works[0]?.execution?.review?.rounds[0]?.reviewers.spec;
    return spec?.attempt === 2 && spec.state === 'requested' && log.some(item => item.kind === 'activate-reviewer');
  }
  return works.length > 0 && works.every(work => work.execution?.state === 'started');
};
for (;;) {
  if (await reached()) break;
  if (time.isSleeping()) time.advance();
  await new Promise(resolve => setTimeout(resolve, 5));
}
process.stdout.write('CUT\n');
await new Promise(() => {});
