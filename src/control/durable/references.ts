import { installationIn } from './documents.js';
import type { Session } from './store.js';

type Tx = Parameters<Parameters<Session['commit']>[0]>[0];

/**
 * Inside the caller's commit: the next installation-wide short reference of `prefix` (`Q-17`, short enough to type), never handed out
 * again. The counter of each prefix lives in the installation, whatever tracker the reference is told on.
 */
export async function nextSequencedRef(tx: Tx, prefix: string): Promise<string> {
  const document = await installationIn(tx);
  // Read back through the document: a fresh object assigned to it is recorded as it was then, so mutating it would be lost.
  document.references ??= {};
  const references = document.references;
  references[prefix] = (references[prefix] ?? 0) + 1;
  return `${prefix}-${references[prefix]}`;
}
