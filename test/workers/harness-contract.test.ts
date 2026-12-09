import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { piProfileId } from '../../src/contracts/index.js';
import { claudeCodeHarness, piHarness, type HarnessAdapter, type HarnessStartReceipt, type WithoutDirectory } from '../../src/workers/harness/index.js';

// The same cases run against each Harness adapter: what each one says of its profiles at the start of a worker.
type Contract<Profile extends { directory: string }> = {
  adapter: HarnessAdapter<Profile>;
  /** A valid profile, with the credential the test's directory holds. */
  profile(directory: string): Promise<Profile>;
  invalid: ((profile: Profile) => Profile)[];
  receipt: HarnessStartReceipt;
  credential: string;
  /** The same profile whose credential the host cannot know, or null when every profile of this Harness has a known kind. */
  unknownCredential: ((profile: Profile) => Profile) | null;
};

function contract<Profile extends { directory: string }>(name: string, cases: Contract<Profile>) {
  const withProfile = async (t: { after(fn: () => Promise<void>): void }) => {
    const directory = await mkdtemp(join(tmpdir(), 'harness-contract-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    return cases.profile(directory);
  };
  test(`${name}: a profile of its Harness is valid; one without what that Harness needs is not`, async t => {
    const profile = await withProfile(t);
    assert.equal(cases.adapter.profileValid(profile), true);
    for (const refuse of cases.invalid) assert.equal(cases.adapter.profileValid(refuse(profile)), false);
  });
  test(`${name}: the start receipt names the Harness, its runtime profile and the format of the session it preserves`, async t => {
    assert.deepEqual(cases.adapter.startReceipt(await withProfile(t)), cases.receipt);
  });
  test(`${name}: the kind of the profile's credential, as the host knows it before the worker starts`, async t => {
    const profile = await withProfile(t);
    const { directory: _, ...launched } = profile;
    assert.equal(await cases.adapter.credentialKind(launched as WithoutDirectory<Profile>), cases.credential);
    if (cases.unknownCredential) {
      const { directory: __, ...unknown } = cases.unknownCredential(profile);
      assert.equal(await cases.adapter.credentialKind(unknown as WithoutDirectory<Profile>), null);
    }
  });
}

contract('pi', {
  adapter: piHarness,
  profile: async directory => ({
    id: piProfileId,
    directory,
    systemPrompt: 's',
    auth: 'factory-oauth' as const,
    providerId: 'openai' as const,
    modelId: 'gpt-6-luna' as const,
    api: 'openai-responses' as const,
  }),
  invalid: [profile => ({ ...profile, modelId: 'other' as 'gpt-6-luna' }), profile => ({ ...profile, systemPrompt: '' })],
  receipt: { harness: 'pi', profile: { id: piProfileId }, format: 'pi-session-jsonl-v3' },
  credential: 'factory-oauth',
  unknownCredential: null,
});

contract('claude-code', {
  adapter: claudeCodeHarness,
  profile: async directory => {
    const credentialFile = join(directory, 'claude-code.json');
    await writeFile(credentialFile, JSON.stringify({ type: 'api-key', value: `sk-ant-api03-${'a'.repeat(40)}`, createdAt: new Date().toISOString() }));
    await chmod(credentialFile, 0o600);
    return { harness: 'claude-code' as const, directory, systemPrompt: 's', providerId: 'anthropic' as const, modelId: 'claude-any-id', credentialFile };
  },
  invalid: [profile => ({ ...profile, providerId: 'openai' as 'anthropic' }), profile => ({ ...profile, credentialFile: '' })],
  receipt: { harness: 'claude-code', profile: null, thinkingLevel: 'max', format: 'claude-code-native' },
  credential: 'api-key',
  unknownCredential: profile => ({ ...profile, credentialFile: join(profile.directory, 'absent.json') }),
});

/** The modules importing this one loads, in a fresh process. */
async function loadedBy(module: string) {
  const probe = `import { registerHooks } from 'node:module';
const loaded = [];
registerHooks({ resolve(specifier, context, next) { const resolved = next(specifier, context); loaded.push(resolved.url); return resolved; } });
await import(${JSON.stringify(new URL(module, import.meta.url).href)});
process.stdout.write(JSON.stringify(loaded));`;
  const { stdout } = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', probe]);
  return JSON.parse(stdout) as string[];
}

test('claude-code: its adapter never loads the index of the Pi SDK, which only a session of the Pi Harness loads', async () => {
  const piIndex = import.meta.resolve('#factory-pi');
  assert.ok((await loadedBy('../../src/workers/worker-session.js')).includes(piIndex), 'the probe sees a Pi session load the index');
  assert.ok(!(await loadedBy('../../src/workers/harness/claude-code.js')).includes(piIndex));
});
