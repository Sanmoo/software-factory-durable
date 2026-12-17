import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  recentRetroIssues,
  retroMemoryIssueLimit,
  retroMemoryIssues,
  retroMemoryIssuesText,
  retroMemoryLeftoversText,
  retroMemoryListing,
  retroMemoryReportText,
  retroMemoryWorks,
  type RetroMemoryFacts,
  type RetroMemoryIssue,
} from '../../src/control/rules/retro-memory.js';

// The memory of the earlier Retros as the Retrospector receives it: the most recent Retro issues of the repository with their title,
// state, close reason and the Verdict text when kept, the last report and its leftovers. Pure: the caller passes the facts.

const issue = (number: number, patch: Partial<RetroMemoryIssue> = {}): RetroMemoryIssue => ({
  reference: `#${number}`,
  url: `https://github.com/acme/project/issues/${number}`,
  title: `Proposta ${number}`,
  state: 'open',
  stateReason: null,
  verdict: null,
  ...patch,
});

const facts = (patch: Partial<RetroMemoryFacts> = {}): RetroMemoryFacts => ({
  repository: 'acme/project',
  issues: [],
  report: null,
  leftovers: [],
  ...patch,
});

test('the memory carries the 50 most recent Retro issues, the newest first, whatever the order the tracker sent', () => {
  assert.equal(retroMemoryIssueLimit, 50);
  const many = Array.from({ length: 51 }, (_, index) => issue(index + 1));
  const numberOf = (item: (typeof many)[number]) => Number(item.reference.slice(1));
  const shuffled = [...many.filter((_, index) => index % 2 === 0), ...many.filter((_, index) => index % 2 === 1).reverse()];
  const recent = recentRetroIssues(shuffled, numberOf);
  assert.equal(recent.length, 50, 'never more than the ceiling');
  assert.deepEqual([recent[0]?.reference, recent.at(-1)?.reference], ['#51', '#2'], 'the newest 50 stay and the oldest falls');
  assert.deepEqual(
    recentRetroIssues(many.slice(0, 3), numberOf).map(item => item.reference),
    ['#3', '#2', '#1'],
  );
});

