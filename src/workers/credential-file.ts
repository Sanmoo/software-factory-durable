import { constants } from 'node:fs';
import { lstat, open, rename, rm, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { dirname, isAbsolute, join } from 'node:path';
import type { z } from 'zod';
import { privateSetupDirectory, privateSetupFile } from './factory-oauth.js';

/**
 * Reads an installation credential file a role names: a private (0600) regular file of this user, never followed through a link,
 * whose JSON is `schema`. Throws WORKER_CREDENTIAL_INVALID, never the value.
 */
export async function readCredentialFile<T>(path: string, schema: z.ZodType<T>): Promise<T> {
  const invalid = () => new Error('WORKER_CREDENTIAL_INVALID');
  if (!isAbsolute(path)) throw invalid();
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => {
    throw invalid();
  });
  try {
    const info = await file.stat();
    if (!info.isFile() || info.nlink !== 1 || info.uid !== process.getuid?.() || (info.mode & 0o777) !== 0o600 || info.size > 16384) throw invalid();
    const parsed = schema.safeParse(JSON.parse(await file.readFile('utf8')));
    if (!parsed.success) throw invalid();
    return parsed.data;
  } catch {
    throw invalid();
  } finally {
    await file.close();
  }
}

/**
 * Writes the installation credential file `relative` (0600) with `credential`. The root and its `credentials` directory must be private
 * (0700) directories of this user, with no link on the way; an existing file must be a private file of this user, which the new one
 * replaces. Throws `failure`, never the value.
 */
export async function saveCredentialFile(root: string, relative: string, credential: object, failure: string): Promise<void> {
  const path = join(root, relative);
  const temporary = join(dirname(path), `.credential-${randomUUID()}.json`);
  try {
    privateSetupDirectory(root);
    privateSetupDirectory(dirname(path));
    if (
      await lstat(path).then(
        () => true,
        () => false,
      )
    )
      privateSetupFile(path);
    await writeFile(temporary, JSON.stringify(credential) + '\n', { flag: 'wx', mode: 0o600 });
    privateSetupFile(temporary);
    await rename(temporary, path); // Replaces the file itself, never a link's target.
    privateSetupFile(path);
  } catch {
    await rm(temporary, { force: true });
    throw new Error(failure);
  }
}
