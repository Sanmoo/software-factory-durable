import { checkpointCommitSubject, checkpointRefusalCodes, factoryCommitIdentity, type CheckpointOutcome } from '../../contracts/index.js';
import { branchPattern, gitCredentialHelper, guestRepositoryDirectory, quote } from './guest-programs.js';
import type { GuestExecRequest, LambdaChannel } from './transport.js';

/**
 * The checkpoint: ONE fixed program the host runs in the guest over the boot's channel when nobody is left to commit what the Builder
 * left in the workspace of an environment that is still alive. It commits every tracked change and every untracked file that Git does not
 * ignore under the Factory's own identity, applies the stash entries on top of that commit, and pushes the result to the Work branch;
 * the agent chooses neither the program nor its parameters.
 *
 * A workspace with nothing left uncommitted is published as it is, with no commit of the Factory. The answer names the commits of HEAD the
 * push published that origin did not have (the Builder's), so that the next boot never takes them as approved by a review round.
 *
 * What the repository configures (hooks, signing, a filesystem monitor) never runs here. The content is scanned BEFORE anything is
 * committed: a secret in the lines the checkpoint would add refuses it, naming the files and never the secret, and nothing leaves the
 * guest. A stash entry that does not apply on top of the checkpoint is left out of it, never versioned half applied (no conflict marker is
 * ever committed): the checkpoint of the rest is published and the answer names what was left out, for the Factory to record as a loss.
 * Only when nothing of the workspace could be committed is there no checkpoint to publish, and an entry that does not apply refuses it.
 *
 * Credential: the Builder's own grant reaches the one `git push` through the process environment only (`FACTORY_GIT_TOKEN`, an in-memory
 * credential helper on that command line), as in every other fixed program; it is written to no file, remote URL or script.
 * Not run in a real guest yet: exercised with the local bash and git against a temporary clone.
 */
const commitPattern = /^[0-9a-f]{40}$/;
/** The push must end inside the bound the host puts on the whole program. */
const pushSeconds = 60;
export const checkpointSeconds = 180;
/** How many commits of the Builder the answer names: the oldest ones the push publishes; the rest stay in the history it points at. */
export const checkpointCommitLimit = 32;
/** The longest detail a refusal gives: what it names (the files that hold a secret) is cut to it, so that no refusal is too long to be read as the refusal it is. */
const detailLimit = 300;

/** What may precede the `sk-` of a key: `sk-` also ends words ("task-", "risk-"), and a long hyphenated name is no key. */
const keyStart = '(^|[^A-Za-z0-9_-])';
/**
 * Extended regular expression of what must never be versioned: the token formats of the providers the Factory works with and private
 * key blocks. Deliberately not a generic "looks like a password" rule: a false finding costs the work a checkpoint would have saved.
 */
export const secretPattern = [
  'gh[pousr]_[A-Za-z0-9]{36,}',
  'github_pat_[A-Za-z0-9_]{50,}',
  '(AKIA|ASIA)[0-9A-Z]{16}',
  '-----BEGIN ([A-Z0-9]+ )*PRIVATE KEY-----',
  'xox[abprs]-[A-Za-z0-9-]{10,}',
  `${keyStart}sk-ant-[A-Za-z0-9_-]{20,}`,
  `${keyStart}sk-(proj-)?[A-Za-z0-9_-]{40,}`,
  'AIza[0-9A-Za-z_-]{35}',
  'glpat-[A-Za-z0-9_-]{20,}',
  'npm_[A-Za-z0-9]{36}',
].join('|');

export type CheckpointRequest = {
  remote: string;
  branch: string;
  /** The origin tip the push is leased on (`--force-with-lease`); null: no force, a fast-forward or the creation of the branch. */
  lease: string | null;
  /**
   * A commit Control knows is on origin (its own read of the Work branch, or the tip the guest saw there): the commits of HEAD that it
   * does not contain are the ones the push would publish, and they are scanned for secrets like the workspace. Null: the commits the guest
   * knows on no remote are scanned.
   */
  published: string | null;
  token: string;
  directory?: string;
};

const body =
  'Made by the Factory, not by the Builder: the Builder session ended while its environment was still alive. The work in this commit may be incomplete.';

/**
 * The files whose added lines hold a secret, or the push credential itself: counted and named, never quoted. The diff marks an added line
 * with `>` instead of `+`: the header of a diff begins with `+++`, and so does an added line whose text begins with `++ ` (the nested
 * commands of a shell trace), so filtering the header out by its look would let that line, and the secret in it, through.
 * `scan` reads what is staged; `scan_history` reads the commits of HEAD that origin does not have, which the push would publish too.
 */
