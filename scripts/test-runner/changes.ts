// The change validation by change measures: files changed relative to the shared base (`VALIDATION_BASE`, else
// `origin/$FACTORY_BASE` when the Execution delivers it, else the policy's base), plus the working tree and untracked
// files. On the base branch itself (or detached at its tip), the change is what landed with the tip commit; any other
// branch compares against its merge base. Any part that cannot be established is reported as a widening reason, never
// read as "no change".
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Change } from './selection.ts';

type Git = (args: readonly string[]) => string | undefined;

export function gitIn(root: string): Git {
  return args => {
    try {
      return execFileSync('git', [...args], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 64 * 1024 * 1024 });
    } catch {
      return undefined;
    }
  };
}

const names = (output: string) => output.split('\0').filter(Boolean);

/** The comparison base of a change: `VALIDATION_BASE`, else `origin/$FACTORY_BASE` when the Execution delivers it, else the policy's base. */
export function comparisonBase(base: string, env: NodeJS.ProcessEnv): string {
  return env.VALIDATION_BASE || (env.FACTORY_BASE ? `origin/${env.FACTORY_BASE}` : base);
}
/** `lists`: the test lists whose text at the base a changed-entries scope compares (comparedLists); one it cannot read there widens. */
export function changedSet(
  root: string,
  base: string,
  git: Git = gitIn(root),
  lists: readonly string[] = [],
  env: NodeJS.ProcessEnv = {},
): Change & { base: string; compared?: string } {
  const comparison = comparisonBase(base, env);
  const head = git(['rev-parse', '--verify', '-q', 'HEAD^{commit}'])?.trim();
  if (!head) return { widened: 'HEAD does not resolve to a commit', base: comparison };
  const tip = git(['rev-parse', '--verify', '-q', `${comparison}^{commit}`])?.trim();
  if (!tip) return { widened: `the comparison base ${comparison} does not resolve`, base: comparison };
  let compared: string | undefined;
  const branch = git(['symbolic-ref', '-q', '--short', 'HEAD'])?.trim();
  if (tip === head && (branch === undefined || branch === comparison || comparison === `origin/${branch}`)) {
    compared = git(['rev-parse', '--verify', '-q', 'HEAD^1'])?.trim();
    if (!compared) return { widened: `HEAD is the tip of ${comparison} and has no earlier commit to compare against`, base: comparison };
  } else {
    compared = git(['merge-base', comparison, 'HEAD'])?.trim();
    if (!compared) return { widened: `HEAD shares no history with ${comparison}`, base: comparison };
  }
  const committed = git(['diff', '--name-only', '--no-renames', '-z', compared, 'HEAD']);
  const working = git(['diff', '--name-only', '--no-renames', '-z', 'HEAD']);
  const untracked = git(['ls-files', '--others', '--exclude-standard', '-z']);
  if (committed === undefined || working === undefined || untracked === undefined) return { widened: 'the changed files cannot be listed', base: comparison };
  const files = [...new Set([...names(committed), ...names(working), ...names(untracked)])].sort();
  const deleted = files.filter(file => !existsSync(join(root, file)));
  const texts: NonNullable<Change['lists']> = {};
  const changedLists: string[] = lists.filter(file => files.includes(file));
  for (const list of changedLists) {
    const text = git(['show', `${compared}:${list}`]);
    if (text === undefined) return { widened: `the base ${list} cannot be read at ${compared.slice(0, 12)}`, base: comparison };
    texts[list] = deleted.includes(list) ? { base: text } : { base: text, work: readFileSync(join(root, list), 'utf8') };
  }
  return { files, deleted, ...(Object.keys(texts).length ? { lists: texts } : {}), base: comparison, compared };
}
