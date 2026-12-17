// The commit message rule (docs/guides/coding-standards.md, "Mensagens de commit") over the commits of a branch: those of
// merge-base(base, HEAD)..HEAD, merge commits left out, since git writes their subject. Node's standard library and git only, so the
// a CI job can run it with `node` and no installed dependency; as a program it prints one finding per line and exits non-zero.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { comparisonBase } from './changes.ts';

export const commitTypes = ['feat', 'fix', 'docs', 'refactor', 'perf', 'test', 'style', 'chore', 'build', 'ci', 'revert'] as const;
export const subjectLimit = 120;

export type CommitMessageRule = 'prefix' | 'length' | 'blank-line';
export interface CommitMessageFinding {
  sha: string;
  subject: string;
  rule: CommitMessageRule;
  detail: string;
}
/** The findings over the commits read, or why the commits cannot be established (never read as 0 commits). */
export type CommitMessageResult = { base: string; commits: number; findings: CommitMessageFinding[] } | { base: string; failure: string };

const prefix = new RegExp(`^(${commitTypes.join('|')})(\\([^()]+\\))?: \\S`);

function judge(sha: string, message: string): CommitMessageFinding[] {
  const lines = message.replace(/\n+$/, '').split('\n');
  const subject = lines[0] ?? '';
  const findings: CommitMessageFinding[] = [];
  const found = (rule: CommitMessageRule, detail: string) => findings.push({ sha, subject, rule, detail });
  if (!prefix.test(subject)) found('prefix', `the subject starts with type(optional scope): and a description, a type of ${commitTypes.join(', ')}`);
  const length = [...subject].length;
  if (length > subjectLimit) found('length', `the subject has at most ${subjectLimit} characters; it has ${length}`);
  if (lines.length > 1 && lines[1] !== '') found('blank-line', 'a blank line separates the body from the subject');
  return findings;
}

const gitIn = (root: string) => (args: readonly string[]) => {
  try {
    return execFileSync('git', [...args], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 64 * 1024 * 1024 });
  } catch {
    return undefined;
  }
};

export function checkCommitMessages(root: string, base: string): CommitMessageResult {
  const git = gitIn(root);
  if (!git(['rev-parse', '--verify', '-q', 'HEAD^{commit}'])) return { base, failure: 'HEAD does not resolve to a commit' };
  if (!git(['rev-parse', '--verify', '-q', `${base}^{commit}`])) return { base, failure: `the base ${base} does not resolve to a commit` };
  const mergeBase = git(['merge-base', base, 'HEAD'])?.trim();
  if (!mergeBase) return { base, failure: `HEAD shares no history with ${base}` };
  const log = git(['log', '--no-merges', '--reverse', '-z', '--format=%h%n%B', `${mergeBase}..HEAD`]);
  if (log === undefined) return { base, failure: `the commits since ${mergeBase.slice(0, 12)} cannot be listed` };
  const commits = log.split('\0').filter(Boolean);
  const findings = commits.flatMap(entry => {
    const newline = entry.indexOf('\n');
    return judge(entry.slice(0, newline), entry.slice(newline + 1));
  });
  return { base, commits: commits.length, findings };
}

/** One finding as the report and the program print it: short SHA, subject and the rule it breaks. */
export const describeFinding = (finding: CommitMessageFinding) => `${finding.sha} "${finding.subject}": ${finding.detail}`;

/** `node scripts/test-runner/commit-messages.ts [base]`: the base of validation by change when none is given. */
if (import.meta.url === `file://${process.argv[1]}`) {
  const root = process.cwd();
  const policyBase = () => (JSON.parse(readFileSync(join(root, 'scripts/test-runner/policy.json'), 'utf8')) as { base: string }).base;
  const result = checkCommitMessages(root, process.argv[2] || comparisonBase(policyBase(), process.env));
  if ('failure' in result) {
    console.log(`commit-message:base: ${result.failure}`);
    process.exitCode = 1;
  } else {
    console.log(`commit messages: ${result.commits} commits since the merge base with ${result.base}`);
    for (const finding of result.findings) console.log(`commit-message:${finding.rule}: ${describeFinding(finding)}`);
    process.exitCode = result.findings.length ? 1 : 0;
  }
}
