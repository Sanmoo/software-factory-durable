import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { truncateHead } from '#factory-pi-core/tools/truncate.js';
import { parseHandoffSummary } from '../../src/workers/handoff.js';
import { handoffProgram } from '../../src/workers/handoff-program.js';
import { reviewerReadLineBytes } from '../../src/workers/read-limits.js';

export { reviewerReadLineBytes };
/** The capture program as the Builder runs it: its line limit is the one of the Reviewer's read. */
export const handoffCaptureProgram = handoffProgram(reviewerReadLineBytes);

// A Work whose proposal is shaped like the Case that no Reviewer could read: six data files of one line each, from 14 to 64 thousand
// characters, under the directory the Case used. The lines are built here, so that no file of the repository holds one.
export const caseFiles = [
  ['compare-before.json', 63_585],
  ['compare-after.json', 63_584],
  ['show-page-1.json', 60_876],
  ['history-0.json', 16_653],
  ['history-50.json', 15_300],
  ['history-100.json', 14_199],
] as const;
export const diffOptions = ['--no-ext-diff', '--no-textconv', '--no-renames', '--no-color'];
export const caseDirectory = 'test/entrypoints/fixtures/base-merge-1096';

export const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    env: {
      PATH: '/usr/bin:/bin',
      HOME: cwd,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_AUTHOR_NAME: 'f',
      GIT_AUTHOR_EMAIL: 'f@x',
      GIT_COMMITTER_NAME: 'f',
      GIT_COMMITTER_EMAIL: 'f@x',
    },
  });

/** One line of exactly `bytes` ASCII characters (a JSON object, without a final newline), distinct from place to place. */
export function oneLine(bytes: number, seed = 0) {
  const head = '{"data":"';
  const tail = '"}';
  const body = Array.from({ length: bytes - head.length - tail.length }, (_, at) =>
    String.fromCharCode(97 + ((at * 7 + Math.floor(at / 26) + seed) % 26)),
  ).join('');
  return head + body + tail;
}

type Disposable = { after(fn: () => Promise<void>): void };

/** A local repository with a base commit and a Work branch that adds the six one-line files of the Case in one commit. */
export async function caseRepository(t: Disposable) {
  const dir = await mkdtemp(join(tmpdir(), 'long-line-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const checkout = join(dir, 'checkout');
  const artifacts = join(dir, 'artifacts');
  await mkdir(checkout, { recursive: true });
  await mkdir(artifacts);
  git(checkout, 'init', '-q', '-b', 'main');
  await writeFile(join(checkout, 'kept.txt'), 'kept\n');
  git(checkout, 'add', '.');
  git(checkout, 'commit', '-q', '-m', 'base');
  const base = git(checkout, 'rev-parse', 'HEAD').trim();
  git(checkout, 'checkout', '-q', '-b', 'factory/1223-cad87cf0');
  await mkdir(join(checkout, caseDirectory), { recursive: true });
  for (const [index, [name, bytes]] of caseFiles.entries()) await writeFile(join(checkout, caseDirectory, name), oneLine(bytes - 1, index) + '\n');
  await writeFile(join(checkout, 'src.ts'), 'export const short = 1;\n');
  git(checkout, 'add', '.');
  git(checkout, 'commit', '-q', '-m', 'test: fixtures of the case');
  return { dir, checkout, artifacts, base };
}

export type CaseRepository = Awaited<ReturnType<typeof caseRepository>>;

/** Runs the constant capture program, as the Builder's binding does, over the repository; the options are those of the `capture` mode. */
export function capture(f: Pick<CaseRepository, 'checkout' | 'artifacts' | 'base'>, round: number, options: string[] = [], lineBytes = reviewerReadLineBytes) {
  const stdout = execFileSync(
    '/usr/bin/python3',
    [
      '-I',
      '-S',
      '-c',
      lineBytes === reviewerReadLineBytes ? handoffCaptureProgram : handoffProgram(lineBytes),
      f.checkout,
      f.artifacts,
      String(round),
      f.base,
      '/workspace/checkout',
      '/artifacts',
      ...options,
    ],
    { encoding: 'utf8', stdio: 'pipe' },
  );
  return parseHandoffSummary(stdout, round, f.base, options[1] === undefined || options[1] === '-' ? undefined : options[1]);
}

/**
 * The windows a Reviewer reads a file with, the way the native read hands them out: from line 1, each next window starting where the one
 * before was truncated. `stuckAt` is the line a window cannot show at all (a line over the byte limit), where no later window can start.
 */
export function readWindows(text: string) {
  const lines = text.split('\n');
  const offsets: number[] = [];
  for (let offset = 1; offset <= lines.length;) {
    offsets.push(offset);
    const window = truncateHead(lines.slice(offset - 1).join('\n'));
    if (!window.truncated) return { offsets, stuckAt: null };
    if (window.outputLines === 0) return { offsets, stuckAt: offset };
    offset += window.outputLines;
  }
  return { offsets, stuckAt: null };
}

/** The mark that leads each continuation of a broken patch line. */
export const marker = /^<continuation of the line above, part (\d+) of (\d+)> /;
export const bytesOf = (line: string) => Buffer.byteLength(line, 'utf8');
/** The most bytes of any line of the text. */
export const longest = (text: string) => Math.max(...text.split('\n').map(bytesOf));
/** The text a patch had before its long lines were broken: each continuation joins the line above it, without its marker. */
export const joined = (patch: string) => {
  const lines: string[] = [];
  for (const line of patch.split('\n')) {
    const match = marker.exec(line);
    if (match && lines.length > 0) lines[lines.length - 1] += line.slice(match[0].length);
    else lines.push(line);
  }
  return lines.join('\n');
};
