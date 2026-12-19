import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { productionModelChecks, productionProfile } from '../../src/entrypoints/release.js';
import { claudeCodeCredentialDiagnostic } from '../../src/entrypoints/doctor.js';

// What `doctor` says of a role on the Claude Code Harness, offline: the profile it accepts and the content of the credential file `factory
// login` wrote (whether the file is private is the `credential-file` check's, as for every credential).
const pi = { provider: productionProfile.model.providerId, model: productionProfile.model.modelId };
const credentialFile = 'credentials/claude-code.json';
const day = 86_400_000;
const token = `sk-ant-oat01-${'a'.repeat(40)}`;

test('a Builder on the Claude Code Harness is accepted with any Anthropic model id, and proven by its real acceptance', () => {
  const checks = productionModelChecks({
    builder: { provider: 'anthropic', model: 'claude-any-id', harness: 'claude-code', credentialFile },
    standards: pi,
    spec: pi,
    triager: pi,
  });
  const builder = checks.find(check => check.id === 'worker-profile:builder');
  assert.equal(builder?.status, 'ok');
  assert.match(builder?.message ?? '', /runs the Builder with claude-any-id: proven by a real acceptance; model access not tested offline/);
  assert.deepEqual(
    checks.filter(check => check.id !== 'worker-profile:builder').map(check => check.status),
    ['ok', 'ok', 'ok'],
  );
});

test('the Reviewers on the Claude Code Harness are accepted with any Anthropic model id, and proven by their real acceptance', () => {
  const claudeCode = (model: string) => ({ provider: 'anthropic', model, harness: 'claude-code' as const, credentialFile });
  const checks = productionModelChecks({ builder: pi, standards: claudeCode('claude-standards'), spec: claudeCode('claude-spec'), triager: pi });
  assert.deepEqual(
    checks.map(check => [check.id, check.status]),
    [
      ['worker-profile:builder', 'ok'],
      ['worker-profile:standards', 'ok'],
      ['worker-profile:spec', 'ok'],
      ['worker-profile:triager', 'ok'],
    ],
  );
  for (const [role, name] of Object.entries({ standards: 'Standards Reviewer', spec: 'Spec Reviewer' }))
    assert.match(
      checks.find(check => check.id === `worker-profile:${role}`)?.message ?? '',
      new RegExp(`runs the ${name} with claude-${role}: proven by a real acceptance; model access not tested offline`),
    );
});

test('the Triager on the Claude Code Harness is accepted with any Anthropic model id and marked as proven by its real acceptance', () => {
  const triager = productionModelChecks({
    builder: pi,
    standards: pi,
    spec: pi,
    triager: { provider: 'anthropic', model: 'claude-triager', harness: 'claude-code', credentialFile },
  });
  assert.deepEqual(
    triager.map(check => check.status),
    ['ok', 'ok', 'ok', 'ok'],
  );
  assert.match(triager[3]?.message ?? '', /runs the Triager with claude-triager: proven by a real acceptance; model access not tested offline/);
});

test('the Retrospector on the Claude Code Harness is accepted with any Anthropic model id and marked as not yet proven', () => {
  const checks = productionModelChecks({
    builder: pi,
    standards: pi,
    spec: pi,
    triager: pi,
    retro: { provider: 'anthropic', model: 'claude-retro', harness: 'claude-code', credentialFile },
  });
  assert.deepEqual(
    checks.map(check => [check.id, check.status]),
    [
      ['worker-profile:builder', 'ok'],
      ['worker-profile:standards', 'ok'],
      ['worker-profile:spec', 'ok'],
      ['worker-profile:triager', 'ok'],
      ['worker-profile:retro', 'unverified'],
    ],
  );
  assert.match(checks[4]?.message ?? '', /runs the Retrospector with claude-retro: accepted and not yet proven by a real acceptance/);
});

