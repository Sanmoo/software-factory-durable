import { mkdtemp, rm } from 'node:fs/promises';
import type { TestContext } from 'node:test';
import type { ToolContext } from '../../src/sandbox/index.js';

/**
 * What the cases that drive one command of a Builder or a Reviewer through the real owner share: the context of the Work, the binding that
 * qualifies the copy of a truncated output, and the private temporary directory the native tool spills to. The native tool reads TMPDIR at
 * each call, so a case swaps it and its cleanup restores it, keeping the spill of one case away from the next.
 */
export const context: ToolContext = {
  workId: 'copy-work',
  executionId: 'copy-exec',
  invocationId: 'copy-inv',
  role: 'builder',
  environmentRef: 'copy-env',
  bootRef: 'copy-boot',
  phaseId: 'copy-phase',
};
export const qualified = { copyOutput: true, profileOrigin: 'factory-lambda-ssh-channel-v1' as const };
export async function privateTemporary(t: TestContext) {
  const root = await mkdtemp('/tmp/n145-');
  const previous = process.env.TMPDIR;
  process.env.TMPDIR = root;
  t.after(async () => {
    if (previous === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previous;
    await rm(root, { recursive: true, force: true });
  });
}
