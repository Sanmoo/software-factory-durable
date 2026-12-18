import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  hostPathFree,
  retroSessionRequest,
  retroWorkIndexText,
  withoutHostPaths,
  type RetroSessionWork,
  type RetroWorkIndex,
} from '../../src/control/rules/retro-index.js';

// The index the Factory writes for each Work it hands to the Retrospector: the timeline, the signals, the Corrections, the Opinions, the
// Findings, the Treatments, the declared gates and the cost, and no path of the Host.
const facts = (patch: Partial<RetroWorkIndex> = {}): RetroWorkIndex => ({
  ticket: 'acme/project#12',
  repository: 'acme/project',
  result: 'delivered',
  costUsd: 1.5,
  signals: ['correction', 'question'],
  timeline: [{ at: '2026-01-01T00:00:00.000Z', what: 'admitted' }],
  corrections: [{ at: '2026-01-02T00:00:00.000Z', code: 'failed-check', subject: 'ci' }],
  humanRepairs: [{ at: '2026-01-03T00:00:00.000Z', what: 'human repair request: review' }],
  humanCommits: [{ at: '2026-01-04T00:00:00.000Z', commit: 'a'.repeat(40), summary: 'a human change' }],
  opinions: [{ round: 1, role: 'standards', conclusion: 'clean', code: null }],
  findings: [{ round: 1, role: 'spec', summary: 'the page misses the validation' }],
  treatments: [{ round: 1, role: 'spec', finding: 'F1', outcome: 'fixed', justification: null }],
  gates: [{ at: '2026-01-05T00:00:00.000Z', gate: 'test:ci', outcome: 'passed', reason: null }],
  ...patch,
});

