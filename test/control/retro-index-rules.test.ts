import assert from 'node:assert/strict';
import { test } from 'node:test';
import { hostPathFree, retroWorkIndexText, withoutHostPaths, type RetroWorkIndex } from '../../src/control/rules/retro-index.js';

// The index the Factory writes for each Work it hands to the Retrospector: every item of the spec's "Entradas" and no path of the Host.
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
  validations: [{ at: '2026-01-05T00:00:00.000Z', gate: 'preservation', outcome: 'accepted', code: null }],
  ...patch,
});

test('AC3: the index carries every item the Retrospector decides on, and the cost as the SDK estimates it', () => {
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
    '## Validations',
    'preservation · accepted',
  ])
    assert.ok(text.includes(rule), rule);
  assert.match(retroWorkIndexText(facts({ costUsd: null, signals: [] })), /- Cost: not measured\n.*- Signals: none/s);
  assert.match(retroWorkIndexText(facts({ timeline: [], corrections: [] })), /## Timeline\n\n- none/);
});

test('AC3: no path of the Host reaches the index, whatever the text a person wrote', () => {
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
  // A text with a line break never breaks the list it belongs to.
  assert.match(retroWorkIndexText(facts({ timeline: [{ at: 'now', what: 'one\ntwo' }] })), /- now one two/);
});
