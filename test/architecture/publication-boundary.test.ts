import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { sourceShape } from './source-text.js';

// Ticket 14 static gate (spec §2/§9.1, Q7): the Builder publishes DIRECTLY in its guest; the controller has no push gateway/publisher, and
// there is no Git/gh wrapper, shell parser, effect-registration tool or special journal for push/PR creation.
async function sources(directory = 'src'): Promise<{ path: string; text: string }[]> {
  const result: { path: string; text: string }[] = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) result.push(...(await sources(path)));
    else if (entry.name.endsWith('.ts')) result.push({ path, text: await readFile(path, 'utf8') });
  }
  return result;
}

test('AC1/AC5: no controller push/PR-creation path, no Git/gh wrapper or shell parser for publication', async () => {
  const files = await sources();
  // Host git runs only to prepare/inspect the checkout, never to push. Heuristic (review LOW): ANY file that spawns a process and names
  // git (any path or a bare `git`) must not carry a push argument or a lease.
  const spawns = files.filter(
    item => /\b(execFile|execFileSync|spawn|spawnSync|exec|execSync|fork)\s*\(/.test(item.text) && /['"`](?:[^'"`\s]*\/)?git['"`]/.test(item.text),
  );
  assert.ok(
    spawns.some(item => item.path === 'src/sandbox/checkout.ts'),
    'the heuristic sees the known host git',
  );
  for (const file of spawns) assert.doesNotMatch(file.text, /['"`]push['"`]|--force-with-lease|\bgit push\b/, `${file.path}: host git never pushes`);
  // The only Host git files: the bare cache and its copies, the release build reading the Factory's OWN source metadata, and
  // the Sandbox's probe of the Host for the Investigation Environment, which only asks `git --version`.
  for (const file of spawns.filter(item => /['"`](?:\/usr\/bin\/)?git['"`]\s*,/.test(item.text))) {
    assert.ok(['src/sandbox/checkout.ts', 'src/entrypoints/release-build.ts', 'src/sandbox/investigation/host.ts'].includes(file.path), file.path);
  }
  // The controller's GitHub client writes to an ISSUE only: the comment (a Question, or the Verdict of a Triage publication) and the
  // three other writes of a Triage publication, each pinned below. No pulls/refs/contents writes.
  // Line breaks, indentation and trailing commas are the formatter's, not what this gate asserts (sourceShape).
  const github = sourceShape(files.find(item => item.path === 'src/platform/github/index.ts')!.text);
  assert.equal((github.match(/JSON\.stringify\(\{ body \}\)/g) ?? []).length, 1, 'the only POST body is the issue comment');
  assert.doesNotMatch(github, /\/pulls['`]|\/git\/refs|PUT/, 'no PR creation or ref write by the controller');
  // Two PATCHes: the `not_planned` closing of a Ticket issue by a Triage publication, and the base of a Stacked Work's own pull request
  // moved to the branch of the stack's top it joins next (its base only); never any other pull request field or a ref.
  assert.equal((github.match(/method: 'PATCH'/g) ?? []).length, 2, 'two PATCHes');
  assert.match(github, /input: JSON\.stringify\(\{ state: 'closed', state_reason: 'not_planned' \}\), method: 'PATCH'/, 'one closes an issue');
  assert.match(
    github,
    /endpoint: `\/repos\/\$\{scope\.repository\}\/pulls\/\$\{pullRequest\}`, input: JSON\.stringify\(\{ base \}\), method: 'PATCH'/,
    'the other moves the base of a pull request, and nothing else of it',
  );
  // Labels change by relative operation on one issue, never by replacing the set: ONE POST adds a label; each DELETE removes one label,
  // either for a Triage publication, for the admission label leaving the Ticket when a Work's cycle ends or for the declared-gate warning
  // label on the Work's own pull request, under its own single-use readiness-label grant.
  assert.equal((github.match(/JSON\.stringify\(\{ labels:/g) ?? []).length, 2, 'two label POSTs');
  assert.match(github, /endpoint: `\$\{issue\}\/labels`, input: JSON\.stringify\(\{ labels: \[write\.label\] \}\)/, 'which adds one label to an issue');
  assert.match(
    github,
    /present \? `\$\{issue\}\/labels` : `\$\{issue\}\/labels\/\$\{encodeURIComponent\(label\)\}`,/,
    'the gate label goes by relative operation too',
  );
  assert.equal((github.match(/method: 'DELETE'/g) ?? []).length, 3, 'three label DELETEs');
  assert.match(github, /endpoint: `\$\{issue\}\/labels\/\$\{encodeURIComponent\(write\.label\)\}`, method: 'DELETE'/, 'one removes a label by Triage');
  assert.match(
    github,
    /endpoint: `\/repos\/\$\{scope\.repository\}\/issues\/\$\{issueNumber\}\/labels\/\$\{encodeURIComponent\(label\)\}`, method: 'DELETE'/,
    'the other removes the admission label of one issue',
  );
  assert.match(github, /'readiness-label': \{ metadata: 'read', pull_requests: 'write' \}/, 'the gate label writes under its own reduced grant');
  // The CodeRepository contract stays read-only for the implementation publication.
  const repository = files.find(item => item.path === 'src/code-repository/index.ts')!.text;
  const contract = /export interface CodeRepository \{([\s\S]*?)\n\}/.exec(repository)![1]!;
  // `readPullRequest` is a GET-only read under the reduced `checks-read` grant (no write permission).
  // `setDraft` changes the draft/ready flag only, a controller effect decided by Control's readiness evaluation.
  // The declared-gate warning label of the own PR adds `setGateLabel` under its own reduced grant.
  assert.deepEqual(
    [...contract.matchAll(/^\s+(\w+)\(/gm)].map(match => match[1]),
    ['checkAccess', 'findPublication', 'readPullRequest', 'setDraft', 'setGateLabel'],
  );
  // The controller's only GraphQL documents are the two fixed draft mutations, (ticket 17) the atomic conditional deletion of the Work's OWN
  // delivered branch and (ticket 25) the operator-requested reopen of the Work's OWN pull request closed without merge; never review,
  // approval, merge or any other mutation.
  assert.deepEqual([...github.matchAll(/mutation\([^)]*\) \{ (\w+)\(input:/g)].map(match => match[1]).sort(), [
    'convertPullRequestToDraft',
    'markPullRequestReadyForReview',
    'reopenPullRequest',
    'updateRefs',
  ]);
  assert.match(github, /'pull-request-reopen': \{ metadata: 'read', pull_requests: 'write' \}/);
  assert.equal(
    (github.match(/issue\(scope, field === 'reopenPullRequest' \? 'pull-request-reopen' : 'readiness-write'\)/g) ?? []).length,
    1,
    'one fresh pull request mutation grant site',
  );
  // Ticket 17: updateRefs only deletes ONE ref conditionally (beforeOid, afterOid zero, force false), under the single-use branch-cleanup grant.
  // v2 ticket 12 (V2-02 Remover): the same closed deletion also takes ONE loss marker ref of the Factory's own namespace
  // (`refs/factory/lost/<work>/<boot>`, checked against the contract's pattern); every other name is a branch under `refs/heads/`, validated
  // by the one branch name rule of the contracts (`branchNamePattern`, #1103).
  assert.match(github, /refUpdates: \[\{ name, beforeOid, afterOid: '0'\.repeat\(40\), force: false \}\]/);
  assert.match(github, /import \{[^}]*\bbranchNamePattern\b[^}]*\} from '\.\.\/\.\.\/contracts\/index\.js';/, 'the shared branch name rule');
  assert.match(
    github,
    /const name = 'lostMarker' in input \? lostMarkerPattern\.test\(input\.lostMarker\) \? input\.lostMarker : null : branchNamePattern\.test\(input\.branch\) \? `refs\/heads\/\$\{input\.branch\}` : null;/,
  );
  assert.equal((github.match(/refUpdates: \[\{/g) ?? []).length, 1, 'one ref update site');
  assert.match(github, /'branch-cleanup': \{ metadata: 'read', contents: 'write', pull_requests: 'read' \}/);
  assert.equal((github.match(/issue\(scope, 'branch-cleanup'\)/g) ?? []).length, 1, 'one fresh cleanup grant site');
  assert.equal((github.match(/'POST', 'graphql'/g) ?? []).length, 1, 'one GraphQL call site');
  assert.doesNotMatch(github, /mergePullRequest|addPullRequestReview|submitPullRequestReview|approve|enablePullRequestAutoMerge|\/merge['`]|\/reviews['`]/i);
  // The two draft/ready mutations need Contents W besides Pull requests W on a private repository, so the set is fixed as it is.
  assert.match(github, /'readiness-write': \{ metadata: 'read', contents: 'write', pull_requests: 'write' \}/);
  const reader = files.find(item => item.path === 'src/code-repository/pull-request.ts')!.text;
  assert.doesNotMatch(reader, /comment\(|transient\(|revoke\(|'POST'|'PATCH'|'PUT'|'DELETE'/, 'readPullRequest never writes');
  assert.match(
    github,
    /'checks-read': \{ metadata: 'read', contents: 'read', pull_requests: 'read', checks: 'read', statuses: 'read', administration: 'read' \}/,
  );
  // No shell parsing of Builder commands or effect-registration tool for push/PR (Q7): the Workers and Sandbox never look for them.
  // Ticket 21 review (supervisor/operator decision): ONE Builder-Host REFUSAL policy (`src/workers/push-policy.ts`) allows only the exact leased
  // push Control names, whose text is generated in ONE place, `pushCommand` (`src/contracts/push-command.ts`, #1165); the policy never
  // publishes, registers effects or wraps git/gh, it only refuses other push forms before the guest sees them.
  // v2 ticket 12 (V2-16): ONE fixed program of the Lambda adapter pushes, from the guest and only when the terminate hook pulls its
  // trigger: the committed HEAD to the boot's loss marker ref. It is not a publication: the ref is no branch, the program takes no
  // parameter from the agent, and the ref it is given must match the marker pattern.
  const marker = files.find(item => item.path === 'src/sandbox/lambda/loss-marker.ts')!.text;
  assert.deepEqual(
    [...marker.matchAll(/ push --[^\n]*/g)].map(match => match[0].replace(/`,$/, '')),
    [' push --quiet --force -- "$FACTORY_MARKER_REMOTE" "$head:$FACTORY_MARKER_REF"'],
  );
  assert.match(marker, /if \(!lostMarkerPattern\.test\(ref\)/);
  // The Factory's own checkpoint is the other fixed program that pushes, from the guest: the HEAD it committed to the Work branch, leased
  // as the correction push is, with neither the program nor its parameters chosen by the agent.
  const checkpoint = files.find(item => item.path === 'src/sandbox/lambda/checkpoint.ts')!.text;
  assert.deepEqual(
    [...checkpoint.matchAll(/ push --[^\n]*?-- /g)].map(match => match[0]),
    [' push --quiet ${leased}-- '],
  );
  // Visual evidence (ADR 0021): the Builder's evidence command is ONE fixed program carried inline in the exact command the push policy
  // allows; its one push sends the orphan evidence commit to the ref it is given, which the policy derives as the Work's evidence ref.
  const evidence = files.find(item => item.path === 'src/contracts/visual-evidence.ts')!.text;
  assert.deepEqual(
    [...evidence.matchAll(/"push"[^\n]*/g)].map(match => match[0]),
    ['"push", "--quiet", "--force", "--", remote, commit + ":" + ref)'],
  );
  const policy = files.find(item => item.path === 'src/workers/push-policy.ts')!.text;
  assert.match(policy, /visualEvidenceRef\(policy\.visualEvidenceWork, policy\.head\)/);
  assert.match(policy, /const allowed = pushCommand\(policy\);/, 'the policy allows the text of the shared generator');
  const scanned = files.filter(item => /^src\/(workers|sandbox|platform|contracts)\//.test(item.path));
  // The program text that builds a git command line pushing: a template that names git and then push, or the push argument of an argv.
  // Comment lines are left out: they name the push they document, they do not generate it.
  const generator = /`[^`\n]*\bgit\b[^`\n]*\spush\b|['"]push['"]\s*,/;
  const code = (text: string) => text.replace(/^\s*(?:\/\/|\/?\*).*$/gm, '');
  assert.deepEqual(
    scanned
      .filter(item => generator.test(code(item.text)))
      .map(item => item.path)
      .sort(),
    ['src/contracts/push-command.ts', 'src/contracts/visual-evidence.ts', 'src/sandbox/lambda/checkpoint.ts', 'src/sandbox/lambda/loss-marker.ts'],
  );
  // Of them, the shared generator is the only one that pushes to a branch it names (`refs/heads/`); the three fixed programs above are the
  // approved exceptions, each pinned to the one ref it is given.
  const command = sourceShape(files.find(item => item.path === 'src/contracts/push-command.ts')!.text);
  assert.match(command, /export const pushCommand = \(policy: PushPolicy\): string =>/);
  assert.equal(
    (command.match(/ push (?:--force-with-lease=refs\/heads\/\$\{policy\.branch\}:|\$\{policy\.remote \?\? 'origin'\} HEAD:refs\/heads\/)/g) ?? []).length,
    2,
  );
  for (const file of scanned.filter(
    item => !['src/workers/push-policy.ts', 'src/sandbox/lambda/loss-marker.ts', 'src/sandbox/lambda/checkpoint.ts'].includes(item.path),
  )) {
    assert.doesNotMatch(file.text, /registrar_efeito|register_effect|git push|gh pr create|pr create/, file.path);
  }
});
