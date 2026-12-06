import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { arch, tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildAgent, pinnedGo } from '../../src/entrypoints/release-agent.js';

// The release build compiles the Factory's static binary (agent/) for each Sandbox architecture with the go pinned in mise.toml.
async function scratch(run: (directory: string) => Promise<void>) {
  const directory = await mkdtemp(join(tmpdir(), 'release-agent-'));
  try {
    await run(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

test('the release build compiles one static factory-agent per Sandbox architecture and pins each by its SHA-256', async () => {
  await scratch(async directory => {
    const pins = await buildAgent(await pinnedGo(process.cwd(), process.env), process.cwd(), directory);
    assert.deepEqual(Object.keys(pins).sort(), ['linux-amd64', 'linux-arm64']);
    for (const [platform, pin] of Object.entries(pins)) {
      assert.equal(pin.path, `agent/${platform}/factory-agent`);
      const bytes = await readFile(join(directory, pin.path));
      assert.equal(pin.sha256, createHash('sha256').update(bytes).digest('hex'), platform);
      assert.equal(bytes.subarray(0, 4).toString('latin1'), '\x7fELF', platform);
      // A static binary names no program interpreter (dynamic loader).
      assert.ok(!/ld-linux|ld-musl/.test(bytes.toString('latin1')), `${platform} is static`);
    }
    const native = join(directory, pins[arch() === 'arm64' ? 'linux-arm64' : 'linux-amd64'].path);
    const contract = spawnSync(native, ['contract'], { encoding: 'utf8' });
    assert.equal(contract.status, 0, contract.stderr);
    assert.match(contract.stdout, /^\| `git` \|/m);
  });
});

test('a go that is not the version mise.toml pins refuses the release build', async () => {
  await scratch(async directory => {
    const other = join(directory, 'go');
    await writeFile(other, '#!/bin/sh\necho go1.0.0\n');
    await chmod(other, 0o755);
    await assert.rejects(pinnedGo(process.cwd(), { FACTORY_GO: other }), /RELEASE_GO_NOT_PINNED/);
  });
});
