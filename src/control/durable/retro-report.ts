// The Retro reports stored in the installation data (`<data>/retro-reports/<retro>.md`): one private Markdown file per Retro that launched the
// Retrospector and completed. Confined file operations (private directory, regular files of this account, no symlink), atomic write, and the
// text built from the durable record. The Factory never sends a report: it only lives here and in the local operator view.

import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, readdir, rename, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import type { RetroRecord } from '../types.js';
import { retroReportText } from '../rules/retro-report.js';

/** The directory under the installation data that keeps the reports. */
export const retroReportsDirectoryName = 'retro-reports';
const retroIdentity = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const maxReportBytes = 16 * 1024 * 1024;
const missing = (error: unknown) => error instanceof Error && 'code' in error && error.code === 'ENOENT';

/** The reports of one installation data directory. */
export type RetroReports = {
  write(retro_id: string, text: string): Promise<void>;
  read(retro_id: string): Promise<string | null>;
  list(): Promise<string[]>;
  remove(retro_id: string): Promise<'removed' | 'absent' | 'failed'>;
};

async function privateDirectory(path: string, create: boolean) {
  if (create) await mkdir(path, { recursive: true, mode: 0o700 });
  const info = await lstat(path);
  if (!info.isDirectory() || info.isSymbolicLink() || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0)
    throw new Error('RETRO_REPORT_DIRECTORY_UNSAFE');
}

async function syncDirectory(path: string) {
  const handle = await open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

const reportPath = (directory: string, retro_id: string) => join(directory, `${retro_id}.md`);

async function readReport(directory: string, retro_id: string): Promise<string | null> {
  if (!retroIdentity.test(retro_id)) return null;
  try {
    await privateDirectory(directory, false);
    const path = reportPath(directory, retro_id);
    const info = await lstat(path);
    if (!info.isFile() || info.isSymbolicLink() || info.uid !== process.getuid?.() || info.size > maxReportBytes) return null;
    const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      return (await handle.readFile()).toString('utf8');
    } finally {
      await handle.close().catch(() => {
        // The read result is already taken; a close that fails adds nothing to it.
      });
    }
  } catch {
    return null;
  }
}

/** The report store of one installation data directory. */
export function createRetroReports(dataRoot: string): RetroReports {
  const directory = join(dataRoot, retroReportsDirectoryName);
  return {
    async write(retro_id, text) {
      if (!retroIdentity.test(retro_id)) throw new Error('RETRO_REPORT_IDENTITY_INVALID');
      if (Buffer.byteLength(text) > maxReportBytes) throw new Error('RETRO_REPORT_TOO_LARGE');
      await privateDirectory(directory, true);
      const temporary = join(directory, `.${retro_id}.${randomUUID()}.tmp`);
      try {
        const handle = await open(temporary, 'wx', 0o600);
        try {
          await handle.writeFile(text, 'utf8');
          await handle.sync();
        } finally {
          await handle.close();
        }
        await rename(temporary, reportPath(directory, retro_id));
        await syncDirectory(directory);
      } catch (error) {
        await unlink(temporary).catch(() => {
          // The original failure is what reaches the caller; the leftover temporary is never read as a report.
        });
        throw error;
      }
    },
    read: retro_id => readReport(directory, retro_id),
    async list() {
      try {
        await privateDirectory(directory, false);
        const names = await readdir(directory);
        const found: string[] = [];
        for (const name of names) {
          const retro_id = name.endsWith('.md') ? name.slice(0, -3) : '';
          if (!retroIdentity.test(retro_id)) continue;
          const info = await lstat(reportPath(directory, retro_id));
          if (info.isFile() && !info.isSymbolicLink() && info.uid === process.getuid?.()) found.push(retro_id);
        }
        return found;
      } catch {
        return [];
      }
    },
    async remove(retro_id) {
      if (!retroIdentity.test(retro_id)) return 'failed';
      try {
        await privateDirectory(directory, false);
        const path = reportPath(directory, retro_id);
        const info = await lstat(path);
        if (!info.isFile() || info.isSymbolicLink() || info.uid !== process.getuid?.()) return 'failed';
        await unlink(path);
        await syncDirectory(directory).catch(() => {
          // The report is already unlinked; a sync that fails does not bring it back.
        });
        return 'removed';
      } catch (error) {
        return missing(error) ? 'absent' : 'failed';
      }
    },
  };
}

/** The Markdown of one Retro as its record and the release it ran on render it. */
export function retroReportTextOf(retro: RetroRecord, release: string | null): string {
  return retroReportText({
    retro_id: retro.retro_id,
    repository: retro.repository,
    date: retro.startedAt ?? retro.endedAt ?? retro.registeredAt,
    ...(retro.endedAt ? { completedAt: retro.endedAt } : {}),
    release,
    works: retro.works.map(work => ({
      work_id: work.work_id,
      ticket: work.ticket,
      state: work.state,
      reference: work.reference,
      ...(work.admittedAt === undefined ? {} : { admittedAt: work.admittedAt }),
      ...(work.endedAt === undefined ? {} : { endedAt: work.endedAt }),
    })),
    candidates: retro.candidates.map(candidate => ({
      destination: candidate.destination,
      audience: candidate.audience,
      category: candidate.category,
      title: candidate.title,
      text: candidate.text,
      works: candidate.works,
      publication: candidate.publication,
    })),
    rejected: retro.rejectedCandidates,
  });
}
