// The agent process of one Triager attempt in the tests on the Claude Code Harness: the real `runTriagerAgent`, as the fixed `triager`
// entrypoint runs it, over the attempt's shell of claude-code-triager.fixture instead of the confined one (no unit, no bubblewrap).
import { runTriagerAgent } from '../../src/workers/index.js';
import { attemptShell } from './claude-code-triager.fixture.js';

const [bootstrap, temporary] = process.argv.slice(2) as [string, string];
const lifetime = new AbortController();
for (const signal of ['SIGTERM', 'SIGINT'] as const) process.once(signal, () => lifetime.abort());
await runTriagerAgent(bootstrap, { signal: lifetime.signal, shell: async () => attemptShell(temporary) });
