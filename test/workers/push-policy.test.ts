import assert from 'node:assert/strict';
import { test } from 'node:test';
import { allowedPush, allowedWipPush, pushDenied } from '../../src/workers/push-policy.js';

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
