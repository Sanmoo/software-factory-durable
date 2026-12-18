import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { controlStorageCompatibility } from '../../src/contracts/index.js';
import { runMain } from './cli-main.fixture.js';

// `factory upgrade check|apply --migrate ...`: the command line is decided before any launch. The parser itself is proved in
// cli-arguments.test.ts; here the CLI accepts the declared chain and refuses an invalid one with INVALID_ARGUMENTS and exit 2.
const chain = controlStorageCompatibility.migrations.join(',');

test('upgrade accepts the full migration chain the storage contract declares in check and apply', async t => {
  const root = await mkdtemp(join(tmpdir(), 'factory-upgrade-cli-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const directory of ['data', 'run', 'environments']) await mkdir(join(root, directory), { mode: 0o700 });
  for (const command of ['check', 'apply']) {
    // The development checkout has no installed release, so the upgrade owner refuses it: the CLI itself accepted the chain,
    // printed no INVALID_ARGUMENTS and reached the launch.
    const accepted = await runMain(['upgrade', command, '--root', root, '--migrate', chain]);
    assert.equal(accepted.stderr, '', `${command}: ${accepted.stderr}`);
  }
});

test('upgrade refuses with INVALID_ARGUMENTS (exit 2) a chain longer than the declared one, a malformed id, or --migrate outside check and apply', async () => {
  const refusals = [
    ['check', '--migrate', `${chain},factory-storage-next`],
    ['apply', '--migrate', `${chain},factory-storage-next`],
    ['check', '--migrate', `${chain},`],
    ['apply', '--migrate', 'Factory-storage-1-to-2'],
    ['check', '--migrate', 'a'.repeat(65)],
    ['status', '--migrate', chain],
    ['resume', '--migrate', chain],
    ['rollback', '--migrate', chain],
    ['check', '--migrate'],
    ['check', '--migrate', chain, 'extra'],
  ];
  for (const args of refusals) {
    const refused = await runMain(['upgrade', ...args]);
    assert.equal(refused.code, 2, args.join(' '));
    assert.equal(JSON.parse(refused.stderr).code, 'INVALID_ARGUMENTS', args.join(' '));
  }
});
