import assert from 'node:assert/strict';
import { test } from 'node:test';
import { allowedVisualEvidencePush, pushDenied } from '../../src/workers/push-policy.js';
import { pushCommand as allowedPush, pushCommand as allowedWipPush, visualEvidenceCommand } from '../../src/contracts/index.js';

const branch = 'factory/3-0b9c6a52';
const factory = 'd'.repeat(40);
const local = 'e'.repeat(40);
const human = '1'.repeat(40);
test('review HIGH: the Builder Host refuses every push except the exact leased one of its publication activation, and API writes to refs', () => {
  const policy = { branch, expected: factory, head: local };
  assert.equal(pushDenied(allowedPush(policy), policy), null);
  assert.equal(pushDenied(`  ${allowedPush(policy)}\n`, policy), null);
  for (const command of [
    `git -C /workspace/checkout push --force-with-lease=refs/heads/${branch}:${human} origin ${local}:refs/heads/${branch}`,
    `git -C /workspace/checkout push --force origin ${local}:refs/heads/${branch}`,
    `git -C /workspace/checkout push -f origin HEAD:${branch}`,
    `git push origin +HEAD:refs/heads/${branch}`,
    `git push -u origin ${branch}`,
    `git push --force-with-lease origin ${branch}`,
    `${allowedPush(policy)} && git push origin HEAD:refs/heads/main`,
    `cd /workspace/checkout && git push`,
  ]) {
    assert.match(pushDenied(command, policy) ?? '', /^PUSH_POLICY_DENIED/, command);
  }
  assert.match(pushDenied(`gh api -X PATCH repos/acme/project/git/refs/heads/${branch} -f sha=${local} -F force=true`, policy) ?? '', /^PUSH_POLICY_DENIED/);
  assert.match(pushDenied('curl -X PATCH https://api.github.com/repos/acme/project/git/refs/heads/x', policy) ?? '', /^PUSH_POLICY_DENIED/);
  assert.equal(pushDenied('gh pr create --repo acme/project --draft --base main --head x --body-file /artifacts/publication/pr-body.md', policy), null);
  assert.equal(pushDenied('git ls-remote origin && git fetch origin', policy), null);
  assert.match(pushDenied(allowedPush(policy), undefined) ?? '', /no push is allowed/, 'outside a publication activation');
  assert.match(
    pushDenied(allowedPush({ ...policy, expected: local }), { ...policy, expected: local }) ?? '',
    /no push is allowed/,
    'the PR-only continuation never pushes',
  );
  assert.equal(pushDenied(allowedPush({ branch, expected: null, head: local }), { branch, expected: null, head: local }), null, 'creation: empty lease');
});

test('real run q21-human-v3: the chained `rev-parse && push` is refused LOCALLY (strict), and the denial says nothing was sent and to run the exact command alone', () => {
  const policy = { branch: 'factory/13-d34d952b', expected: null, head: '4629a30'.padEnd(40, '0') };
  const exact = allowedPush(policy);
  const chained = `git -C /workspace/checkout rev-parse HEAD && ${exact}`;
  const denied = pushDenied(chained, policy) ?? '';
  assert.match(denied, /^PUSH_POLICY_DENIED/, 'no chained/compound acceptance');
  assert.match(denied, /nothing was sent/i);
  assert.match(denied, /not a publication attempt/i);
  assert.ok(denied.includes(`run exactly this command ALONE as its own bash call: ${exact}`), denied);
  assert.equal(pushDenied(exact, policy), null);
  assert.match(pushDenied(`${exact}; echo done`, policy) ?? '', /^PUSH_POLICY_DENIED/);
});

test('ticket 18 compatibility: the policy accepts exactly the remote token Control emitted (origin or the configured https URL) and nothing else', () => {
  const url = 'https://github.com/acme/project.git';
  const policy = { branch: 'factory/3-0b9c6a52', expected: 'd'.repeat(40), head: 'e'.repeat(40), remote: url };
  assert.equal(pushDenied(allowedPush(policy), policy), null);
  assert.match(pushDenied(allowedPush({ ...policy, remote: 'origin' }), policy) ?? '', /PUSH_POLICY_DENIED/, 'another remote form than the emitted one');
  assert.match(pushDenied(allowedPush({ ...policy, remote: 'https://github.com/other/repo.git' }), policy) ?? '', /PUSH_POLICY_DENIED/);
  assert.match(
    pushDenied(allowedPush(policy), { ...policy, remote: 'git@github.com:acme/project.git' }) ?? '',
    /no push is allowed/,
    'unsupported token: nothing allowed',
  );
});

