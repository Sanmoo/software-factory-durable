import assert from 'node:assert/strict';
import { isIP } from 'node:net';
import { test } from 'node:test';
import { isIpLiteral } from '../../src/entrypoints/configuration-schema.js';

// The schema copies net.isIP's grammar to stay free of node:net; a Node upgrade that changes net.isIP must fail here, not drift silently.
const corpus = [
  // IPv4, edges and leading zeros
  '0.0.0.0',
  '127.0.0.1',
  '255.255.255.255',
  '256.0.0.1',
  '1.2.3',
  '1.2.3.4.5',
  '01.2.3.4',
  '1.2.3.04',
  '00.0.0.0',
  '1.2.3.4 ',
  ' 1.2.3.4',
  '1..2.3',
  '1.2.3.-1',
  '0x7f.0.0.1',
  '2130706433',
  // IPv6
  '::',
  '::1',
  '1::',
  'fe80::1',
  'FE80::ABCD:1',
  '2001:db8:0:0:0:0:2:1',
  '2001:db8::2:1',
  '2001:db8:0:0:0:0:0:2:1',
  '1:2:3:4:5:6:7::',
  '1::2::3',
  ':::',
  '1:2:3:4:5:6:7:8:',
  ':1:2:3:4:5:6:7',
  '12345::1',
  'g::1',
  '[::1]',
  // zone ids
  'fe80::1%eth0',
  'fe80::1%1',
  'fe80::1%en0.100',
  'fe80::1%',
  'fe80::1%eth 0',
  'fe80::1%eth0%1',
  '127.0.0.1%eth0',
  // embedded IPv4
  '::ffff:192.0.2.1',
  '::192.0.2.1',
  '64:ff9b::192.0.2.33',
  '1:2:3:4:5:6:1.2.3.4',
  '1:2:3:4:5:6:7:1.2.3.4',
  '::ffff:256.0.2.1',
  '::ffff:01.2.3.4',
  // garbage
  '',
  'localhost',
  'example.com',
  '1.2.3.4/24',
  '::1/128',
  '127.0.0.1:80',
  'ffff',
  ':',
  '.',
];

test('isIpLiteral decides every literal of the corpus exactly as net.isIP of this Node', () => {
  const drift = corpus.filter(value => isIpLiteral(value) !== (isIP(value) !== 0));
  assert.deepEqual(drift, []);
  assert.ok(corpus.some(value => isIP(value) === 4) && corpus.some(value => isIP(value) === 6) && corpus.some(value => isIP(value) === 0));
});
