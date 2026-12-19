import assert from 'node:assert/strict';
import { test } from 'node:test';
import { untilHolds } from '../runner/budget.js';
import { retroPublicationAttemptLimit, retroPublicationBackoffMs } from '../../src/control/rules/retro-publication.js';
import { retroDayMs } from '../../src/control/rules/retro-schedule.js';
import { call } from './triage-investigation-fixture.js';
import { retroWorld } from './retro-investigation-fixture.js';
import { seedRetroWorks, type SeededWork } from './retro-fixture.js';
import { card, jiraDoubles, type JiraRemote } from './jira-doubles.js';

// The publication of the repository Candidates of a Retro as GitHub issues or Jira Cards with a Triage request: the ceiling, the retry of a
// transient failure, a restart without a duplicate, a definitive refusal left in the report and the repository output off or unavailable.
// Real Control, storage, Retrospector session and clone; the trackers are the in-memory doubles.
const difficult: SeededWork = {
  number: 1,
  patch: {
    result: 'delivered',
    corrections: [{ correctionId: 'c-1' } as never],
    pullRequest: { number: 7, url: 'https://github.com/acme/project/pull/7' },
  },
};
const candidate = (title: string) => ({
  destination: 'repository',
  category: 'automated-check',
  title,
  text: 'O Work corrigiu o mesmo erro duas vezes: um teste do total evitaria a Correção.',
  evidence: [{ work_id: '', moment: 'Correção c-1' }],
});
const retroIssues = (w: Awaited<ReturnType<typeof retroWorld>>) =>
  w.remote.issues.filter(item => (item.body ?? '').includes('<!-- software-factory:retro-candidate:'));
/** How many creation attempts reached the tracker double; each is one single-use grant in the real adapter. */
const issued = (w: Awaited<ReturnType<typeof retroWorld>>) => w.github.calls.filter(item => item.method === 'createRetroIssue').length;

test('a repository Candidate becomes an issue with the header, the text, the evidence links and the two labels, and the CLI shows its link', async t => {
  let workId = '';
  const w = await retroWorld(t, {
    works: [difficult],
    script: [
      () =>
        call('concluir_retro', {
          works: [{ work_id: workId, state: 'investigated' }],
          candidates: [{ ...candidate('Um check para o total do carrinho'), evidence: [{ work_id: workId, moment: 'Correção c-1' }] }],
        }),
    ],
  });
  workId = w.ids[0]!;
  const registered = await w.firstRetro();
  const retro = await w.settled(registered.retro_id, 'completed');
  const published = retro.candidates[0]!;
  assert.equal(published.publication?.state, 'published', JSON.stringify(published.publication));
  const issues = retroIssues(w);
  assert.equal(issues.length, 1, 'one issue for the Candidate');
  const issue = issues[0]!;
  assert.equal(published.publication?.state === 'published' && published.publication.issue.url, issue.ref.url, 'the CLI shows the issue link');
  assert.equal(issue.title, 'Um check para o total do carrinho');
  const lines = (issue.body ?? '').split('\n');
  assert.match(lines[0]!, /^<!-- software-factory:retro-candidate:[0-9a-f-]{36} -->$/);
  assert.ok(issue.body!.includes('**Candidato de Retro, gerado por IA**'));
  assert.ok(issue.body!.includes(registered.retro_id), 'the header names the Retro');
  assert.ok(issue.body!.includes('O Work corrigiu o mesmo erro duas vezes: um teste do total evitaria a Correção.'));
  assert.ok(issue.body!.includes('[acme/project#1](https://github.com/acme/project/issues/1)'), 'the evidence links the Ticket of the cited Work');
  assert.ok(issue.body!.includes('[PR #7](https://github.com/acme/project/pull/7)'), 'the evidence links the pull request of the cited Work');
  assert.deepEqual(
    issue.labels?.map(label => label.name),
    ['factory:retro', 'needs-triage'],
  );
  for (const hostPath of [w.dir, w.root, '/workspace/checkout', '/artifacts'])
    assert.ok(!issue.body!.includes(hostPath), `the body carries no host path (${hostPath})`);
});