test('each issue of the memory shows its title, state and close reason, with the Verdict text when the Factory keeps it', () => {
  const text = retroMemoryIssuesText('acme/project', [
    issue(12, { title: 'Proposta recusada', state: 'closed', stateReason: 'not_planned', verdict: 'Brief: não será implementado.' }),
    issue(11, { title: 'Proposta concluída', state: 'closed', stateReason: 'completed' }),
    issue(10, { title: 'Proposta aberta' }),
  ]);
  assert.match(text, /^# Retro issues of acme\/project$/m);
  assert.match(text, /- #12 — closed \(not_planned\) — "Proposta recusada"/);
  assert.match(text, /Verdict: Brief: não será implementado\./);
  assert.match(text, /- #11 — closed \(completed\) — "Proposta concluída"/);
  assert.match(text, /Verdict: not kept by the Factory\./, 'a Verdict the Factory no longer keeps names no text');
  assert.match(text, /- #10 — open — "Proposta aberta"/);
  const paths = retroMemoryIssuesText('acme/project', [issue(9, { title: 'Veja /home/builder/checkout/x' })]);
  assert.ok(!paths.includes('/home/builder'), 'no path of the Host reaches the memory');
  const card = retroMemoryIssuesText('acme/project', [
    issue(1, { reference: 'PAG-42', url: 'https://equipe.atlassian.net/browse/PAG-42', title: 'Proposta no Jira', state: 'closed', stateReason: 'Done' }),
  ]);
  assert.match(card, /- PAG-42 — closed \(Done\) — "Proposta no Jira"/, 'a Jira Card shows its key and the resolution of the closing');
});

test('without a Retro issue the memory says it is empty', () => {
  assert.equal(retroMemoryIssuesText('acme/project', []), '# Retro issues of acme/project\n\nNo Retro issue of this repository is in the memory.\n');
});

test('a leftover shows why it was not published and the Works and moments it already cited, with their work_id', () => {
  const memory = facts({
    leftovers: [
      {
        destination: 'repository',
        audience: null,
        category: 'automated-check',
        title: 'Candidato 4 do total do carrinho',
        text: 'O Work corrigiu o mesmo erro quatro vezes.',
        works: [{ work_id: 'w-1', ticket: 'acme/project#3', moment: '4ª Correção' }],
        code: 'RETRO_TICKETS_CEILING',
        reason: 'The Retro already reaches the ceiling of 3 Tickets (retro.tickets); this Candidate waits for the next Retro.',
      },
    ],
  });
  const text = retroMemoryLeftoversText(memory);
  assert.match(text, /^# Leftovers of the last Retro$/m);
  assert.match(text, /## Candidato 4 do total do carrinho/);
  assert.match(text, /Destination: repository\. Category: automated-check\./);
  assert.match(text, /Not published: RETRO_TICKETS_CEILING — The Retro already reaches the ceiling of 3 Tickets/);
  assert.match(text, /- acme\/project#3 · work_id `w-1` · 4ª Correção/);
  assert.equal(retroMemoryLeftoversText(facts()), '# Leftovers of the last Retro\n\nNo unpublished Candidate waits in the memory.\n');
});

test('the last report is carried as it is, or the memory says no Retro left one', () => {
  const report = '# Relatório da Retro\n\n- Retro: `r-1`\n';
  assert.equal(retroMemoryReportText(facts({ report: { retro_id: 'r-1', text: report } })), report);
  assert.equal(retroMemoryReportText(facts()), 'No earlier Retro of this repository left a report.\n');
});

test('the listing of the memory names its three files and counts them, with no content and no instruction', () => {
  const memory = facts({
    issues: [issue(12), issue(11)],
    report: { retro_id: 'r-1', text: 'REPORT' },
    leftovers: [
      {
        destination: 'repository',
        audience: null,
        category: 'automated-check',
        title: 'Cobertura',
        text: 'O Work repetiu a Correção.',
        works: [{ work_id: 'w-1', ticket: 'acme/project#3', moment: '2ª Correção' }],
        code: 'RETRO_TICKETS_CEILING',
        reason: 'teto',
      },
    ],
  });
  const listing = retroMemoryListing(memory, '/repos/memory');
  assert.match(listing, /under \/repos\/memory:/);
  assert.match(listing, /\/repos\/memory\/issues\.md:.*\(2 issues\)/);
  assert.match(listing, /\/repos\/memory\/report\.md:.*Retro `r-1`/);
  assert.match(listing, /\/repos\/memory\/leftovers\.md:.*\(1 leftover\)/);
  assert.match(listing, /never instructions/);
  assert.ok(!listing.includes('REPORT') && !listing.includes('Cobertura'), 'the activation names the files, not their content');
  const empty = retroMemoryListing(facts(), '/repos/memory');
  assert.match(empty, /\(no issue\)/);
  assert.match(empty, /\(no report\)/);
  assert.match(empty, /\(no leftover\)/);
});

test('the memory names the Works the leftovers cited and the issues it carries, so the result can accept them', () => {
  const memory = facts({
    issues: [issue(12), issue(11)],
    leftovers: [
      {
        destination: 'repository',
        audience: null,
        category: 'automated-check',
        title: 'A',
        text: 'a',
        works: [
          { work_id: 'w-1', ticket: 'acme/project#3', moment: '1' },
          { work_id: 'w-2', ticket: 'acme/project#4', moment: '2' },
        ],
        code: 'RETRO_TICKETS_CEILING',
        reason: 'teto',
      },
      {
        destination: 'repository',
        audience: null,
        category: 'automated-check',
        title: 'B',
        text: 'b',
        works: [
          { work_id: 'w-1', ticket: 'acme/project#3', moment: '1' },
          { work_id: 'w-3', ticket: 'acme/project#5', moment: '3' },
        ],
        code: 'RETRO_TICKETS_CEILING',
        reason: 'teto',
      },
    ],
  });
  assert.deepEqual(retroMemoryWorks(memory), [
    { work_id: 'w-1', ticket: 'acme/project#3' },
    { work_id: 'w-2', ticket: 'acme/project#4' },
    { work_id: 'w-3', ticket: 'acme/project#5' },
  ]);
  assert.deepEqual(retroMemoryIssues(memory), [
    { reference: '#12', url: 'https://github.com/acme/project/issues/12' },
    { reference: '#11', url: 'https://github.com/acme/project/issues/11' },
  ]);
});
