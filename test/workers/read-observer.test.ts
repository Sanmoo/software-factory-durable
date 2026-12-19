import assert from 'node:assert/strict';
import { test } from 'node:test';
import { composeOpinion, createReadObserver } from '../../src/workers/review.js';

// Real run q21-human-v8: the Spec reviewer read every required input in full with `offset: 1, limit: 2000` (each file ended inside that window,
// so the SDK returned it whole with no truncation and no "more lines" notice); the Host counted none as fully read and downgraded a clean
// opinion to incomplete (REQUIRED_INPUT_NOT_FULLY_READ) in three rounds.
test('a limited read that reaches the end of the file is a full read; a limited read cut by the limit is not, until continued', () => {
  const observer = createReadObserver();
  const text = (value: string) => ({ details: undefined, content: [{ type: 'text', text: value }] });
  observer.observe({ path: '/artifacts/review/r7/index.json', offset: 1, limit: 2000 }, text('{\n "base": "9cf5"\n}'));
  observer.observe({ path: '/workspace/checkout/docs/A.md', offset: 1, limit: 2 }, text('line 1\nline 2\n\n[3 more lines in file. Use offset=3 to continue.]'));
  observer.observe({ path: '/workspace/checkout/docs/B.md', offset: 1, limit: 2 }, text('line 1\nline 2\n\n[3 more lines in file. Use offset=3 to continue.]'));
  observer.observe({ path: '/workspace/checkout/docs/B.md', offset: 3, limit: 2000 }, text('line 3\nline 4\nline 5'));
  observer.observe(
    { path: '/workspace/checkout/docs/C.md', offset: 1, limit: 2000 },
    { details: { truncation: { truncated: true, outputLines: 40 } }, content: [{ type: 'text', text: 'x' }] },
  );
  assert.deepEqual(
    observer.summary(['/artifacts/review/r7/index.json', '/workspace/checkout/docs/A.md', '/workspace/checkout/docs/B.md', '/workspace/checkout/docs/C.md'])
      .requiredNotFullyRead,
    ['/workspace/checkout/docs/A.md', '/workspace/checkout/docs/C.md'],
  );
  const skipped = createReadObserver();
  skipped.observe({ path: '/workspace/checkout/docs/D.md', offset: 5, limit: 10 }, text('tail'));
  assert.deepEqual(
    skipped.summary(['/workspace/checkout/docs/D.md']).requiredNotFullyRead,
    ['/workspace/checkout/docs/D.md'],
    'reading only a later window is never full',
  );
});

// Ticket 51 (pilot 35, #124 rounds 1 and 4): the Spec reviewer read the index, the patch and every changed file IN FULL, then asked for windows
// past their end; the SDK answered "Offset 401 is beyond end of file (259 lines total)" and the Host counted each as an unreadable source
// (SOURCE_UNREADABLE), downgrading a clean opinion to incomplete.
const beyond = (offset: number, lines: number) => ({ error: new Error(`Offset ${offset} is beyond end of file (${lines} lines total)`) });
const text = (value: string) => ({ details: undefined, content: [{ type: 'text', text: value }] });

// A clean opinion of the Spec reviewer over the reads the observer saw: the only fields the fixture varies are the round, the required inputs
// and the coverage justification; the rest is what composeOpinion needs to accept the verdict.
const specOpinion = (host: ReturnType<typeof createReadObserver>, review: { round: number; required: string[]; justification: string }) =>
  composeOpinion({
    role: 'spec',
    invocationId: 'spec-x',
    status: 'completed',
    sessionFile: null,
    finalText: JSON.stringify({
      role: 'spec',
      conclusion: 'clean',
      coverage: { scope: 'broad', justification: review.justification, examined: ['/workspace/checkout/src/Account.java'] },
      findings: [],
      limitations: [],
    }),
    review: { round: review.round, attempt: 1, handoffIndexSha256: 'e'.repeat(64), required: review.required, missing: [] },
    model: { providerId: 'openai', modelId: 'gpt-6-luna' },
    profile: { id: 'p', modelBudget: 'reviewer-v1' },
    host: host.summary(review.required),
  });

test('ticket 51: a read past the end of a file already read to its last line is not a failed read', () => {
  const observer = createReadObserver();
  observer.observe({ path: '/workspace/checkout/src/Account.java' }, text('class Account {}'));
  observer.observe({ path: '/workspace/checkout/src/Account.java', offset: 401, limit: 200 }, beyond(401, 259));
  observer.observe({ path: '/artifacts/review/r1/committed.patch', offset: 1, limit: 2000 }, text('diff --git a/x b/x'));
  observer.observe({ path: '/artifacts/review/r1/committed.patch', offset: 2001 }, beyond(2001, 1712));
  // The order does not matter: the full read may come after the probe past the end.
  observer.observe({ path: '/workspace/checkout/src/Lock.java', offset: 300 }, beyond(300, 120));
  observer.observe({ path: '/workspace/checkout/src/Lock.java' }, text('class Lock {}'));
  const summary = observer.summary(['/workspace/checkout/src/Account.java', '/artifacts/review/r1/committed.patch']);
  assert.deepEqual([summary.reads, summary.failedReads, summary.requiredNotFullyRead], [6, [], []]);
});

