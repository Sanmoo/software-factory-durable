import { lstat, readFile } from 'node:fs/promises';
import { configurationDocument } from './configuration-schema.js';

/**
 * A YAML file of the installation root as a document, or undefined when it is missing, not a regular file or not plain YAML. Every
 * reader of the installation's own files is this tolerant one, so a document nobody can read is a diagnostic the caller names and never a
 * crash. The wrapper keeps the distinction between a file that could not be read and a document whose content is `null`.
 */
export async function tolerantDocument(path: string): Promise<{ document: unknown } | undefined> {
  try {
    const info = await lstat(path);
    if (!info.isFile() || info.isSymbolicLink()) return undefined;
    return { document: configurationDocument(await readFile(path, 'utf8')) };
  } catch {
    // Parser diagnostics can contain the offending scalar (including a secret).
    return undefined;
  }
}
