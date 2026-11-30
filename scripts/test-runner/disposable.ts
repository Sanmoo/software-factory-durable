// Disposable copies of the project for the rehearsal and the Gate Proofs: a git repository with the project's tracked and
// untracked files and a private node_modules (prepare-sdk refuses a shared one; a reflink copy where the filesystem allows).
// Its history is the project's history of HEAD (objects borrowed through alternates, never copied), so a check that reads
// history, like the Secrets quality gate, sees each finding at its real commit; the base commit on top carries the
// project's uncommitted changes and an optional fixture.
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export interface Copy {
  dir: string;
  edit(file: string, change: (text: string) => string): void;
  write(file: string, text: string): void;
  commit(message: string): void;
  remove(): void;
}

export function disposableCopy(project: string, name: string, fixture: (copy: Copy) => void = () => {}): Copy {
  const parent = join(process.env.XDG_CACHE_HOME || join(homedir(), '.cache'), 'sf-disposable');
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  const dir = mkdtempSync(join(parent, `${name}-`));
  const files = execFileSync('git', ['ls-files', '-co', '--exclude-standard', '-z'], { cwd: project, encoding: 'utf8' }).split('\0').filter(Boolean);
  for (const file of files) if (existsSync(join(project, file))) cpSync(join(project, file), join(dir, file), { recursive: true, verbatimSymlinks: true });
  execFileSync('cp', ['-a', '--reflink=auto', join(project, 'node_modules'), join(dir, 'node_modules')]);
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, stdio: 'ignore' });
  const copy: Copy = {
    dir,
    edit: (file, change) => {
      const before = readFileSync(join(dir, file), 'utf8'),
        after = change(before);
      if (after === before) throw new Error(`the edit of ${file} changed nothing`);
      writeFileSync(join(dir, file), after);
    },
    write: (file, text) => writeFileSync(join(dir, file), text),
    commit: message => {
      git('add', '-A');
      git('-c', 'user.name=disposable', '-c', 'user.email=disposable@example.invalid', 'commit', '-q', '--allow-empty', '-m', message);
    },
    remove: () => rmSync(dir, { recursive: true, force: true }),
  };
  const inProject = (...args: string[]) => execFileSync('git', args, { cwd: project, encoding: 'utf8' }).trim();
  const objects = join(inProject('rev-parse', '--path-format=absolute', '--git-common-dir'), 'objects');
  git('init', '-q', '-b', 'main');
  writeFileSync(join(dir, '.git/objects/info/alternates'), `${objects}\n`);
  git('update-ref', 'refs/heads/main', inProject('rev-parse', 'HEAD'));
  git('reset', '-q');
  writeFileSync(join(dir, '.git/info/exclude'), '.integral-result.json\n.mutation-incremental.json\n');
  fixture(copy);
  copy.commit('base');
  git('switch', '-q', '-c', 'change');
  return copy;
}

/** Builds `copy` once (tsc, the private SDK staging, tsc again), so clones of it start from a warm tree like a working checkout. */
export function warm(copy: Copy): Copy {
  const node = process.execPath;
  const tsc = () => {
    try {
      execFileSync(node, ['node_modules/typescript/bin/tsc', '-p', 'tsconfig.json', '--incremental'], { cwd: copy.dir, stdio: 'ignore' });
    } catch {
      /* the first pass fails until the SDK types are staged */
    }
  };
  tsc();
  execFileSync(node, ['dist/src/workers/sdk-profile.js'], { cwd: copy.dir, stdio: 'ignore' });
  execFileSync(node, ['dist/src/sandbox/gondolin-sdk-profile.js'], { cwd: copy.dir, stdio: 'ignore' });
  tsc();
  return copy;
}

/** Restores a copy's tracked and untracked files to its last commit (ignored build output stays warm). */
export function restore(copy: Copy): void {
  execFileSync('git', ['checkout', '-q', '--', '.'], { cwd: copy.dir, stdio: 'ignore' });
  execFileSync('git', ['clean', '-fdq'], { cwd: copy.dir, stdio: 'ignore' });
}