const scan = [
  'flag() {',
  '  added=$(grep -a "^>")',
  '  if printf "%s\\n" "$added" | grep -a -E -q -e "$secrets" || printf "%s\\n" "$added" | grep -a -F -q -e "$FACTORY_GIT_TOKEN"; then',
  '    found=$((found + 1))',
  '    [ "$found" -gt 5 ] || names="$names $(printf "%s" "$1" | tr -c "A-Za-z0-9._/@+-" "?")"',
  '  fi',
  '}',
  'scan() {',
  '  found=0; names=',
  '  while IFS= read -r -d "" file; do',
  '    flag "$file" < <(g diff --cached -U0 --text --no-color --output-indicator-new=">" -- "$file")',
  '  done < <(g diff --cached --name-only -z --diff-filter=ACMR)',
  '  [ "$found" -eq 0 ]',
  '}',
  // A published commit the guest does not have (origin moved and the guest never fetched) is no bound: the remotes it knows are.
  'not_on_origin() { { [ -n "$published" ] && g rev-list --reverse HEAD "^$published" 2> /dev/null; } || g rev-list --reverse HEAD --not --remotes 2> /dev/null || true; }',
  'scan_history() {',
  '  found=0; names=',
  '  commits=$(not_on_origin)',
  '  for commit in $commits; do',
  '    parent=$(g rev-parse -q --verify "$commit^1") || parent=$(g hash-object -t tree /dev/null)',
  '    while IFS= read -r -d "" file; do',
  '      flag "$file" < <(g diff -U0 --text --no-color --output-indicator-new=">" "$parent" "$commit" -- "$file")',
  '    done < <(g diff --name-only -z --diff-filter=ACMR "$parent" "$commit")',
  '  done',
  '  [ "$found" -eq 0 ]',
  '}',
];

/** `null`: a value is not one the host places in a script. */
export function checkpointProgram({
  remote,
  branch,
  lease,
  published,
  token,
  directory = guestRepositoryDirectory,
}: CheckpointRequest): GuestExecRequest | null {
  const unsafe = !branchPattern.test(branch) || [lease, published].some(commit => commit !== null && !commitPattern.test(commit)) || token === '';
  if (unsafe || /[\u0000-\u001f\u007f]/.test(remote + directory) || remote.startsWith('-')) return null;
  const ref = `refs/heads/${branch}`;
  const leased = lease === null ? '' : `--force-with-lease=${ref}:${lease} `;
  return {
    program: 'checkpoint',
    environment: {
      FACTORY_GIT_TOKEN: token,
      GIT_TERMINAL_PROMPT: '0',
      GIT_AUTHOR_NAME: factoryCommitIdentity.name,
      GIT_AUTHOR_EMAIL: factoryCommitIdentity.email,
      GIT_COMMITTER_NAME: factoryCommitIdentity.name,
      GIT_COMMITTER_EMAIL: factoryCommitIdentity.email,
    },
    script: [
      'set -u',
      `cd ${quote(directory)} || exit 3`,
      `secrets=${quote(secretPattern)}`,
      `published=${published === null ? "''" : quote(published)}`,
      `subject=${quote(checkpointCommitSubject)}`,
      `limit=${checkpointCommitLimit}`,
      `body=${quote(body)}`,
      'g() { git -c core.hooksPath=/dev/null -c core.fsmonitor=false -c commit.gpgsign=false "$@"; }',
      `refuse() { printf 'CHECKPOINT refused %s %.${detailLimit}s\\n' "$1" "$2"; exit 0; }`,
      // Back to what the Builder left: nothing staged, nothing half applied.
      'undo() { g reset -q --hard; g clean -fdq; }',
      ...scan,
      // One commit holds everything: the first staged content creates it, what the stash entries add is folded into it.
      'made=0',
      'commit_staged() {',
      '  g diff --cached --quiet && return 0',
      '  if [ "$made" = 1 ]; then g commit -q --amend --no-edit --no-verify; else g commit -q --no-verify -m "$subject" -m "$body"; fi || return 1',
      '  made=1',
      '}',
      // Before anything is staged: a secret in what origin does not have yet refuses the checkpoint, and the workspace stays as it was.
      'scan_history || refuse SECRET_FOUND "$found file(s) with a possible secret in commits not on origin:$names"',
      // The commits of the Builder this push publishes: HEAD as the Builder left it, oldest first and bounded, before any commit of the Factory.
      'builder=$(not_on_origin | head -n "$limit" | tr "\\n" " " || true)',
      'builder=${builder% }',
      'g add -A -- . || { g reset -q; refuse COMMIT_FAILED "the workspace could not be staged"; }',
      'scan || { g reset -q; refuse SECRET_FOUND "$found file(s) with a possible secret:$names"; }',
      'commit_staged || { g reset -q; refuse COMMIT_FAILED "the checkpoint could not be committed"; }',
      // Oldest entry first; an entry that applied is dropped. One that does not apply is put back as it was and left for the end.
      'count=$(g stash list | grep -c .)',
      'i=$((count - 1)); skipped=0; unkept=; what=; was=',
      'while [ "$i" -ge 0 ]; do',
      '  if ! g stash apply -q "stash@{$i}" > /dev/null 2>&1; then',
      '    undo; skipped=$((skipped + 1)); unkept="${unkept:+$unkept, }$i"; i=$((i - 1)); continue',
      '  fi',
      '  g add -A -- . || { undo; refuse COMMIT_FAILED "the stash entry $i could not be staged"; }',
      '  scan || { undo; refuse SECRET_FOUND "$found file(s) with a possible secret in stash entry $i:$names"; }',
      '  commit_staged || { undo; refuse COMMIT_FAILED "the stash entry $i could not be committed"; }',
      '  g stash drop -q "stash@{$i}" > /dev/null',
      '  i=$((i - 1))',
      'done',
      'if [ "$skipped" -gt 0 ]; then',
      '  if [ "$skipped" -eq 1 ]; then noun=entry; verb=does; was=was; else noun=entries; verb=do; was=were; fi',
      '  what="stash $noun $unkept $verb not apply on top of the checkpoint"',
      '  [ "$made" = 1 ] || refuse STASH_CONFLICT "$what"',
      'fi',
      'head=$(g rev-parse --verify --quiet HEAD) || refuse COMMIT_FAILED "the workspace has no HEAD"',
      `helper=${quote(gitCredentialHelper)}`,
      `timeout ${pushSeconds} git -c credential.helper= -c "credential.helper=$helper" -c core.hooksPath=/dev/null push --quiet ${leased}-- ${quote(remote)} "HEAD:${ref}" > /dev/null 2>&1 || refuse PUSH_REJECTED "the Work branch did not take the checkpoint"`,
      // What did not apply goes only once the checkpoint is on the Work branch, so that the workspace ends without stash.
      '[ "$skipped" -eq 0 ] || g stash clear',
      // One answer line: the commit on the Work branch, whether the Factory made it, the commits of the Builder it published and what it left out.
      '[ "$made" = 0 ] || automatic=automatic',
      'answer="CHECKPOINT pushed $head${automatic:+ $automatic}${builder:+ commits $builder}"',
      '[ "$skipped" -eq 0 ] || answer="$answer unkept $(printf %.300s "$what and $was left out of it")"',
      'printf "%s\\n" "$answer"',
    ].join('\n'),
  };
}

