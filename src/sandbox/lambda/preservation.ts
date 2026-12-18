import { workflowsDirectory, type PreservationObservation } from '../../contracts/index.js';
import { branchPattern, gitCredentialHelper, guestRepositoryDirectory, quote } from './guest-programs.js';
import type { GuestExecRequest, LambdaChannel } from './transport.js';

/**
 * v2 ticket 07 (V2-06, proof G1): the preservation gate's observation. ONE fixed program the host runs in the guest over the boot's
 * channel: the agent chooses neither the program nor its parameters. It reports what the guest's checkout holds (its branch or a detached
 * HEAD, tracked changes, untracked files that are not ignored, stash entries, HEAD) and the tip of the Work branch as `origin` answers
 * `ls-remote` now; the local tracking ref is never read. The remote is the URL the HOST names, not whatever the guest's `origin` points to.
 *
 * Guest-attested: Control confirms the tip with its own read of `origin` before anything counts as preserved. The Git credential reaches
 * `git ls-remote` through the process environment only (`FACTORY_GIT_TOKEN`, an in-memory helper on that one command line; V2-24).
 * Not run in a real guest yet: exercised with the local bash and git against a temporary clone.
 */
export type PreservationRequest = {
  remote: string;
  branch: string;
  token: string;
  directory?: string;
  /**
   * The Execution's base commit, given when the repository does not let the Factory change workflows. The program then also
   * counts the paths under `.github/workflows/` changed in the commits the push would send: `<tip>..HEAD` when the guest holds the Work
   * branch tip `ls-remote` answered, `<base>..HEAD` when the branch does not exist on origin; `unknown` when origin did not answer, when
   * someone pushed a tip the guest never fetched (it cannot tell which commits origin already holds, and the remote check refuses that
   * HEAD anyway) or when the guest lacks the base.
   */
  workflowsBase?: string | undefined;
};
const commitName = /^[0-9a-f]{40,64}$/;

/** The lines that list the workflow paths of the commits to send, after `remote` is known; `base` is a commit name. */
const workflowsLines = (base: string) => [
  `base=${quote(base)}`,
  'case $remote in',
  '  unavailable) since= ;;',
  '  absent) since=$base ;;',
  '  *) if git cat-file -e "$remote^{commit}" 2>/dev/null; then since=$remote; else since= ; fi ;;',
  'esac',
  'if [ -n "$since" ] && git cat-file -e "$since^{commit}" 2>/dev/null; then',
  // One name per path a commit to send changes there (both sides of a rename); merge commits show no diff of their own.
  `  changed=$(git log --no-renames --format= --name-only "$since..HEAD" -- ${workflowsDirectory} | sort -u | grep -c .)`,
  '  workflows=" workflows=$changed since=$(git rev-parse "$since^{commit}")"',
  'else workflows=" workflows=unknown"; fi',
];

/** `null`: a value is not one the host places in a script. */
export function preservationGateProgram({
  remote,
  branch,
  token,
  directory = guestRepositoryDirectory,
  workflowsBase,
}: PreservationRequest): GuestExecRequest | null {
  if (!branchPattern.test(branch) || /[\u0000-\u001f\u007f]/.test(remote + directory) || remote.startsWith('-')) return null;
  if (workflowsBase !== undefined && !commitName.test(workflowsBase)) return null;
  const ref = `refs/heads/${branch}`;
  return {
    program: 'preservation-gate',
    environment: { FACTORY_GIT_TOKEN: token, GIT_TERMINAL_PROMPT: '0' },
    script: [
      'set -u',
      `cd ${quote(directory)} || exit 3`,
      'head=$(git rev-parse --verify --quiet HEAD) || exit 3',
      'branch=$(git symbolic-ref --quiet --short HEAD 2>/dev/null || true)',
      // One line per path (odd names are quoted by porcelain v1); `??` are untracked files that are not ignored.
      'status=$(git status --porcelain=v1 --untracked-files=all) || exit 3',
      "modified=$(printf '%s\\n' \"$status\" | grep -c -v -e '^??' -e '^$')",
      "untracked=$(printf '%s\\n' \"$status\" | grep -c '^??')",
      'stashes=$(git stash list | grep -c .)',
      `if listed=$(git -c credential.helper= -c credential.helper=${quote(gitCredentialHelper)} ls-remote -- ${quote(remote)} ${quote(ref)} 2>/dev/null); then`,
      `  tip=$(printf '%s\\n' "$listed" | awk -v ref=${quote(ref)} '$2 == ref { print $1; exit }')`,
      '  remote=${tip:-absent}',
      'else remote=unavailable; fi',
      ...(workflowsBase === undefined ? ['workflows='] : workflowsLines(workflowsBase)),
      'printf \'GATE head=%s modified=%s untracked=%s stashes=%s remote=%s branch=%s%s\\n\' "$head" "$modified" "$untracked" "$stashes" "$remote" "$branch" "$workflows"',
    ].join('\n'),
  };
}

const answer =
  /^GATE head=([0-9a-f]{40,64}) modified=([0-9]{1,9}) untracked=([0-9]{1,9}) stashes=([0-9]{1,9}) remote=([0-9a-f]{40,64}|absent|unavailable) branch=([^\s]{0,512})(?: workflows=(?:([0-9]{1,9}) since=([0-9a-f]{40,64})|(unknown)))?$/m;
/** The observation of the boot behind `channel`. Anything but the program's one answer line is no observation (never a guessed one). */
export async function observeLambdaPreservation(channel: LambdaChannel, request: PreservationRequest): Promise<PreservationObservation> {
  const program = preservationGateProgram(request);
  if (!program) return { status: 'unavailable', code: 'PRESERVATION_REQUEST_INVALID' };
  const result = await channel.exec(program);
  const match = result.status === 'exited' && result.exitCode === 0 ? answer.exec(result.stdout) : null;
  if (!match) return { status: 'unavailable', code: 'PRESERVATION_OBSERVATION_FAILED' };
  const remote = match[5]!;
  const workflows = match[7] !== undefined ? { workflows: { state: 'listed' as const, changed: Number(match[7]), since: match[8]! } } : {};
  return {
    status: 'observed',
    head: match[1]!,
    branch: match[6] || null,
    modified: Number(match[2]),
    untracked: Number(match[3]),
    stashes: Number(match[4]),
    remote: remote === 'absent' ? { state: 'absent' } : remote === 'unavailable' ? { state: 'unavailable' } : { state: 'present', sha: remote },
    ...workflows,
    ...(match[9] ? { workflows: { state: 'unknown' as const } } : {}),
  };
}