test('repository Candidates past retro.tickets stay not published by ceiling, in result order, and a Factory Candidate is untouched', async t => {
  let workId = '';
  const w = await retroWorld(t, {
    works: [difficult],
    settings: { tickets: 1 },
    script: [
      () =>
        call('concluir_retro', {
          works: [{ work_id: workId, state: 'investigated' }],
          candidates: [
            { ...candidate('Primeiro /workspace/checkout/a.ts'), evidence: [{ work_id: workId, moment: 'Correção c-1' }] },
            {
              destination: 'factory',
              audience: 'operator',
              category: 'tool-economy',
              title: 'Da fábrica',
              text: 'O pedido custou chamadas.',
              evidence: [{ work_id: workId, moment: 'Correção c-1' }],
            },
            { ...candidate('Segundo'), evidence: [{ work_id: workId, moment: 'Correção c-1' }] },
          ],
        }),
    ],
  });
  workId = w.ids[0]!;
  const registered = await w.firstRetro();
  const retro = await w.settled(registered.retro_id, 'completed');
  assert.deepEqual(
    retro.candidates.map(item => [item.destination, item.title, item.publication?.state ?? null]),
    [
      ['repository', 'Primeiro /workspace/checkout/a.ts', 'published'],
      ['factory', 'Da fábrica', null],
      ['repository', 'Segundo', 'not-published'],
    ],
  );
  assert.deepEqual(
    retro.candidates.map(item => (item.publication?.state === 'not-published' ? item.publication.code : null)),
    [null, null, 'RETRO_TICKETS_CEILING'],
  );
  assert.deepEqual(
    retroIssues(w).map(item => item.title),
    ['Primeiro <path>'],
    'only the first repository Candidate becomes an issue, its title without the host path',
  );
});

test('a transient failure of the tracker is tried again on the next pass, and the Retro only concludes after the issue exists', async t => {
  let workId = '';
  const w = await retroWorld(t, {
    works: [difficult],
    script: [
      () =>
        call('concluir_retro', {
          works: [{ work_id: workId, state: 'investigated' }],
          candidates: [{ ...candidate('Um check'), evidence: [{ work_id: workId, moment: 'Correção c-1' }] }],
        }),
    ],
  });
  workId = w.ids[0]!;
  w.remote.retroIssueOutcomes = ['unknown-not-created'];
  const registered = await w.firstRetro();
  const publishing = await w.settled(registered.retro_id, 'publishing');
  assert.equal(publishing.state, 'publishing', 'the Retro waits for the publication');
  assert.equal(publishing.candidates[0]!.publication?.state, 'pending');
  assert.equal(retroIssues(w).length, 0, 'the failed attempt created nothing');
  await untilHolds(
    () => 'the transient publication attempt',
    async () => {
      if (issued(w) >= 1) return true;
      await w.poll();
      return issued(w) >= 1;
    },
  );
  w.advance(retroPublicationBackoffMs(1, 60_000));
  const retro = await w.settled(registered.retro_id, 'completed');
  assert.equal(retro.candidates[0]!.publication?.state, 'published');
  assert.equal(retroIssues(w).length, 1, 'the retry created the issue once');
  assert.equal(w.github.calls.filter(item => item.method === 'createRetroIssue').length, 2, 'the transient failure was tried again');
});

test('a restart in the middle of the publication finds the marker and never creates the same issue twice', async t => {
  let workId = '';
  const w = await retroWorld(t, {
    works: [difficult],
    script: [
      () =>
        call('concluir_retro', {
          works: [{ work_id: workId, state: 'investigated' }],
          candidates: [{ ...candidate('Um check'), evidence: [{ work_id: workId, moment: 'Correção c-1' }] }],
        }),
    ],
  });
  workId = w.ids[0]!;
  // The issue is created, but its answer is lost: the Factory does not know it was published.
  w.remote.retroIssueOutcomes = ['unknown-created'];
  const registered = await w.firstRetro();
  const publishing = await w.settled(registered.retro_id, 'publishing');
  assert.equal(publishing.candidates[0]!.publication?.state, 'pending');
  await untilHolds(
    () => 'the issue created with a lost answer to appear in the GitHub world',
    async () => {
      if (retroIssues(w).length > 0) return true;
      await w.poll();
      return retroIssues(w).length > 0;
    },
  );
  assert.equal(retroIssues(w).length, 1, 'the issue already exists when the Factory restarts');
  assert.equal((await w.retro(registered.retro_id))?.state, 'publishing', 'the lost answer keeps the Retro publishing');
  await w.restart();
  w.advance(retroPublicationBackoffMs(1, 60_000));
  const retro = await w.settled(registered.retro_id, 'completed');
  assert.equal(retro.candidates[0]!.publication?.state, 'published');
  assert.equal(retroIssues(w).length, 1, 'the restart found the marker and did not create another issue');
  assert.equal(w.github.calls.filter(item => item.method === 'createRetroIssue').length, 1, 'no second creation after the restart');
});