test('ticket 51: a read past the end of a file NOT read to its end, and any other failed read, stay failed reads naming path and offset', () => {
  const observer = createReadObserver();
  // Only a window was read (truncated output): the file was not read to its last line.
  observer.observe(
    { path: '/workspace/checkout/src/Big.java' },
    { details: { truncation: { truncated: true, outputLines: 2000 } }, content: [{ type: 'text', text: 'x' }] },
  );
  observer.observe({ path: '/workspace/checkout/src/Big.java', offset: 2600 }, beyond(2600, 2400));
  // Never read at all.
  observer.observe({ path: 'src/Other.java', offset: 401 }, beyond(401, 259));
  // A genuinely failed read (guest failure code), with and without an offset.
  observer.observe({ path: '/workspace/checkout/src/Gone.java', offset: 10 }, { error: new Error('GUEST_READ_FAILED') });
  observer.observe({ path: '/workspace/checkout/src/Denied.java' }, { error: new Error('READ_PATH_DENIED') });
  assert.deepEqual(observer.summary([]).failedReads, [
    { path: '/workspace/checkout/src/Gone.java', code: 'GUEST_READ_FAILED', offset: 10 },
    { path: '/workspace/checkout/src/Denied.java', code: 'READ_PATH_DENIED' },
    { path: '/workspace/checkout/src/Big.java', code: 'READ_BEYOND_END', offset: 2600 },
    { path: '/workspace/src/Other.java', code: 'READ_BEYOND_END', offset: 401 },
  ]);
});

test('ticket 51: the pilot case concludes clean; a genuinely failed read still downgrades it, and the opinion names the path and offset', () => {
  const opinion = (observer: ReturnType<typeof createReadObserver>) =>
    specOpinion(observer, { round: 1, required: ['/workspace/checkout/src/Account.java'], justification: 'all read' });
  const pilot = createReadObserver();
  pilot.observe({ path: '/workspace/checkout/src/Account.java', offset: 1, limit: 2000 }, text('class Account {}'));
  pilot.observe({ path: '/workspace/checkout/src/Account.java', offset: 401 }, beyond(401, 259));
  const clean = opinion(pilot);
  assert.deepEqual([clean.conclusion, clean.hostChecks.downgraded, clean.hostChecks.failedReads], ['clean', [], []]);
  const failing = createReadObserver();
  failing.observe({ path: '/workspace/checkout/src/Account.java', offset: 1, limit: 2000 }, text('class Account {}'));
  failing.observe({ path: '/workspace/checkout/src/Lock.java', offset: 401 }, { error: new Error('GUEST_READ_FAILED') });
  const downgraded = opinion(failing);
  assert.deepEqual(
    [downgraded.conclusion, downgraded.hostChecks.downgraded, downgraded.hostChecks.failedReads],
    ['incomplete', ['SOURCE_UNREADABLE'], [{ path: '/workspace/checkout/src/Lock.java', code: 'GUEST_READ_FAILED', offset: 401 }]],
  );
});

const window = (from: number, total: number, next?: number) =>
  text(`line ${from}${next === undefined ? '' : `\n\n[${total - next + 1} more lines in file. Use offset=${next} to continue.]`}`);

test('windows that together cover the file are a full read in any arrival order, and a read past the end that came first is not a failed read', () => {
  const observer = createReadObserver();
  const path = '/workspace/checkout/docs/lambda-installation.md';
  // Parallel calls arrive in any order: the probe past the end and the last window come before the first window.
  observer.observe({ path, offset: 459 }, beyond(459, 430));
  observer.observe({ path, offset: 330, limit: 130 }, window(330, 430));
  observer.observe({ path, offset: 1, limit: 329 }, window(1, 430, 330));
  const truncated = '/workspace/checkout/src/contracts/index.ts';
  observer.observe({ path: truncated, offset: 280 }, window(280, 464));
  observer.observe({ path: truncated }, { details: { truncation: { truncated: true, outputLines: 279 } }, content: [{ type: 'text', text: 'x' }] });
  const summary = observer.summary([path, truncated]);
  assert.deepEqual([summary.failedReads, summary.requiredNotFullyRead], [[], []]);
});

test('windows with a gap between them are never a full read, in any order, and a read past the end stays a failed read', () => {
  for (const order of [
    [0, 1],
    [1, 0],
  ]) {
    const observer = createReadObserver();
    const path = '/workspace/checkout/docs/gap.md';
    const reads = [
      () => observer.observe({ path, offset: 1, limit: 100 }, window(1, 300, 101)),
      () => observer.observe({ path, offset: 200, limit: 200 }, window(200, 300)),
    ];
    for (const index of order) reads[index]!();
    observer.observe({ path, offset: 400 }, beyond(400, 300));
    const summary = observer.summary([path]);
    assert.deepEqual([summary.requiredNotFullyRead, summary.failedReads], [[path], [{ path, code: 'READ_BEYOND_END', offset: 400 }]]);
  }
});

