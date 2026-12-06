import { test } from 'node:test';
import assert from 'node:assert/strict';
import { imageMimeType } from '../../src/workers/image-mime.js';

const chunk = (type: string, data = Buffer.alloc(0)) => {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  return Buffer.concat([length, Buffer.from(type, 'latin1'), data, Buffer.alloc(4)]);
};
const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const png = Buffer.concat([signature, chunk('IHDR', Buffer.alloc(13)), chunk('IDAT', Buffer.alloc(2))]);
const apng = Buffer.concat([signature, chunk('IHDR', Buffer.alloc(13)), chunk('acTL', Buffer.alloc(8)), chunk('IDAT', Buffer.alloc(2))]);

test('read classifies the first bytes of a Sandbox file as the Pi does, for the image types it delivers', () => {
  for (const [bytes, expected] of [
    [png, 'image/png'],
    [apng, null],
    [signature, null],
    [Buffer.from([0xff, 0xd8, 0xff, 0xe0]), 'image/jpeg'],
    [Buffer.from([0xff, 0xd8, 0xff, 0xf7]), null],
    [Buffer.from('GIF89a...'), 'image/gif'],
    [Buffer.from('GIF87a...'), 'image/gif'],
    [Buffer.from('RIFF\0\0\0\0WEBPVP8 '), 'image/webp'],
    [Buffer.from('BM\0\0\0\0\0\0\0\0\x36\0\0\0\x28\0\0\0'), null],
    [Buffer.from('plain text'), null],
    [Buffer.alloc(0), null],
  ] as const)
    assert.equal(imageMimeType(bytes), expected, bytes.toString('latin1'));
});