test('a persistent failure is not tried again before the growing spacing between publication attempts', async t => {
  let workId = '';
  const w = await retroWorld(t, {
    works: [difficult],
    script: [
      () =>
        call('concluir_retro', {
          works: [{ work_id: workId, state: 'investigated' }],
          candidates: [{ ...candidate('Um check'), evidence: [{ work_id: workId, moment: 'Correção c-1' }] }],
        }),
    ],
  });
  workId = w.ids[0]!;
  w.remote.retroIssueOutcomes = ['unknown-not-created', 'unknown-not-created'];
  const registered = await w.firstRetro();
  await w.settled(registered.retro_id, 'publishing');
  await untilHolds(
    () => 'the first publication attempt',
    async () => {
      if (issued(w) >= 1) return true;
      await w.poll();
      return issued(w) >= 1;
    },
  );
  assert.equal(issued(w), 1, 'the first attempt was made');
  for (let cycle = 0; cycle < 3; cycle += 1) await w.poll();
  assert.equal(issued(w), 1, 'no attempt nor grant before the spacing elapses');
  w.advance(retroPublicationBackoffMs(1, 60_000) - 1);
  await w.poll();
  assert.equal(issued(w), 1, 'one millisecond before the first spacing no attempt is made');
  w.advance(1);
  await w.poll();
  assert.equal(issued(w), 2, 'the second attempt runs when the first spacing elapses');
  for (let cycle = 0; cycle < 3; cycle += 1) await w.poll();
  assert.equal(issued(w), 2, 'the next attempt waits the doubled spacing');
  w.advance(retroPublicationBackoffMs(2, 60_000) - 1);
  await w.poll();
  assert.equal(issued(w), 2, 'one millisecond before the doubled spacing no attempt is made');
  w.advance(1);
  await w.poll();
  assert.equal(issued(w), 3, 'the third attempt runs when the doubled spacing elapses');
  const retro = await w.settled(registered.retro_id, 'completed');
  assert.equal(retro.candidates[0]!.publication?.state, 'published');
});

test('a creation that throws holds the publication with its code as one attempt, spaced like any other', async t => {
  let workId = '';
  const w = await retroWorld(t, {
    works: [difficult],
    script: [
      () =>
        call('concluir_retro', {
          works: [{ work_id: workId, state: 'investigated' }],
          candidates: [{ ...candidate('Um check'), evidence: [{ work_id: workId, moment: 'Correção c-1' }] }],
        }),
    ],
  });
  workId = w.ids[0]!;
  const create = w.github.tracker.createRetroIssue!.bind(w.github.tracker);
  let thrown = 0;
  w.github.tracker.createRetroIssue = async (...args) => {
    if (thrown === 0) {
      thrown += 1;
      throw new Error('RETRO_TRACKER_BROKEN');
    }
    return create(...args);
  };
  const registered = await w.firstRetro();
  await w.settled(registered.retro_id, 'publishing');
  await untilHolds(
    () => 'the attempt that throws',
    async () => {
      if (thrown >= 1) return true;
      await w.poll();
      return thrown >= 1;
    },
  );
  assert.equal((await w.retro(registered.retro_id))?.publishingHold?.code, 'RETRO_TRACKER_BROKEN', 'the hold says why');
  for (let cycle = 0; cycle < 3; cycle += 1) await w.poll();
  assert.equal(issued(w), 0, 'no attempt before the spacing elapses');
  w.advance(retroPublicationBackoffMs(1, 60_000));
  const retro = await w.settled(registered.retro_id, 'completed');
  assert.equal(retro.candidates[0]!.publication?.state, 'published');
});

