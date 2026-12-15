// The result cache of the scans this runner does itself, one file at a time (Avoided terms, Lint suppressions): a file's result is
// reused only while its path and its content are the same and everything else that decides the result (`decides`: the parser, the
// scan's own code, its terms) is the same too. Anything stored that is not exactly that is ignored, so the file is scanned: a stale or
// damaged cache costs time and never hides a finding. Pure: the caller reads and writes the stored text.
import { createHash } from 'node:crypto';

const digest = (text: string) => createHash('sha256').update(text).digest('hex');

type Entries<T> = Record<string, { hash: string; result: T[] }>;

function entries<T>(stored: string | undefined, key: string): Entries<T> {
  try {
    const cache = JSON.parse(stored ?? '') as { key?: unknown; files?: unknown } | null;
    if (cache?.key === key && cache.files && typeof cache.files === 'object') return cache.files as Entries<T>;
  } catch {
    /* not a cache */
  }
  return {};
}

export function scanCache<T>(stored: string | undefined, decides: readonly string[]) {
  const key = digest(JSON.stringify(decides));
  const known = entries<T>(stored, key);
  const files: Entries<T> = {};
  return {
    /** The result of `file` with this `text`: the stored one for that very content, else what `scan` answers now. */
    result(file: string, text: string, scan: () => T[]): T[] {
      const hash = digest(text);
      const entry = Object.hasOwn(known, file) ? known[file] : undefined;
      const result = entry?.hash === hash && Array.isArray(entry.result) ? entry.result : scan();
      files[file] = { hash, result };
      return result;
    },
    /** What the next run reads: the files of this run only. */
    stored: () => JSON.stringify({ key, files }),
  };
}