const answer = new RegExp(
  `^CHECKPOINT (?:pushed ([0-9a-f]{40,64})( automatic)?(?: commits ([0-9a-f ,]{40,${checkpointCommitLimit * 65}}))?` +
    `(?: unkept ([^\\n]{1,${detailLimit}}))?|refused ([A-Z_]{1,40}) ([^\\n]{0,${detailLimit}}))$`,
  'm',
);
/**
 * The one answer line as the outcome it says: the commit the push published (whether the Factory made it, and the commits of the Builder
 * the same push published), or the refusal with its own code.
 */
function answered(match: RegExpExecArray): CheckpointOutcome {
  if (!match[1]) {
    const code = checkpointRefusalCodes.find(item => item === match[5]);
    return code ? { status: 'refused', code, detail: match[6]!.trim() } : { status: 'unavailable', code: 'CHECKPOINT_NOT_ANSWERED' };
  }
  const commits = match[3]?.trim().split(' ').filter(Boolean) ?? [];
  return {
    status: 'pushed',
    commit: match[1],
    ...(match[2] ? { automatic: true as const } : {}),
    ...(commits.length ? { commits } : {}),
    ...(match[4] ? { unkept: match[4].trim() } : {}),
  };
}
/** What the program did in the boot behind `channel`. Anything but its one answer line is no answer (never a guessed one). */
export async function runLambdaCheckpoint(channel: LambdaChannel, request: CheckpointRequest): Promise<CheckpointOutcome> {
  const program = checkpointProgram(request);
  if (!program) return { status: 'unavailable', code: 'CHECKPOINT_REQUEST_INVALID' };
  const result = await channel.exec(program, { signal: AbortSignal.timeout(checkpointSeconds * 1000) });
  if (result.status !== 'exited') return { status: 'unavailable', code: 'CHECKPOINT_CHANNEL_FAILED' };
  const match = result.exitCode === 0 ? answer.exec(result.stdout) : null;
  return !match ? { status: 'unavailable', code: 'CHECKPOINT_NOT_ANSWERED' } : answered(match);
}