test('a rate-limit wait is not an attempt: the next one waits the whole window, and a window longer than the ceiling still publishes', async t => {
  let workId = '';
  const w = await retroWorld(t, {
    works: [difficult],
    script: [
      () =>
        call('concluir_retro', {
          works: [{ work_id: workId, state: 'investigated' }],
          candidates: [{ ...candidate('Um check'), evidence: [{ work_id: workId, moment: 'Correção c-1' }] }],
        }),
    ],
  });
  workId = w.ids[0]!;
  const windowMs = 3_600_000;
  const limited = retroPublicationAttemptLimit + 1;
  w.remote.retroIssueRateWaitSeconds = windowMs / 1000;
  w.remote.retroIssueOutcomes = Array.from({ length: limited }, () => 'rate-limited' as const);
  const registered = await w.firstRetro();
  await w.settled(registered.retro_id, 'publishing');
  await untilHolds(
    () => 'the first publication attempt',
    async () => {
      if (issued(w) >= 1) return true;
      await w.poll();
      return issued(w) >= 1;
    },
  );
  w.advance(retroPublicationBackoffMs(retroPublicationAttemptLimit, 60_000));
  await w.poll();
  assert.equal(issued(w), 1, 'no attempt before the rate-limit window ends, even past the longest spacing');
  w.advance(windowMs - retroPublicationBackoffMs(retroPublicationAttemptLimit, 60_000) - 1);
  await w.poll();
  assert.equal(issued(w), 1, 'one millisecond before the window ends no attempt is made');
  for (let made = 1; made <= limited; made += 1) {
    w.advance(made === 1 ? 1 : windowMs);
    await w.poll();
    assert.equal(issued(w), made + 1, `attempt ${made + 1} runs when the window ends`);
    if (made < limited) assert.equal((await w.retro(registered.retro_id))?.state, 'publishing', 'the rate limit spends no attempt of the ceiling');
  }
  const retro = await w.settled(registered.retro_id, 'completed');
  assert.equal(retro.candidates[0]!.publication?.state, 'published', 'the Candidate is published after more rate limits than the ceiling');
});

test('the hold of the publication appears in factory retro <id> and in the status while the Retro is publishing, and is cleared when resolved', async t => {
  let workId = '';
  const w = await retroWorld(t, {
    works: [difficult],
    script: [
      () =>
        call('concluir_retro', {
          works: [{ work_id: workId, state: 'investigated' }],
          candidates: [{ ...candidate('Um check'), evidence: [{ work_id: workId, moment: 'Correção c-1' }] }],
        }),
    ],
  });
  workId = w.ids[0]!;
  w.remote.retroIssueOutcomes = ['unknown-not-created'];
  const registered = await w.firstRetro();
  await w.settled(registered.retro_id, 'publishing');
  await untilHolds(
    () => 'the held publication attempt',
    async () => {
      if (issued(w) >= 1) return true;
      await w.poll();
      return issued(w) >= 1;
    },
  );
  const held = (await w.retro(registered.retro_id))?.publishingHold;
  assert.ok(held, 'factory retro <id> shows the hold of the publication');
  assert.equal(held.code, 'GITHUB_TRANSPORT_UNAVAILABLE');
  assert.ok(Number.isFinite(Date.parse(held.at)), 'the hold carries the instant it was recorded');
  const status = await w.status();
  assert.deepEqual(status.retro?.repositories[0]?.last?.publishingHold, held, 'status shows the same hold and instant');
  w.advance(retroPublicationBackoffMs(1, 60_000));
  const retro = await w.settled(registered.retro_id, 'completed');
  assert.equal(retro.publishingHold, null, 'factory retro <id> drops the hold once resolved');
  assert.equal((await w.status()).retro?.repositories[0]?.last?.publishingHold, null, 'status drops the hold once resolved');
});