test('v2 ticket 07: after a preservation gate refusal the only push is HEAD to the own branch without force; nothing can be rewritten or sent elsewhere', () => {
  const policy = { branch, expected: null, head: local, remote: 'https://github.com/acme/project.git', wip: true as const };
  const allowed = allowedWipPush(policy);
  assert.equal(allowed, `git -C /workspace/checkout push https://github.com/acme/project.git HEAD:refs/heads/${branch}`);
  assert.equal(pushDenied(allowed, policy), null);
  for (const command of [
    `git -C /workspace/checkout push --force https://github.com/acme/project.git HEAD:refs/heads/${branch}`,
    `git -C /workspace/checkout push https://github.com/acme/project.git +HEAD:refs/heads/${branch}`,
    'git -C /workspace/checkout push https://github.com/acme/project.git HEAD:refs/heads/main',
    `git -C /workspace/checkout push https://github.com/acme/project.git :refs/heads/${branch}`,
    `${allowed} && git push origin HEAD:refs/heads/main`,
    allowedPush({ branch, expected: factory, head: local }),
    `git -C /workspace/checkout push origin HEAD:refs/heads/${branch}`,
  ]) {
    assert.match(pushDenied(command, policy) ?? '', /^PUSH_POLICY_DENIED/, command);
  }
  assert.match(pushDenied(`gh api -X PATCH repos/acme/project/git/refs/heads/${branch} -f sha=${local}`, policy) ?? '', /^PUSH_POLICY_DENIED/);
  assert.match(pushDenied(allowed, { ...policy, remote: 'https://evil.example/x.git' }) ?? '', /no push is allowed/);
  assert.equal(pushDenied('git -C /workspace/checkout commit -am "WIP"', policy), null);
});

test('a gate correction that names the origin tip Control read publishes HEAD with exactly that lease, to its own branch only', () => {
  const policy = { branch, expected: factory, head: local, remote: 'https://github.com/acme/project.git', wip: true as const };
  const allowed = allowedWipPush(policy);
  assert.equal(
    allowed,
    `git -C /workspace/checkout push --force-with-lease=refs/heads/${branch}:${factory} https://github.com/acme/project.git HEAD:refs/heads/${branch}`,
  );
  assert.equal(pushDenied(allowed, policy), null);
  for (const command of [
    `git -C /workspace/checkout push --force https://github.com/acme/project.git HEAD:refs/heads/${branch}`,
    `git -C /workspace/checkout push --force-with-lease https://github.com/acme/project.git HEAD:refs/heads/${branch}`,
    `git -C /workspace/checkout push https://github.com/acme/project.git HEAD:refs/heads/${branch}`,
    `git -C /workspace/checkout push --force-with-lease=refs/heads/${branch}:${human} https://github.com/acme/project.git HEAD:refs/heads/${branch}`,
    `git -C /workspace/checkout push --force-with-lease=refs/heads/main:${factory} https://github.com/acme/project.git HEAD:refs/heads/main`,
    `git -C /workspace/checkout push --force-with-lease=refs/heads/${branch}:${factory} https://github.com/acme/project.git +HEAD:refs/heads/${branch}`,
  ]) {
    assert.match(pushDenied(command, policy) ?? '', /^PUSH_POLICY_DENIED/, command);
  }
});

