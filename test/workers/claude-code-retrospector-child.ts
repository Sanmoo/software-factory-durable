// The agent process of one Retrospector attempt in the tests on the Claude Code Harness: the real `runRetrospectorAgent`, as the fixed
// `retrospector` entrypoint runs it, over the attempt's shell of claude-code-retrospector.fixture instead of the confined one.
import { runRetrospectorAgent } from '../../src/workers/index.js';
import { attemptShell } from './claude-code-retrospector.fixture.js';

const [bootstrap, temporary] = process.argv.slice(2) as [string, string];
const lifetime = new AbortController();
for (const signal of ['SIGTERM', 'SIGINT'] as const) process.once(signal, () => lifetime.abort());
await runRetrospectorAgent(bootstrap, { signal: lifetime.signal, shell: async () => attemptShell(temporary) });