test('the doctor accepts the Builder and the Reviewers on opencode-go with the API key, and names the accepted models of a refused one', () => {
  const opencodeGo = { provider: 'opencode-go', model: 'deepseek-v4.1-flash', harness: 'pi' as const, credentialFile: 'credentials/opencode-go.json' };
  const checks = productionModelChecks({ builder: opencodeGo, standards: opencodeGo, spec: pi, triager: { provider: 'openai', model: 'other-model' } });
  assert.deepEqual(
    checks.map(check => [check.id, check.status]),
    [
      ['worker-profile:builder', 'ok'],
      ['worker-profile:standards', 'ok'],
      ['worker-profile:spec', 'ok'],
      ['worker-profile:triager', 'blocked'],
    ],
  );
  assert.match(checks[0]?.message ?? '', /\(api-key\); model access not tested offline/);
  assert.match(
    checks[3]?.message ?? '',
    /supports provider openai with model gpt-6-luna \(factory login\) for every role, and provider opencode-go with model deepseek-v4\.1-flash \(factory login --provider opencode-go\) for builder, standards, spec/,
  );
});

async function credential(t: { after(fn: () => Promise<void>): void }, content: string, mode = 0o600) {
  const directory = await mkdtemp(join(tmpdir(), 'cc-doctor-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'claude-code.json');
  await writeFile(path, content, { mode });
  await chmod(path, mode);
  return path;
}
const saved = (type: string, value: string, createdAt: number) => JSON.stringify({ type, value, createdAt: new Date(createdAt).toISOString() });

test('the credential check reads the file offline: present and in the format of its type', async t => {
  const now = Date.parse('2026-12-04T12:00:00Z');
  const ok = await claudeCodeCredentialDiagnostic(await credential(t, saved('subscription-token', token, now - 10 * day)), now);
  assert.deepEqual([ok.id, ok.status], ['claude-code-credential', 'ok']);
  assert.doesNotMatch(JSON.stringify(ok), /sk-ant/, 'the value never leaves the file');
  for (const [name, path] of [
    ['missing', join(tmpdir(), 'cc-doctor-absent', 'claude-code.json')],
    ['an API key saved as a subscription token', await credential(t, saved('subscription-token', `sk-ant-api03-${'a'.repeat(40)}`, now))],
    ['not JSON', await credential(t, 'token')],
  ] as const) {
    const check = await claudeCodeCredentialDiagnostic(path, now);
    assert.equal(check.status, 'blocked', name);
    assert.match(check.nextStep, /factory login --harness claude-code/, name);
  }
});

test('the doctor warns when the subscription token nears one year from the date the file records', async t => {
  const now = Date.parse('2026-12-04T12:00:00Z');
  const near = await claudeCodeCredentialDiagnostic(await credential(t, saved('subscription-token', token, now - 340 * day)), now);
  assert.equal(near.status, 'unverified');
  assert.match(near.message, /one year/);
  assert.match(near.nextStep, /factory login --harness claude-code/);
  const key = await claudeCodeCredentialDiagnostic(await credential(t, saved('api-key', `sk-ant-api03-${'a'.repeat(40)}`, now - 340 * day)), now);
  assert.equal(key.status, 'ok', 'an API key has no such date');
});

test('the doctor names the Model profile a role runs, and a Profile accepted on the Builder is blocked on the Triager by the same rule', () => {
  const deepseek = { provider: 'opencode-go', model: 'deepseek-v4.1-flash', credentialFile: 'credentials/opencode-go.json', modelProfile: 'deepseek' };
  const checks = productionModelChecks({ builder: deepseek, standards: pi, spec: pi, triager: deepseek });
  const byRole = Object.fromEntries(checks.map(check => [check.id, check]));
  assert.equal(byRole['worker-profile:builder']?.status, 'ok');
  assert.match(byRole['worker-profile:builder']?.message ?? '', /Model profile: deepseek\.$/);
  assert.equal(byRole['worker-profile:triager']?.status, 'blocked', 'the Triager keeps the model of the release');
  assert.match(byRole['worker-profile:triager']?.message ?? '', /Model profile: deepseek\.$/);
  assert.doesNotMatch(byRole['worker-profile:standards']?.message ?? '', /Model profile/, 'a model no definition named has no name to show');
});
