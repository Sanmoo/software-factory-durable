import { constants } from 'node:fs';
import { access, lstat, readFile } from 'node:fs/promises';
import { join } from 'node:path';

/**
 * The rule of every credential file of the configuration, applied by each adapter to the `apiKeyFile` its profile names: the key is read
 * only from a private regular file of this account, under a private `credentials/`. `null` when it is missing, unreadable, empty or not
 * private. The value never leaves the adapter that asked for it.
 */
export async function readApiKey(root: string, file: string): Promise<string | null> {
  try {
    const path = join(root, file);
    const [info, parent] = [await lstat(path), await lstat(join(root, 'credentials'))];
    const own = (entry: typeof info) => entry.uid === process.getuid?.() && (entry.mode & 0o077) === 0 && !entry.isSymbolicLink();
    if (!info.isFile() || !own(info) || !parent.isDirectory() || !own(parent)) return null;
    await access(path, constants.R_OK);
    const key = (await readFile(path, 'utf8')).trim();
    return key.length > 0 && key.length <= 4096 && !/\s/.test(key) ? key : null;
  } catch {
    return null;
  }
}