test('a gate correction over a tip someone else pushed publishes only after the guest checked that tip is an ancestor of HEAD, with exactly its lease', () => {
  const policy = { branch, expected: human, head: local, remote: 'https://github.com/acme/project.git', wip: true as const, ancestor: human };
  const allowed = allowedWipPush(policy);
  const leased = `git -C /workspace/checkout push --force-with-lease=refs/heads/${branch}:${human} https://github.com/acme/project.git HEAD:refs/heads/${branch}`;
  assert.equal(allowed, `git -C /workspace/checkout merge-base --is-ancestor ${human} HEAD && ${leased}`);
  assert.equal(pushDenied(allowed, policy), null);
  for (const command of [
    leased,
    `git -C /workspace/checkout merge-base --is-ancestor ${factory} HEAD && ${leased}`,
    `git -C /workspace/checkout merge-base --is-ancestor ${human} HEAD; ${leased}`,
    `git -C /workspace/checkout merge-base --is-ancestor ${human} HEAD || ${leased}`,
  ]) {
    assert.match(pushDenied(command, policy) ?? '', /^PUSH_POLICY_DENIED/, command);
  }
  // A malformed ancestor is never part of an allowed command.
  assert.equal(allowedWipPush({ ...policy, ancestor: 'HEAD' }), leased);
});

test('Visual evidence: a publication activation with an evidence policy allows exactly the evidence command beside the leased push, and no variation of it', () => {
  const work = '0b0f6c0e-5d0e-4c53-9d53-0a4f6f1f3c11';
  const remote = 'https://github.com/acme/project.git';
  const policy = { branch, expected: factory, head: local, remote, visualEvidenceWork: work };
  const evidence = allowedVisualEvidencePush(policy)!;
  const ref = `refs/factory/evidence/${work}/${local}`;
  assert.equal(evidence, visualEvidenceCommand({ checkout: '/workspace/checkout', remote, ref }));
  assert.equal(pushDenied(evidence, policy), null);
  assert.equal(pushDenied(` ${evidence}\n`, policy), null);
  assert.equal(pushDenied(allowedPush(policy), policy), null, 'the branch push stays allowed');
  const published = { ...policy, expected: local };
  assert.equal(pushDenied(evidence, published), null, 'the branch already holds the verified commit: the evidence is still published');
  assert.match(pushDenied(allowedPush(published), published) ?? '', /no push is allowed/, 'but the branch is not pushed');
  const other = (ref: string, from = remote) => visualEvidenceCommand({ checkout: '/workspace/checkout', remote: from, ref });
  for (const command of [
    other(`refs/factory/evidence/${work}/${human}`),
    other(`refs/heads/${branch}`),
    other('refs/heads/main'),
    other(ref, 'https://github.com/other/repo.git'),
    visualEvidenceCommand({ checkout: '/workspace/checkout', remote, ref, directory: '/workspace/checkout' }),
    visualEvidenceCommand({ checkout: '/workspace/checkout', remote, ref, python: 'python3' }),
    evidence.replace('"--force"', '"--force", "--mirror"'),
    `${evidence} && git push origin HEAD:refs/heads/main`,
    `cd /tmp && ${evidence}`,
    `git -C /workspace/checkout push --force ${remote} HEAD:${ref}`,
  ]) {
    const denied = pushDenied(command, policy) ?? '';
    assert.match(denied, /^PUSH_POLICY_DENIED/, command);
  }
  assert.ok((pushDenied(other('refs/heads/main'), policy) ?? '').includes(evidence), 'the denial names the evidence command too');
});

test('Visual evidence: without an evidence policy, in a work-in-progress activation or outside a publication activation the evidence command is refused', () => {
  const work = '0b0f6c0e-5d0e-4c53-9d53-0a4f6f1f3c11';
  const remote = 'https://github.com/acme/project.git';
  const evidence = allowedVisualEvidencePush({ head: local, remote, visualEvidenceWork: work })!;
  const off = { branch, expected: factory, head: local, remote };
  assert.equal(allowedVisualEvidencePush(off), null);
  assert.match(pushDenied(evidence, off) ?? '', /^PUSH_POLICY_DENIED/, 'feature off: no evidence policy');
  assert.ok(!(pushDenied(evidence, off) ?? '').includes('evidence'), 'and the denial names no evidence command');
  assert.match(pushDenied(evidence, { ...off, wip: true, visualEvidenceWork: work }) ?? '', /^PUSH_POLICY_DENIED/, 'work in progress');
  assert.match(pushDenied(evidence, undefined) ?? '', /no push is allowed/, 'outside a publication activation');
  assert.equal(allowedVisualEvidencePush({ head: local, remote, visualEvidenceWork: 'not-a-work' }), null);
  assert.equal(allowedVisualEvidencePush({ head: 'HEAD', remote, visualEvidenceWork: work }), null);
});