test('`retro cancel` refuses a Retro still publishing with the reason, and its publication goes on to the issue', async t => {
  let workId = '';
  const w = await retroWorld(t, {
    works: [difficult],
    script: [
      () =>
        call('concluir_retro', {
          works: [{ work_id: workId, state: 'investigated' }],
          candidates: [{ ...candidate('Um check'), evidence: [{ work_id: workId, moment: 'Correção c-1' }] }],
        }),
    ],
  });
  workId = w.ids[0]!;
  w.remote.retroIssueOutcomes = ['unknown-not-created'];
  const registered = await w.firstRetro();
  await w.settled(registered.retro_id, 'publishing');
  const refused = await w.cancelRetro(registered.retro_id);
  assert.deepEqual(
    [refused.outcome, refused.reason, refused.state, refused.code, refused.attempt],
    ['not-applied', 'RETRO_PUBLISHING', 'publishing', null, null],
    'the investigation is over and the result recorded: the Retro is not cancelled',
  );
  assert.equal((await w.retro(registered.retro_id))?.state, 'publishing', 'nothing changed');
  await untilHolds(
    () => 'the held publication attempt',
    async () => {
      if (issued(w) >= 1) return true;
      await w.poll();
      return issued(w) >= 1;
    },
  );
  w.advance(retroPublicationBackoffMs(1, 60_000));
  const retro = await w.settled(registered.retro_id, 'completed');
  assert.equal(retro.candidates[0]!.publication?.state, 'published', 'the publication went on after the refusal');
  assert.equal(retroIssues(w).length, 1);
});

test('when the ceiling of publication attempts is spent the pending Candidates stay not published, the Retro concludes and a new Retro of the repository is registered', async t => {
  let workId = '';
  const w = await retroWorld(t, {
    works: [difficult],
    script: [
      () =>
        call('concluir_retro', {
          works: [{ work_id: workId, state: 'investigated' }],
          candidates: [{ ...candidate('Um check'), evidence: [{ work_id: workId, moment: 'Correção c-1' }] }],
        }),
    ],
  });
  workId = w.ids[0]!;
  w.remote.retroIssueOutcomes = Array.from({ length: retroPublicationAttemptLimit }, () => 'unknown-not-created');
  const registered = await w.firstRetro();
  await w.settled(registered.retro_id, 'publishing');
  for (let made = 0; made < retroPublicationAttemptLimit; made += 1) {
    await untilHolds(
      () => `publication attempt ${made + 1}`,
      async () => {
        if (issued(w) >= made + 1) return true;
        await w.poll();
        return issued(w) >= made + 1;
      },
    );
    if (made + 1 < retroPublicationAttemptLimit) {
      w.advance(retroPublicationBackoffMs(made + 1, 60_000));
      await w.poll();
    }
  }
  const done = await w.settled(registered.retro_id, 'completed');
  assert.equal(done.code, null);
  assert.equal(issued(w), retroPublicationAttemptLimit, 'the ceiling stopped further attempts and grants');
  assert.equal(done.candidates[0]!.publication?.state, 'not-published');
  assert.equal(
    done.candidates[0]!.publication?.state === 'not-published' && done.candidates[0]!.publication.code,
    'RETRO_PUBLICATION_ATTEMPTS_EXHAUSTED',
    'the still pending Candidate carries the terminal code',
  );
  assert.equal(done.publishingHold, null);
  // The concluded Retro no longer blocks the repository: a due Retro is registered and settles the new eligible Work.
  await w.stop();
  await seedRetroWorks(w.root, [{ number: 2, patch: { result: 'delivered' } }]);
  await w.start();
  assert.equal((await w.retros()).length, 1, 'the new Work appears before the period elapses');
  w.advance(7 * retroDayMs);
  await w.poll();
  await w.poll();
  const retros = await w.retros();
  assert.equal(retros.length, 2, 'the schedule registers a new Retro of the repository after the terminal publication');
  assert.equal(retros[1]!.state, 'completed');
});

