import { lstat, readdir, readFile, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { githubScratchPattern } from '../contracts/index.js';

export type RuntimeListing = {
  cache: { repositoryId: number | null; state: 'idle' | 'preparing' | 'unknown' }[];
  unknown: string[];
};
/** Sockets the controller (`control.sock`) and doctor (`factory.sock`) own in run/. */
const ownSockets = ['control.sock', 'factory.sock'];
const cacheState = z.object({ state: z.string() });
const listing = async (path: string) =>
  readdir(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return [] as string[];
    throw error;
  });

/** An own entry of run/ has the expected kind for its name and belongs to the process's user; a symlink never qualifies. */
async function ownRunEntry(path: string, name: string): Promise<boolean> {
  const kind = ownSockets.includes(name) ? 'socket' : githubScratchPattern.test(name) ? 'directory' : null;
  if (!kind) return false;
  const info = await lstat(path).catch(() => null);
  return !!info && info.uid === process.getuid?.() && (kind === 'socket' ? info.isSocket() : info.isDirectory());
}

/**
 * Ticket 26 (spec §5.2 boot step 3): read-only host inventory of the installation's own runtime resources, taken by the composition after the
 * exclusive lock and before the storage opens, even when every previous owner is dead. The per-repository host Git cache states tell where an interrupted fetch/clone may still run; anything else is reported as unknown, never ignored. Nothing is created,
 * changed, executed or followed.
 */
export async function inventoryRuntime(root: string): Promise<RuntimeListing> {
  const canonical = await realpath(root);
  // No adapter keeps its environments on the host (ADR 0017): whatever is under environments/ is unknown, never ignored.
  const unknown = (await listing(join(canonical, 'environments'))).sort().map(name => `environments/${name}`);
  const cache: RuntimeListing['cache'] = [];
  const git = join(canonical, 'cache', 'git');
  for (const name of (await listing(git)).sort()) {
    const match = /^([0-9]{1,20})\.state\.json$/.exec(name);
    if (!match) continue; // bare caches, locks and transient files are the cache layout itself, never activity
    let state: 'idle' | 'preparing' | 'unknown' = 'unknown';
    try {
      const info = await lstat(join(git, name));
      if (info.isFile() && !info.isSymbolicLink() && info.uid === process.getuid?.() && info.size <= 4096) {
        const parsed = cacheState.safeParse(JSON.parse(await readFile(join(git, name), 'utf8')));
        state = parsed.success ? (parsed.data.state === 'idle' ? 'idle' : 'preparing') : 'unknown';
      }
    } catch {
      state = 'unknown';
    }
    cache.push({ repositoryId: Number(match[1]), state });
  }
  // Own endpoints (an obsolete socket is inert: no process listens through a file) and the GitHub adapter's scratch directories are known; anything else in run/ is unknown, never ignored.
  for (const name of (await listing(join(canonical, 'run'))).sort()) {
    if (!(await ownRunEntry(join(canonical, 'run', name), name))) unknown.push(`run/${name}`);
  }
  return { cache, unknown };
}
