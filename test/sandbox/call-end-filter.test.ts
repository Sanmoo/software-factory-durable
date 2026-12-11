import { test } from 'node:test';
import assert from 'node:assert/strict';
import { callEndFilter, callEndTrailer } from '../../src/sandbox/boot/tools.js';

// The trailer that carries the end of a call's main process and the bytes of a command travel over ONE capture, and the channel delivers
// them in the pieces the connection gives: the reading has to release exactly the command's output and end with exactly its exit status,
// whatever the positions where the capture was cut.
const call = '2f1c8a4e-9d3b-4c6a-8e57-1b0f6d2c9a33';
const edge = '\u001e';

/** What the channel releases and the exit status it reads, for a capture delivered in the given pieces. */
function read(pieces: readonly Buffer[]) {
  const filter = callEndFilter(call);
  const released: Buffer[] = [];
  let exitCode: number | undefined;
  for (const piece of pieces) {
    const step = filter.push(piece);
    released.push(step.data);
    if (step.exitCode !== undefined) exitCode = step.exitCode;
  }
  released.push(filter.flush());
  return { data: Buffer.concat(released).toString('utf8'), exitCode };
}

/** The same capture cut at the given positions, in order. */
const splitAt = (stream: Buffer, ...cuts: readonly number[]) => {
  const pieces: Buffer[] = [];
  let from = 0;
  for (const cut of cuts) {
    pieces.push(stream.subarray(from, cut));
    from = cut;
  }
  pieces.push(stream.subarray(from));
  return pieces;
};

test('a capture split at any position releases the same output and ends with the same exit status', () => {
  const output = 'ola\n';
  const stream = Buffer.from(`${output}${callEndTrailer(call, 3)}`, 'utf8');
  assert.deepEqual(read([stream]), { data: output, exitCode: 3 });
  for (let at = 0; at <= stream.length; at += 1) assert.deepEqual(read(splitAt(stream, at)), { data: output, exitCode: 3 }, `split at ${at}`);
  for (let first = 0; first <= stream.length; first += 1)
    for (let second = first; second <= stream.length; second += 1)
      assert.deepEqual(read(splitAt(stream, first, second)), { data: output, exitCode: 3 }, `split at ${first} and ${second}`);
  // One byte per read, as the channel of a slow connection may deliver it.
  assert.deepEqual(read([...stream].map(byte => Buffer.from([byte]))), { data: output, exitCode: 3 });
});

test('an edge byte of the capture that is not the trailer is output like any other byte', () => {
  const outputs = [`a${edge}b\n`, `a${edge}${call.slice(0, 19)}b\n`, `a${edge}${call} x\n`, `${edge}${call} 12x${edge}\n`, `${edge}${edge}\n`];
  for (const output of outputs) {
    const stream = Buffer.from(`${output}${callEndTrailer(call, 0)}`, 'utf8');
    assert.deepEqual(read([stream]), { data: output, exitCode: 0 }, JSON.stringify(output));
    for (let at = 0; at <= stream.length; at += 1)
      assert.deepEqual(read(splitAt(stream, at)), { data: output, exitCode: 0 }, `${JSON.stringify(output)} split at ${at}`);
  }
});

test('a trailer whose exit status arrives in the next read still ends the call', () => {
  const filter = callEndFilter(call);
  assert.deepEqual(filter.push(Buffer.from(`ola\n${edge}${call} `)), { data: Buffer.from('ola\n') });
  assert.deepEqual(filter.push(Buffer.from('7')), { data: Buffer.alloc(0) });
  assert.deepEqual(filter.push(Buffer.from(edge)), { data: Buffer.alloc(0), exitCode: 7 });
});

test('a capture that ends on a possible beginning of the trailer releases what it held back', () => {
  const ending = callEndFilter(call);
  assert.deepEqual(ending.push(Buffer.from(`ola\n${edge}`)), { data: Buffer.from('ola\n') });
  assert.equal(ending.flush().toString('utf8'), edge);
  const partial = callEndFilter(call);
  assert.deepEqual(partial.push(Buffer.from(`ola\n${edge}${call.slice(0, 5)}`)), { data: Buffer.from('ola\n') });
  assert.equal(partial.flush().toString('utf8'), `${edge}${call.slice(0, 5)}`);
});

test('what a process left in the background writes after the trailer is not output of the call', () => {
  const output = 'started\n';
  const stream = Buffer.from(`${output}${callEndTrailer(call, 0)}GET / 200\n`, 'utf8');
  assert.deepEqual(read([stream]), { data: output, exitCode: 0 });
  for (let at = 0; at <= stream.length; at += 1) assert.deepEqual(read(splitAt(stream, at)), { data: output, exitCode: 0 }, `split at ${at}`);
});
