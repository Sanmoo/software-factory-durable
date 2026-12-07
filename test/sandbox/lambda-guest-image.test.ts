import { test } from 'node:test';
import assert from 'node:assert/strict';
import { directoryPinSha256, lambdaGuestPin, lambdaImageKey, lambdaImageName } from '../../src/sandbox/lambda/guest-image.js';
import { storedZip } from '../../src/sandbox/lambda/zip.js';

// The MicroVM image key and the build artifact. Pure; nothing is built here.
const agent = { bytes: Buffer.from('\x7fELF stand-in of the factory agent'), sha256: 'a'.repeat(64) };

const profile = { installation: 'acme', architecture: 'arm64' as const, baselineMemoryMiB: 1024, additionalOsCapabilities: ['ALL'] };
const keyOf = (change: Partial<Parameters<typeof lambdaImageKey>[0]> = {}) =>
  lambdaImageKey({ repositoryId: 42, declarationSha256: 'd'.repeat(64), profile, pinSha256: directoryPinSha256(agent.sha256), ...change });

test('the image key is (repository, declaration hash, release pin): the same inputs give the same key, any change gives a new one', () => {
  assert.match(keyOf(), /^[a-f0-9]{64}$/);
  assert.equal(keyOf(), keyOf());
  assert.notEqual(keyOf({ repositoryId: 43 }), keyOf());
  assert.notEqual(keyOf({ declarationSha256: 'e'.repeat(64) }), keyOf());
  assert.notEqual(keyOf({ pinSha256: 'f'.repeat(64) }), keyOf());
  assert.equal(keyOf({ pinSha256: directoryPinSha256(agent.sha256) }), keyOf());
  // The size and architecture are properties of the image, so they are part of what the image is built for.
  assert.notEqual(keyOf({ profile: { ...profile, baselineMemoryMiB: 2048 } }), keyOf());
  assert.notEqual(keyOf({ profile: { ...profile, architecture: 'x86_64' } }), keyOf());
});

test('the release pin hash covers the managed base, the hooks, the guest users and the agent', () => {
  assert.match(directoryPinSha256(agent.sha256), /^[a-f0-9]{64}$/);
  assert.equal(directoryPinSha256(agent.sha256), directoryPinSha256(agent.sha256));
  const changed = (change: object) => directoryPinSha256(agent.sha256, { ...lambdaGuestPin, ...change } as typeof lambdaGuestPin);
  assert.notEqual(changed({ baseImage: { name: 'al2023-1', version: '4' } }), directoryPinSha256(agent.sha256));
  assert.notEqual(changed({ reviewer: 'other' }), directoryPinSha256(agent.sha256));
  assert.notEqual(directoryPinSha256('b'.repeat(64)), directoryPinSha256(agent.sha256));
});

test('images are named under the installation prefix the operation role is scoped to', () => {
  assert.equal(lambdaImageName('acme', 'ab'.repeat(32)), `factory-acme-${'ab'.repeat(16)}`);
});

test('the build artifact is a zip with the Dockerfile at its root, byte-identical for the same files, each file with its mode', () => {
  const files = [
    { name: 'Dockerfile', content: 'FROM scratch\n' },
    { name: 'factory-agent', content: Buffer.from([0x7f, 0x45, 0x4c, 0x46]), mode: 0o755 },
  ];
  const zip = storedZip(files);
  assert.deepEqual(Buffer.from(storedZip(files)), Buffer.from(zip));
  // Independent reading of the archive: end-of-central-directory record, then each central entry and its stored bytes.
  const view = Buffer.from(zip);
  const end = view.length - 22;
  assert.equal(view.readUInt32LE(end), 0x06054b50);
  assert.equal(view.readUInt16LE(end + 10), 2);
  let offset = view.readUInt32LE(end + 16);
  const read: { name: string; content: string; crc: number; mode: number }[] = [];
  for (let index = 0; index < 2; index++) {
    assert.equal(view.readUInt32LE(offset), 0x02014b50);
    assert.equal(view.readUInt16LE(offset + 10), 0, 'stored');
    const crc = view.readUInt32LE(offset + 16),
      size = view.readUInt32LE(offset + 24),
      nameLength = view.readUInt16LE(offset + 28),
      local = view.readUInt32LE(offset + 42),
      mode = view.readUInt32LE(offset + 38) >>> 16;
    const name = view.subarray(offset + 46, offset + 46 + nameLength).toString('utf8');
    assert.equal(view.readUInt32LE(local), 0x04034b50);
    const data = local + 30 + view.readUInt16LE(local + 26) + view.readUInt16LE(local + 28);
    read.push({ name, content: view.subarray(data, data + size).toString('latin1'), crc, mode });
    offset += 46 + nameLength + view.readUInt16LE(offset + 30) + view.readUInt16LE(offset + 32);
  }
  // CRC-32 of 'FROM scratch\n' computed with `python3 -c "import zlib;print(hex(zlib.crc32(b'FROM scratch\n')))"`.
  assert.deepEqual(
    read.map(entry => [entry.name, entry.content, entry.mode]),
    [
      ['Dockerfile', 'FROM scratch\n', 0o100644],
      ['factory-agent', '\x7fELF', 0o100755],
    ],
  );
  assert.equal(read[0]!.crc, 0xf75d57c2);
});
