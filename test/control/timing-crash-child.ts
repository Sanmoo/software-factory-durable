// Child controller for the duration-after-crash tests of timeout-flow.test.ts: real Control + Pi Durable/SQLite with doubled boundaries and
// a controlled monotonic clock. It prints ACTIVE once the Builder Execution is running (with its last durable activity), then waits to be
// SIGKILLed: its monotonic origin dies with it, so the end of the Execution is never observed.
import { openControl } from '../../src/control/index.js';
import type { ListView } from '../../src/control/types.js';
import { githubDoubles, manualClock, remoteIssue, scope, type Remote } from './doubles.js';
import { budgetDoubles, executionClock } from './budget-doubles.js';

const storagePath = process.argv[2]!;
const world: Remote = { pulls: {}, issues: [remoteIssue(3)] };
const github = githubDoubles(world);
const time = manualClock();
const monotonic = executionClock();
// A timeout of 120 s; the controller is killed right after the start.
const doubles = budgetDoubles([{ kind: 'hang' }], { world, clock: monotonic.clock });
const control = await openControl({
  storagePath,
  runtimeInventory: 'empty',
  execution: doubles.ports,
  access: {
    tracker: github.tracker,
    repository: github.repository,
    repositories: [{ ...scope, timeoutSeconds: 120 }],
    sources: [{ tracker: 'github', repository: scope.repository, discover: true }],
  },
  polling: { intervalSeconds: 60, clock: time.clock },
});
void control.run(new AbortController().signal);
await time.sleeping();
for (;;) {
  const execution = ((await control.inspect({ kind: 'list' })) as ListView).works[0]?.execution;
  if (execution?.state === 'started') break;
  await new Promise(resolve => setTimeout(resolve, 5));
}
process.stdout.write('ACTIVE\n');
await new Promise(() => {});