test('what bash shows never covers a required source', () => {
  const observer = createReadObserver({ bash: true });
  observer.observeBash();
  observer.observe({ path: '/workspace/checkout/docs/A.md', offset: 1, limit: 10 }, window(1, 30, 11));
  const summary = observer.summary(['/workspace/checkout/docs/A.md']);
  assert.deepEqual([summary.bashCalls, summary.requiredNotFullyRead], [1, ['/workspace/checkout/docs/A.md']]);
});

// A reviewer consults context that lives outside the checkout and the round's artifacts, such as the guest's SDKs, and no required input lives
// there: a read that fails, whatever the code (a refused path shape or a file the guest user cannot open), is an answer, never an unreadable
// source that costs a clean opinion its conclusion.
test('a failed read outside the checkout and the round artifacts is an answer, whatever its code, never a failed source', () => {
  const observer = createReadObserver();
  observer.observe({ path: '/sdks/flutter/packages/flutter/lib/src/painting/box_shadow.dart' }, { error: new Error('READ_PATH_DENIED') });
  observer.observe({ path: '/sdks/flutter/packages/flutter/lib/src/painting/box_shadow.dart', offset: 3 }, { error: new Error('GUEST_READ_FAILED') });
  // The spelling of the path does not matter: `..` is resolved before the decision.
  observer.observe({ path: '/workspace/../sdks/x.dart' }, { error: new Error('READ_PATH_DENIED') });
  // A window past the end of a file never read to its end is no exception.
  observer.observe({ path: '/sdks/lib/box_shadow.dart', offset: 900 }, beyond(900, 20));
  observer.observe({ path: '/host/notes.txt' }, { error: new Error('READ_BINARY_UNSUPPORTED') });
  const summary = observer.summary([]);
  assert.deepEqual([summary.reads, summary.failedReads], [5, []]);
});

test('a path under /workspace or /artifacts keeps its failed read: the checkout, the round artifacts and their denials are unchanged', () => {
  const observer = createReadObserver();
  observer.observe({ path: '/workspace/checkout/src/Denied.java' }, { error: new Error('READ_PATH_DENIED') });
  observer.observe({ path: '/artifacts/factory-output-other/x.json' }, { error: new Error('READ_PATH_DENIED') });
  observer.observe({ path: '/workspace/checkout/src/Gone.java' }, { error: new Error('GUEST_READ_FAILED') });
  assert.deepEqual(observer.summary([]).failedReads, [
    { path: '/workspace/checkout/src/Denied.java', code: 'READ_PATH_DENIED' },
    { path: '/artifacts/factory-output-other/x.json', code: 'READ_PATH_DENIED' },
    { path: '/workspace/checkout/src/Gone.java', code: 'GUEST_READ_FAILED' },
  ]);
});

test('an opinion whose only failed reads are outside the checkout stays clean; a required input never read still makes it incomplete', () => {
  const outside = createReadObserver();
  outside.observe({ path: '/sdks/flutter/packages/flutter/lib/src/painting/box_shadow.dart' }, { error: new Error('READ_PATH_DENIED') });
  outside.observe({ path: '/sdks/lib/box_shadow.dart', offset: 900 }, beyond(900, 20));
  const justify = 'judged with the SDK context read through bash';
  const clean = specOpinion(outside, { round: 7, required: [], justification: justify });
  assert.deepEqual([clean.conclusion, clean.hostChecks.downgraded, clean.hostChecks.failedReads], ['clean', [], []]);
  const unread = specOpinion(outside, { round: 7, required: ['/artifacts/review/r7/index.json'], justification: justify });
  assert.deepEqual(
    [unread.conclusion, unread.hostChecks.downgraded],
    ['incomplete', ['REQUIRED_INPUT_NOT_FULLY_READ']],
    'a required input never read is still incomplete, whatever failed outside',
  );
});

test('a window the Harness kept from the model covers nothing and is a failed read, whatever order the windows were read in', () => {
  const patch = '/artifacts/review/r1/committed.patch';
  const observer = createReadObserver();
  observer.observe({ path: patch, offset: 1, limit: 2 }, text('line 1\nline 2\n\n[3 more lines in file. Use offset=3 to continue.]'));
  observer.observe({ path: patch, offset: 3 }, text('line 3\nline 4\nline 5'));
  assert.deepEqual(observer.summary([patch]).requiredNotFullyRead, []);
  observer.withhold({ path: patch, offset: 3 });
  assert.deepEqual(observer.summary([patch]), {
    reads: 2,
    failedReads: [{ path: patch, code: 'READ_RESULT_WITHHELD', offset: 3 }],
    requiredNotFullyRead: [patch],
  });
  observer.observe({ path: patch, offset: 3 }, text('line 3\nline 4\nline 5'));
  assert.deepEqual(observer.summary([patch]).requiredNotFullyRead, [], 'the window delivered on a second try covers it');
  const outside = createReadObserver();
  outside.withhold({ path: '/sdks/lib/box_shadow.dart' });
  assert.deepEqual(outside.summary([]).failedReads, [], 'a result kept from the model outside the checkout is an answer, as any failed read there');
});