test('a Retro still publishing holds the queue: a queued Retro does not start investigating until the publication concludes', async t => {
  let workId = '';
  const w = await retroWorld(t, {
    works: [difficult],
    script: [
      () =>
        call('concluir_retro', {
          works: [{ work_id: workId, state: 'investigated' }],
          candidates: [{ ...candidate('Um check'), evidence: [{ work_id: workId, moment: 'Correção c-1' }] }],
        }),
    ],
  });
  workId = w.ids[0]!;
  w.remote.retroIssueOutcomes = ['unknown-not-created'];
  const first = await w.firstRetro();
  await w.settled(first.retro_id, 'publishing');
  await untilHolds(
    () => 'the held publication attempt',
    async () => {
      if (issued(w) >= 1) return true;
      await w.poll();
      return issued(w) >= 1;
    },
  );
  const queued = await w.runRetro();
  assert.equal(queued.state, 'queued');
  await w.poll();
  await w.poll();
  assert.equal(
    (await w.retros()).find(retro => retro.retro_id === queued.retro_id)?.state,
    'queued',
    'the queued Retro waits while another Retro of the installation is publishing',
  );
  w.advance(retroPublicationBackoffMs(1, 60_000));
  await w.settled(first.retro_id, 'completed');
  const done = await w.settled(queued.retro_id, 'completed');
  assert.equal(done.state, 'completed', 'the queue moves on once the publication concludes');
});

test('with retro.repository off, or with no GitHub Ticket source with Triage, no issue is created and the repository Candidate is discarded', async t => {
  for (const [name, options] of [
    ['repository false', { settings: { repository: false } }],
    ['no source', { repositoryOutputs: null }],
  ] as const) {
    let workId = '';
    const w = await retroWorld(t, {
      works: [difficult],
      ...options,
      script: [
        () =>
          call('concluir_retro', {
            works: [{ work_id: workId, state: 'investigated' }],
            candidates: [{ ...candidate('Um check'), evidence: [{ work_id: workId, moment: 'Correção c-1' }] }],
          }),
      ],
    });
    workId = w.ids[0]!;
    const registered = await w.firstRetro();
    const retro = await w.settled(registered.retro_id, 'completed');
    assert.deepEqual(retro.candidates, [], `${name}: the repository Candidate is discarded`);
    assert.equal(retroIssues(w).length, 0, `${name}: no issue is created`);
    assert.equal(w.github.calls.filter(item => item.method === 'createRetroIssue').length, 0, name);
  }
});

const jiraOutput = [
  {
    tracker: 'jira' as const,
    repository: 'acme/project',
    siteId: 'site-A',
    url: 'https://equipe.atlassian.net',
    projectId: '10010',
    retroLabel: 'factory:retro',
    triageRequestLabel: 'needs-triage',
    issueTypeId: '10101',
    componentId: '10022',
  },
];
const jiraMemory = [
  {
    tracker: 'jira' as const,
    repository: 'acme/project',
    siteId: 'site-A',
    url: 'https://equipe.atlassian.net',
    projectId: '10010',
    retroLabel: 'factory:retro',
  },
];
const jiraDifficult = (key: string, issueId: string, number = 1): SeededWork => ({
  number,
  jira: { key, issueId },
  patch: {
    result: 'delivered',
    corrections: [{ correctionId: 'c-1' } as never],
    pullRequest: { number: 7, url: 'https://github.com/acme/project/pull/7' },
  },
});
const jiraSite = () => {
  const remote: JiraRemote = { cards: [card('81042', 'PAG-42')] };
  return { remote, jira: jiraDoubles(remote) };
};
const retroCards = (remote: JiraRemote) => remote.cards.filter(item => item.labels.includes('factory:retro'));

