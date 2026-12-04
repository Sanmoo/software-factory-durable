import { constants } from 'node:fs';
import { lstat, mkdir, open } from 'node:fs/promises';

/**
 * The Gondolin work areas (`workspace`, `artifacts`, the checkout and what the Host puts in them) are traversed and read by the guest's
 * reviewer user, which is not their owner. They are this uid's, readable by others and NEVER group/other-writable; their privacy on the host
 * comes from the private environment directory above them. Every mode the controller creates with is masked by its umask `077`, so the
 * modes are set explicitly.
 */
const unsafe = (info: { uid: number; mode: number }) => info.uid !== process.getuid?.() || (info.mode & 0o022) !== 0;

/** A work area directory as it must be: a directory (never a symlink) of this uid that only its owner writes. */
export async function readableDirectory(path: string) {
  const info = await lstat(path);
  if (!info.isDirectory() || info.isSymbolicLink() || unsafe(info)) throw new Error('WORK_AREA_UNSAFE');
}

/** The same check on the opened directory (never followed), then its mode set to `0o755`: also brings in an area created owner-only. */
export async function shareDirectory(path: string) {
  const directory = await open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const info = await directory.stat();
    if (unsafe(info)) throw new Error('WORK_AREA_UNSAFE');
    if ((info.mode & 0o7777) !== 0o755) await directory.chmod(0o755);
  } finally {
    await directory.close();
  }
}

/** A NEW work area directory (exclusive), then shared. */
export async function createDirectory(path: string) {
  await mkdir(path, { mode: 0o700 });
  await shareDirectory(path);
}

/** A NEW file of a work area (exclusive, never followed), readable by others: `0o644`. */
export async function writeSharedFile(path: string, bytes: Uint8Array) {
  const file = await open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o644);
  try {
    await file.chmod(0o644);
    await file.writeFile(bytes);
  } finally {
    await file.close();
  }
}
