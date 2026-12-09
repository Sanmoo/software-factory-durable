import * as harness from '../../src/workers/harness/index.js';
import { executeSession } from '../../src/workers/worker-session.js';
import { startWorker, type Invocation } from '../../src/workers/worker-start.js';

/** A Pi session by import, each activation started as the worker process starts it: its start receipt through the Harness module first. */
export function createWorkerSession(options: Parameters<typeof executeSession>[0]) {
  return {
    async activate(invocation: Invocation) {
      const snapshot = { ...invocation, copyOutput: invocation.copyOutput === true };
      const receipt = await startWorker(options.profile, options.records, snapshot, harness);
      return executeSession(options, snapshot, receipt);
    },
  };
}