test('a repository Candidate becomes a Card in the Jira project with the type, the route component, the labels and the evidence links', async t => {
  let workId = '';
  const site = jiraSite();
  const w = await retroWorld(t, {
    works: [jiraDifficult('PAG-42', '81042')],
    repositoryOutputs: jiraOutput,
    issueSources: jiraMemory,
    jira: site.jira.tracker,
    script: [
      () =>
        call('concluir_retro', {
          works: [{ work_id: workId, state: 'investigated' }],
          candidates: [{ ...candidate('Um check para o total do carrinho'), evidence: [{ work_id: workId, moment: 'Correção c-1' }] }],
        }),
    ],
  });
  workId = w.ids[0]!;
  const registered = await w.firstRetro();
  const retro = await w.settled(registered.retro_id, 'completed');
  const published = retro.candidates[0]!.publication;
  assert.equal(published?.state, 'published', JSON.stringify(published));
  const cards = retroCards(site.remote);
  assert.equal(cards.length, 1, 'one Card for the Candidate');
  const created = cards[0]!;
  assert.equal(created.projectId, '10010', 'the project of the source');
  assert.equal(created.issueTypeId, '10101', 'the configured `issueTypeId`');
  assert.deepEqual(created.components, ['10022'], 'the component of the route to the repository, with no manual edit');
  assert.deepEqual(created.labels, ['factory:retro', 'needs-triage'], 'the Retro label and the Triage request label');
  assert.equal(created.summary, 'Um check para o total do carrinho', 'the summary is the title of the Candidate');
  assert.equal(published?.state === 'published' && published.issue.url, `https://equipe.atlassian.net/browse/${created.key}`);
  assert.equal(published?.state === 'published' && 'tracker' in published.issue && published.issue.tracker, 'jira');
  const body = created.description ?? '';
  assert.match(
    body.split('\n')[0]!,
    /^<!-- software-factory:retro-candidate:[0-9a-f-]{36} -->$/,
    'the marker is the first line, for the search before creating',
  );
  assert.ok(body.includes('**Candidato de Retro, gerado por IA**'), 'the fixed header of the Factory');
  assert.ok(body.includes(registered.retro_id), 'the header names the Retro');
  assert.ok(body.includes('O Work corrigiu o mesmo erro duas vezes: um teste do total evitaria a Correção.'));
  assert.ok(body.includes('[PAG-42](https://equipe.atlassian.net/browse/PAG-42)'), 'the evidence links the Card of the cited Work');
  assert.ok(body.includes('[PR #7](https://github.com/acme/project/pull/7)'), 'the evidence links the pull request of the cited Work');
  for (const hostPath of [w.dir, w.root, '/workspace/checkout', '/artifacts'])
    assert.ok(!body.includes(hostPath), `the description carries no host path (${hostPath})`);
  const creation = site.jira.calls.find(item => item.method === 'createRetroCard');
  assert.equal((creation?.args as { markdown?: true } | undefined)?.markdown, true, 'the description goes through the Markdown conversion');
});

test('a restart in the middle of the Jira publication finds the marker and never creates the same Card twice', async t => {
  let workId = '';
  const site = jiraSite();
  site.remote.retroCardOutcomes = ['unknown-created'];
  const w = await retroWorld(t, {
    works: [jiraDifficult('PAG-42', '81042')],
    repositoryOutputs: jiraOutput,
    issueSources: jiraMemory,
    jira: site.jira.tracker,
    script: [
      () =>
        call('concluir_retro', {
          works: [{ work_id: workId, state: 'investigated' }],
          candidates: [{ ...candidate('Um check'), evidence: [{ work_id: workId, moment: 'Correção c-1' }] }],
        }),
    ],
  });
  workId = w.ids[0]!;
  const registered = await w.firstRetro();
  const publishing = await w.settled(registered.retro_id, 'publishing');
  assert.equal(publishing.candidates[0]!.publication?.state, 'pending');
  await untilHolds(
    () => 'the Card created with a lost answer to appear in the Jira world',
    async () => {
      if (retroCards(site.remote).length > 0) return true;
      await w.poll();
      return retroCards(site.remote).length > 0;
    },
  );
  assert.equal(retroCards(site.remote).length, 1, 'the Card already exists when the Factory restarts');
  assert.equal((await w.retro(registered.retro_id))?.state, 'publishing', 'the lost answer keeps the Retro publishing');
  await w.restart();
  w.advance(retroPublicationBackoffMs(1, 60_000));
  const retro = await w.settled(registered.retro_id, 'completed');
  assert.equal(retro.candidates[0]!.publication?.state, 'published');
  assert.equal(retroCards(site.remote).length, 1, 'the restart found the marker and did not create another Card');
  assert.equal(site.jira.calls.filter(item => item.method === 'createRetroCard').length, 1, 'no second creation after the restart');
});