test('the index carries every item the Retrospector decides on, and the cost as the SDK estimates it', () => {
  const text = retroWorkIndexText(facts());
  for (const rule of [
    '# Work acme/project#12',
    '- Repository: acme/project',
    '- Result: delivered',
    '- Cost: 1.50 USD (SDK estimate)',
    '- Signals: correction, question',
    '## Timeline',
    '2026-01-01T00:00:00.000Z admitted',
    '## Corrections',
    '2026-01-02T00:00:00.000Z failed-check · ci',
    '## Human repair requests',
    'human repair request: review',
    '## Human commits incorporated',
    'a'.repeat(40),
    '## Opinions',
    'round 1 · standards · clean',
    '## Findings',
    'round 1 · spec · the page misses the validation',
    '## Treatments',
    'round 1 · spec · fixed · F1',
    '## Declared gates',
    '2026-01-05T00:00:00.000Z test:ci · passed',
  ])
    assert.ok(text.includes(rule), rule);
  assert.match(retroWorkIndexText(facts({ costUsd: null, signals: [] })), /- Cost: not measured\n.*- Signals: none/s);
  assert.match(retroWorkIndexText(facts({ timeline: [], corrections: [] })), /## Timeline\n\n- none/);
});

test('no path of the Host reaches the index, whatever the text a person wrote', () => {
  const text = retroWorkIndexText(
    facts({
      findings: [{ round: 1, role: 'spec', summary: 'the file /workspace/checkout/src/x.ts is read from /repos/clone' }],
      corrections: [{ at: '2026-01-02T00:00:00.000Z', code: 'failed-check', subject: '/home/builder/out.txt' }],
    }),
  );
  assert.doesNotMatch(text, /\/workspace|\/home\/builder/);
  assert.match(text, /the file <path> is read from <path>/);
  assert.equal(hostPathFree('a relative path docs/x.md is fine'), true);
  assert.equal(hostPathFree('see https://github.com/acme/project'), true);
  assert.equal(withoutHostPaths('/var/tmp/x'), '<path>');
  // A single segment of the Host's tree is a path too, and a fraction or a URL is not.
  assert.equal(withoutHostPaths('the logs sat in /tmp and the credential in /root'), 'the logs sat in <path> and the credential in <path>');
  assert.equal(withoutHostPaths('/workspace'), '<path>');
  assert.equal(hostPathFree('half of 1/2 and the page https://example.invalid/a/b'), true);
  // A text with a line break never breaks the list it belongs to.
  assert.match(retroWorkIndexText(facts({ timeline: [{ at: 'now', what: 'one\ntwo' }] })), /- now one two/);
});

test('the index lists each session with its role, Execution, format and the path the commands see, or the code that kept it out', () => {
  const text = retroWorkIndexText(
    facts({
      sessions: [
        { role: 'builder', executionId: 'e-1', format: 'pi-session-jsonl-v3', path: '/repos/sessions/w-1/e-1.jsonl', code: null },
        { role: 'reviewer', executionId: 'e-2', format: 'claude-code-native', path: null, code: 'SESSION_COPY_HASH_MISMATCH' },
        { role: 'reviewer', executionId: 'e-3', format: null, path: null, code: 'SESSION_FILE_UNSAFE' },
      ],
    }),
  );
  assert.ok(
    text.includes(
      '## Sessions\n\n- builder · Execution e-1 · pi-session-jsonl-v3 · /repos/sessions/w-1/e-1.jsonl\n' +
        '- reviewer · Execution e-2 · claude-code-native · unavailable: SESSION_COPY_HASH_MISMATCH\n' +
        '- reviewer · Execution e-3 · unknown · unavailable: SESSION_FILE_UNSAFE',
    ),
    text,
  );
  assert.match(retroWorkIndexText(facts()), /## Sessions\n\n- none/);
});

test("#1169: the Retro is handed the working and the Reviewers' copies of an Execution, never another Builder session it recorded", () => {
  const hash = (letter: string) => letter.repeat(64);
  const request = retroSessionRequest({
    work_id: 'w-1',
    previousExecutions: [],
    execution: { executionId: 'e-1', invocationId: 'i-e-1', dispatch: { boot: null }, end: null },
    retention: {
      sessions: [
        { id: 'session:e-1', role: 'builder', executionId: 'e-1', sha256: hash('a'), state: 'preserved', code: null },
        {
          id: 'session:e-1--iv-0123456789abcdef',
          role: 'builder',
          executionId: 'e-1',
          sha256: hash('b'),
          state: 'preserved',
          code: null,
          invocationId: 'i-pub',
        },
      ],
    },
  } as unknown as RetroSessionWork);
  assert.deepEqual(
    request.executions[0]?.copies.map(copy => copy.name),
    ['e-1'],
  );
});

test('the sessions of a Work are asked of every Execution, oldest first, with its copies and the format its Harness recorded', () => {
  const hash = (letter: string) => letter.repeat(64);
  const ref = (executionId: string, boot: string) => `r/${boot}/w-aaaaaa/profile/sessions/${executionId}.jsonl`;
  // The rule reads these fields of the record; the rest of an Execution is not its business.
  const work = {
    work_id: 'w-1',
    previousExecutions: [
      {
        executionId: 'e-1',
        invocationId: 'i-e-1',
        dispatch: { boot: 'boot-a' },
        end: { session: { ref: ref('e-1', 'boot-a'), sha256: hash('b'), format: 'pi-session-jsonl-v3' } },
      },
      {
        executionId: 'e-2',
        invocationId: 'i-e-2',
        dispatch: { boot: 'boot-b' },
        end: { session: { ref: ref('e-2', 'boot-b'), sha256: hash('c'), format: 'claude-code-native' } },
      },
    ],
    execution: { executionId: 'e-3', invocationId: 'i-e-3', dispatch: { boot: null }, end: null },
    retention: {
      sessions: [
        { id: 'session:e-3', role: 'builder', executionId: 'e-3', sha256: hash('a'), state: 'failed', code: 'SESSION_FILE_UNSAFE' },
        { id: 'session:e-1', role: 'builder', executionId: 'e-1', sha256: hash('b'), state: 'preserved', code: null },
        {
          id: 'session:e-2--rv-0123456789abcdef',
          role: 'reviewer',
          executionId: 'e-2',
          sha256: hash('d'),
          state: 'preserved',
          code: null,
          usage: { sha256: hash('e'), bytes: 1 },
        },
        {
          id: 'session:e-9--rv-aaaaaaaaaaaaaaaa',
          role: 'reviewer',
          executionId: 'e-9',
          sha256: hash('f'),
          state: 'lost',
          code: 'SESSION_FILE_MISSING',
        },
      ],
    },
  } as unknown as RetroSessionWork;
  assert.deepEqual(retroSessionRequest(work), {
    workId: 'w-1',
    executions: [
      {
        executionId: 'e-1',
        invocationId: 'i-e-1',
        boot: 'boot-a',
        builder: { ref: ref('e-1', 'boot-a'), sha256: hash('b'), format: 'pi-session-jsonl-v3' },
        copies: [{ name: 'e-1', role: 'builder', sha256: hash('b'), state: 'preserved', code: null, usage: false }],
      },
      {
        executionId: 'e-2',
        invocationId: 'i-e-2',
        boot: 'boot-b',
        builder: { ref: ref('e-2', 'boot-b'), sha256: hash('c'), format: 'claude-code-native' },
        copies: [{ name: 'e-2--rv-0123456789abcdef', role: 'reviewer', sha256: hash('d'), state: 'preserved', code: null, usage: true }],
      },
      {
        executionId: 'e-3',
        invocationId: 'i-e-3',
        boot: null,
        builder: null,
        copies: [{ name: 'e-3', role: 'builder', sha256: hash('a'), state: 'failed', code: 'SESSION_FILE_UNSAFE', usage: false }],
      },
      {
        executionId: 'e-9',
        invocationId: null,
        boot: null,
        builder: null,
        copies: [
          {
            name: 'e-9--rv-aaaaaaaaaaaaaaaa',
            role: 'reviewer',
            sha256: hash('f'),
            state: 'lost',
            code: 'SESSION_FILE_MISSING',
            usage: false,
          },
        ],
      },
    ],
  });
  // A record without the format names the Pi's (the Harness did not exist when it was written).
  const old = retroSessionRequest({
    work_id: 'w-2',
    previousExecutions: [],
    execution: { executionId: 'e-1', invocationId: 'i-e-1', end: { session: { ref: ref('e-1', 'boot-a'), sha256: hash('a') } } },
  } as unknown as RetroSessionWork);
  assert.deepEqual(old.executions[0]?.builder?.format, 'pi-session-jsonl-v3');
  assert.deepEqual(retroSessionRequest({ work_id: 'w-3', previousExecutions: [], execution: null }), { workId: 'w-3', executions: [] });
});
