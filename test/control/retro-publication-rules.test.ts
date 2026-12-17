import assert from 'node:assert/strict';
import { test } from 'node:test';
import { retroCandidateMarker } from '../../src/contracts/index.js';
import {
  retroCandidateHeader,
  retroCandidateIssueBody,
  retroCandidateTitle,
  retroPublicationAttemptLimit,
  retroPublicationBackoffMs,
  retroPublicationPlan,
  type RetroIssueEvidence,
} from '../../src/control/rules/retro-publication.js';

// The publication plan of a Retro result and the issue a repository Candidate becomes: pure rules over the ordered Candidates, the
// ceiling of Tickets and the evidence links, with no storage, clock or tracker.
const candidate = (name: string, destination: 'repository' | 'factory' = 'repository') => ({ name, destination });

test('the publication plan takes the repository Candidates in result order up to the ceiling and leaves the rest over', () => {
  const candidates = [candidate('first'), candidate('factory', 'factory'), candidate('second'), candidate('third'), candidate('fourth')];
  const plan = retroPublicationPlan(candidates, 2);
  assert.deepEqual(
    plan.publish.map(item => item.name),
    ['first', 'second'],
    'the first repository Candidates in the order the Retrospector gave them',
  );
  assert.deepEqual(
    plan.overCeiling.map(item => item.name),
    ['third', 'fourth'],
    'the repository Candidates past the ceiling are the leftovers, in the same order',
  );
  assert.deepEqual(retroPublicationPlan(candidates, 10).overCeiling, [], 'a ceiling above the count leaves nothing over');
  assert.deepEqual(retroPublicationPlan(candidates, 0).publish, [], 'no Tickets are published with a ceiling of zero');
  assert.deepEqual(
    retroPublicationPlan([candidate('factory', 'factory')], 3),
    { publish: [], overCeiling: [] },
    'a Candidate of the Factory is never published as an issue',
  );
});

const evidence = (patch: Partial<RetroIssueEvidence> = {}): RetroIssueEvidence => ({
  ticket: 'acme/project#1',
  ticketUrl: 'https://github.com/acme/project/issues/1',
  pullRequest: { number: 5, url: 'https://github.com/acme/project/pull/5' },
  moment: 'Correção c-1',
  ...patch,
});

test('the issue body carries its marker, the fixed header with the Retro, the Candidate text and the evidence as links', () => {
  const body = retroCandidateIssueBody({
    candidate_id: '0b9c6a52-3d3e-4c8f-9a51-000000000009',
    retro: { retro_id: '0b9c6a52-3d3e-4c8f-9a51-000000000001', repository: 'acme/project', registeredAt: '2026-12-14T10:00:00.000Z' },
    text: 'O Work corrigiu o mesmo erro duas vezes: um teste do total evitaria a Correção.',
    evidence: [evidence()],
  });
  const lines = body.split('\n');
  assert.equal(lines[0], retroCandidateMarker('0b9c6a52-3d3e-4c8f-9a51-000000000009'), 'the marker is the first line, for the search before creating');
  assert.ok(lines[0]!.startsWith('<!-- software-factory:retro-candidate:'));
  assert.ok(body.includes(`**${retroCandidateHeader}**`));
  assert.match(body, /Candidato de Retro, gerado por IA/);
  assert.ok(body.includes('0b9c6a52-3d3e-4c8f-9a51-000000000001'), 'the header names the Retro');
  assert.ok(body.includes('O Work corrigiu o mesmo erro duas vezes: um teste do total evitaria a Correção.'));
  assert.ok(body.includes('[acme/project#1](https://github.com/acme/project/issues/1)'), 'the evidence links the cited Work Ticket');
  assert.ok(body.includes('[PR #5](https://github.com/acme/project/pull/5)'), 'the evidence links the pull request of the cited Work');
  assert.ok(body.includes('Correção c-1'));
});

test('the evidence of a Work without a pull request links only its Ticket, and no host path reaches the body', () => {
  const body = retroCandidateIssueBody({
    candidate_id: '0b9c6a52-3d3e-4c8f-9a51-000000000009',
    retro: { retro_id: '0b9c6a52-3d3e-4c8f-9a51-000000000001', repository: 'acme/project', registeredAt: '2026-12-14T10:00:00.000Z' },
    text: 'O arquivo /workspace/checkout/src/x.ts e o índice /repos/index/a.md confundiram o agente.',
    evidence: [evidence({ pullRequest: null, moment: 'o log /home/builder/out.txt' })],
  });
  assert.doesNotMatch(body, /\/workspace|\/home\/builder|\/repos/);
  assert.ok(body.includes('O arquivo <path> e o índice <path>'));
  assert.ok(body.includes('o log <path>'));
  assert.ok(body.includes('[acme/project#1](https://github.com/acme/project/issues/1) — o log <path>'));
  assert.doesNotMatch(body, /PR #/);
  assert.ok(body.includes('https://github.com/acme/project/issues/1'), 'a tracker URL is a link, never a host path');
});

test('the publication attempts back off exponentially up to a ceiling', () => {
  assert.equal(retroPublicationAttemptLimit, 5, 'the ceiling of attempts of one Retro');
  assert.deepEqual(
    [1, 2, 3, 4, 5, 10].map(attempts => retroPublicationBackoffMs(attempts, 60_000)),
    [60_000, 120_000, 240_000, 480_000, 960_000, 960_000],
    'the wait doubles with the attempts already made and stops doubling at sixteen times the base',
  );
});

test('the issue title loses the host paths as the body does', () => {
  assert.equal(retroCandidateTitle('Primeiro /workspace/checkout/a.ts'), 'Primeiro <path>');
  assert.equal(retroCandidateTitle('Um check para o total do carrinho'), 'Um check para o total do carrinho');
});