test('a transient failure of Jira is tried again on the next pass, and the Retro only concludes after the Card exists', async t => {
  let workId = '';
  const site = jiraSite();
  site.remote.retroCardOutcomes = ['rate-limited'];
  const w = await retroWorld(t, {
    works: [jiraDifficult('PAG-42', '81042')],
    repositoryOutputs: jiraOutput,
    issueSources: jiraMemory,
    jira: site.jira.tracker,
    script: [
      () =>
        call('concluir_retro', {
          works: [{ work_id: workId, state: 'investigated' }],
          candidates: [{ ...candidate('Um check'), evidence: [{ work_id: workId, moment: 'Correção c-1' }] }],
        }),
    ],
  });
  workId = w.ids[0]!;
  const registered = await w.firstRetro();
  const publishing = await w.settled(registered.retro_id, 'publishing');
  assert.equal(publishing.candidates[0]!.publication?.state, 'pending', 'the transient refusal keeps the Candidate pending');
  assert.equal(retroCards(site.remote).length, 0, 'the rate-limited attempt created nothing');
  const attempts = () => site.jira.calls.filter(item => item.method === 'createRetroCard').length;
  await untilHolds(
    () => 'the rate-limited publication attempt',
    async () => {
      if (attempts() >= 1) return true;
      await w.poll();
      return attempts() >= 1;
    },
  );
  w.advance(60_000);
  const retro = await w.settled(registered.retro_id, 'completed');
  assert.equal(retro.candidates[0]!.publication?.state, 'published');
  assert.equal(retroCards(site.remote).length, 1, 'the retry created the Card once');
  assert.equal(attempts(), 2, 'the transient failure was tried again');
});

test('a definitive refusal of Jira leaves the Candidate in the report with the code, and the next Retro proposes it again as a leftover', async t => {
  let firstId = '';
  let secondId = '';
  const site = jiraSite();
  site.remote.retroCardOutcomes = ['failed'];
  const w = await retroWorld(t, {
    works: [jiraDifficult('PAG-42', '81042')],
    repositoryOutputs: jiraOutput,
    issueSources: jiraMemory,
    jira: site.jira.tracker,
    script: [
      () =>
        call('concluir_retro', {
          works: [{ work_id: firstId, state: 'investigated' }],
          candidates: [{ ...candidate('Um check para o total do carrinho'), evidence: [{ work_id: firstId, moment: 'Correção c-1' }] }],
        }),
      () =>
        call('concluir_retro', {
          works: [{ work_id: secondId, state: 'not-reached' }],
          candidates: [{ ...candidate('Um check para o total do carrinho'), evidence: [{ work_id: firstId, moment: 'Correção c-1' }] }],
        }),
    ],
  });
  firstId = w.ids[0]!;
  const registered = await w.firstRetro();
  const first = await w.settled(registered.retro_id, 'completed');
  const publication = first.candidates[0]!.publication;
  assert.equal(publication?.state, 'not-published', JSON.stringify(publication));
  assert.equal(publication?.state === 'not-published' && publication.code, 'JIRA_REQUEST_REJECTED');
  assert.equal(retroCards(site.remote).length, 0, 'a definitive refusal creates nothing');
  assert.equal(site.jira.calls.filter(item => item.method === 'createRetroCard').length, 1, 'the same Retro never tries again');
  const firstReport = await w.retro(registered.retro_id);
  assert.ok(firstReport?.report?.includes('## Candidatos não publicados'), 'the Candidate is in the report as not published');
  assert.ok(firstReport?.report?.includes('Um check para o total do carrinho — `JIRA_REQUEST_REJECTED` —'), 'the report carries the code of the refusal');

  await w.stop();
  const [seeded] = await seedRetroWorks(w.root, [jiraDifficult('PAG-43', '81043', 2)]);
  secondId = seeded!;
  await w.start();
  const next = await w.runRetro();
  const second = await w.settled(next.retro_id, 'completed');
  assert.equal(second.code, null, JSON.stringify(second));
  assert.equal(second.candidates[0]!.publication?.state, 'published', JSON.stringify(second.candidates[0]!.publication));
  assert.equal(retroCards(site.remote).length, 1, 'the leftover proposed again in the next Retro became the Card');
  assert.equal(site.jira.calls.filter(item => item.method === 'createRetroCard').length, 2, 'one refused creation and one accepted');
});
