import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readConfiguration } from '../../src/entrypoints/configuration.js';
import { composeProductionAccess, type JiraSiteAccess } from '../../src/entrypoints/controller/composition.js';
import { createJiraHttpTransport, type JiraTransport } from '../../src/issue-tracker/index.js';
import { openControl } from '../../src/control/index.js';
import type { AccessDependencies, AccessView, Control, ControlStatus, ListView, WorkView } from '../../src/control/index.js';
import type { GitHubAccess } from '../../src/platform/github/index.js';
import type { OwnPullRequestObservation } from '../../src/code-repository/index.js';
import { githubDoubles, manualClock, remoteIssue, ticket, withoutClaims, type Remote } from '../control/doubles.js';
import { app, executionDoubles, facts, ownPull, type Activation, type Script } from '../control/publication-doubles.js';
import { jiraHttpWorld, jiraOrigin, type HttpCard } from './jira-http-world.js';
import { untilHolds } from '../runner/budget.js';
import { writeMigratedConfiguration } from './configuration.fixture.js';

// Jira ticket 10 (spec §1, §6.4-6.5, §7 "Coexistência"): the PRODUCTION composition of the Ticket sources and of the Jira adapter
// (`composeProductionAccess` over the real config.yaml, the host HTTPS transport with its token file read on every request, and a raw
// HTTP Jira double), with the GitHub contracts doubled (`githubDoubles`; the GitHub adapters over the gh fixture are the subject of
// journey-composed.test.ts) and real Control + Pi Durable + SQLite in mkdtemp, injected clock. Synthetic IDs; no real tenant.
const sentinel = 'synthetic-jira-token-SENTINEL-7d1e';
const cardUrl = `${jiraOrigin}/browse/PAG-42`;
const prUrl = 'https://github.com/acme/project/pull/4';
const qid = '0b9c6a52-3d3e-4c8f-9a51-000000000042';
const header = `models:
  builder: {provider: example, model: builder-model}
  standards: {provider: example, model: standards-model}
  spec: {provider: example, model: spec-model}
  triager: {provider: example, model: triager-model}
githubApp: {appId: 1, privateKeyFile: credentials/app.pem}
sandboxes:
  - {adapter: lambda, concurrency: 1, schemaVersion: 1, awsProfile: factory-test-no-such-profile, installation: acme}
repositories:
  - {repository: acme/project, base: main, installationId: 2, workflows: false, label: ready-for-agent}
`;
const githubOnly = `schemaVersion: 4\n${header}ticketSources:
  - {tracker: github, repository: acme/project, discover: true}
`;
// One tracker per repository: GitHub feeds acme/tickets, the Jira project routes to acme/project.
const withJira = (
  discover: boolean,
) => `schemaVersion: 4\n${header}  - {repository: acme/tickets, base: main, installationId: 2, workflows: false, label: ready-for-agent}
ticketSources:
  - {tracker: github, repository: acme/tickets, discover: true}
  - tracker: jira
    discover: ${discover}
    siteId: site-A
    url: ${jiraOrigin}
    email: fabrica@example.org
    tokenFile: credentials/jira-token
    projectId: '10010'
    label: factory-ready
    routes:
      - {componentId: '10022', repository: acme/project}
`;
/**
 * The same installation with the Retro on: `models.retro`, the `retro` block and a Jira source that creates Cards of `issueTypeId`. The
 * source has Triage on, so it is the repository output of acme/project; `triage: false` drops its block, `repository: false` the output switch.
 */
const withJiraRetro = (issueTypeId: string, options: { triage?: boolean; repository?: boolean } = {}) => `schemaVersion: 4
${header.replace('  triager: {provider: example, model: triager-model}', '  triager: {provider: example, model: triager-model}\n  retro: {provider: example, model: retro-model}')}  - {repository: acme/tickets, base: main, installationId: 2, workflows: false, label: ready-for-agent}
ticketSources:
  - {tracker: github, repository: acme/tickets, discover: true}
  - tracker: jira
    discover: true
    siteId: site-A
    url: ${jiraOrigin}
    email: fabrica@example.org
    tokenFile: credentials/jira-token
    projectId: '10010'
    label: factory-ready
    routes:
      - {componentId: '10022', repository: acme/project}
    retro: {issueTypeId: '${issueTypeId}'}
${options.triage === false ? '' : '    triage: {}\n'}retro: {${options.repository === false ? 'repository: false' : ''}}
`;
/** An issue of acme/tickets, the GitHub source beside the Jira one. */
const tracked = (number: number, overrides: Parameters<typeof remoteIssue>[1] = {}) =>
  remoteIssue(number, {
    ref: ticket(number, { repository: 'acme/tickets', repositoryId: 4, url: `https://github.com/acme/tickets/issues/${number}` }),
    ...overrides,
  });
const pag = (id: string, key: string): HttpCard => ({
  id,
  key,
  projectId: '10010',
  labels: ['factory-ready'],
  components: ['10022'],
  summary: `Summary ${key}`,
  description: 'Add the payment note.',
});

/** The GitHub boundary the composition receives: never reached here (the GitHub contracts are doubled), every call recorded. */
function unreachableGitHub() {
  const calls: string[] = [];
  return {
    calls,
    github: new Proxy({ appId: 1 } as unknown as GitHubAccess, {
      get(_target, property) {
        if (property === 'appId') return 1;
        if (property === 'then') return undefined;
        return async () => {
          calls.push(String(property));
          throw new Error('GITHUB_BOUNDARY_NOT_USED');
        };
      },
    }),
  };
}

/** The Jira Work's Builder publishes its own PR from its own branch, with the Card reference (no closing keyword). */
const publishJira = (remote: Remote, activation: Activation) => {
  const { workId, branch, head, marker } = facts(activation.prompt);
  (remote.refs ??= {})[branch] = head;
  const body = [marker, '## Summary', 'Adds the note.', `Jira Card PAG-42: ${cardUrl}`, '## Validation', 'Gate t1 passed.', '## Risk', 'Low.'].join('\n');
  remote.pulls[0] = [...(remote.pulls[0] ?? []), ownPull(workId, branch, head, { association: ['known-branch'], body })];
};
/** A GitHub Work's Builder: its own PR closing its issue. */
const publishGitHub = (number: number) => (remote: Remote, activation: Activation) => {
  const { workId, branch, head, marker } = facts(activation.prompt);
  (remote.refs ??= {})[branch] = head;
  const body = [marker, '## Summary', `Adds the note. Closes #${number}`, '## Validation', 'Gate t1 passed.', '## Risk', 'Low.'].join('\n');
  remote.pulls[number] = [...(remote.pulls[number] ?? []), ownPull(workId, branch, head, { body })];
};

async function harness(
  t: { after(fn: () => Promise<void>): void },
  options: { remote: Remote; cards: HttpCard[]; scripts: Script[]; worldOptions?: Parameters<typeof jiraHttpWorld>[1] },
) {
  const root = await mkdtemp(join(tmpdir(), 'factory-jira-coexistence-'));
  await chmod(root, 0o700);
  await mkdir(join(root, 'credentials'), { mode: 0o700 });
  const tokenPath = join(root, 'credentials', 'jira-token');
  const restoreToken = () => writeFile(tokenPath, `${sentinel}\n`, { mode: 0o600 });
  await restoreToken();
  const { remote } = options;
  const github = githubDoubles(remote);
  const world = jiraHttpWorld(options.cards, options.worldOptions);
  const githubBoundary = unreachableGitHub();
  const execution = executionDoubles(remote, options.scripts);
  // The calendar of the Control's waits (a refused comment's), which a test moves past a wait instead of sleeping through it.
  let calendarOffsetMs = 0;
  // Every Jira site the composition creates and every credential read the host transport makes (a GitHub-only installation must show none).
  const sites: string[] = [];
  let credentialReads = 0;
  const transport = (site: JiraSiteAccess): JiraTransport => {
    sites.push(site.siteId);
    return createJiraHttpTransport(
      {
        ...site,
        credential: () => {
          credentialReads += 1;
          return site.credential();
        },
      },
      { send: world.send },
    );
  };
  const readOwnMerge = async (pr: { number: number }): Promise<OwnPullRequestObservation> => {
    const pull = Object.values(remote.pulls)
      .flat()
      .find(item => item.number === pr.number)!;
    return {
      kind: 'observed',
      source: 'github-rest',
      observedAt: new Date().toISOString(),
      repositoryId: 3,
      pullRequest: {
        pullRequestId: pull.pullRequestId,
        nodeId: pull.nodeId,
        number: pull.number,
        url: pull.url,
        state: pull.state,
        draft: pull.draft,
        merged: pull.merged,
        mergedAt: pull.merged ? '2026-11-20T12:00:00Z' : null,
        mergeCommitSha: pull.merged ? 'b'.repeat(40) : null,
        mergeCommitOrigin: pull.merged ? { from: 'pull-request' } : null,
        trunkReach: null,
        headRef: pull.headRef,
        headSha: pull.headSha,
        headRepositoryId: 3,
        baseRef: pull.baseRef,
        baseRepositoryId: 3,
        reported: { mergeCommitSha: pull.merged ? 'value' : 'null', merged: 'value' },
      },
    };
  };
  const storagePath = join(root, 'control.sqlite');
  let current:
    | { control: Control; stop: AbortController; running: Promise<{ kind: string }>; time: ReturnType<typeof manualClock>; access: AccessDependencies }
    | undefined;
  async function start(yaml: string) {
    await writeMigratedConfiguration(root, yaml);
    // The Host has every Investigation Environment prerequisite, whatever this machine lacks.
    const configuration = (await readConfiguration(root, { triageHost: async () => [] })).configuration;
    assert.equal(configuration.valid, true, JSON.stringify(configuration));
    if (!configuration.valid) throw new Error('unreachable');
    // The GitHub consumption is the boundary's too: it is never measured here.
    const { github: _consumption, ...composed } = composeProductionAccess({
      root,
      github: githubBoundary.github,
      effective: configuration.effective,
      jira: { transport },
    });
    // The GitHub double lists every issue as acme/project's: here each repository lists its own, under its own id.
    const listCandidates: typeof github.tracker.listCandidates = async scope => {
      const listing = await github.tracker.listCandidates(scope);
      if (listing.kind !== 'observed') return listing;
      const candidates = listing.candidates.filter(candidate => candidate.repository === scope.repository);
      return { ...listing, repositoryId: scope.repository === 'acme/tickets' ? 4 : 3, candidates };
    };
    const tracker = { ...github.tracker, listCandidates, checkAccess: async () => ({ status: 'ok' }) as never };
    const access: AccessDependencies = {
      ...composed,
      tracker,
      repository: { ...github.repository, readOwnMerge, checkAccess: async () => ({ status: 'ok' }) as never },
      factoryApp: async () => app,
    };
    const time = manualClock();
    const control = await openControl({
      storagePath,
      runtimeInventory: 'empty',
      execution: { ...execution.ports, calendar: { now: () => Date.now() + calendarOffsetMs } },
      access,
      polling: { intervalSeconds: 60, clock: time.clock },
    });
    const stop = new AbortController();
    current = { control, stop, running: control.run(stop.signal), time, access };
    await time.sleeping();
  }
  async function stop() {
    current!.stop.abort();
    assert.deepEqual(await current!.running, { kind: 'clean' });
  }
  // `after` hooks run in the order they were added: the directory goes only once the controller writing in it has stopped.
  t.after(async () => {
    if (current && !current.stop.signal.aborted) await stop();
    await rm(root, { recursive: true, force: true });
  });
  const works = async () => ((await current!.control.inspect({ kind: 'list' })) as ListView).works as WorkView[];
  const jiraWork = async () => (await works()).find(item => item.ticket.tracker === 'jira');
  const githubWork = async () => (await works()).find(item => item.ticket.tracker === 'github');
  const status = async () => (await current!.control.inspect({ kind: 'status' })) as ControlStatus;
  const doctor = async () => (await current!.control.inspect({ kind: 'access' })) as AccessView;
  const settle = (label: string, predicate: () => Promise<boolean>) =>
    untilHolds(
      label,
      async () => {
        if (await predicate()) return true;
        if (current!.time.isSleeping()) current!.time.advance();
        return false;
      },
      5,
    );
  const cycles = async (n: number) => {
    for (let i = 0; i < n; i++) {
      await current!.time.sleeping();
      current!.time.advance();
    }
    await current!.time.sleeping();
  };
  const mergeAll = () => {
    for (const pull of Object.values(remote.pulls).flat()) {
      pull.state = 'closed';
      pull.merged = true;
    }
  };
  /** Everything the sentinel must never reach: views, durable storage bytes, prompts, comments. */
  const leaks = async () => {
    const views = JSON.stringify([await works(), await status()]);
    const stored = (await Promise.all((await readdir(root)).filter(name => name.startsWith('control.sqlite')).map(name => readFile(join(root, name)))))
      .map(item => item.toString('latin1'))
      .join('');
    const prompts = JSON.stringify(execution.calls);
    const comments = JSON.stringify(world.comments);
    return { views: views.includes(sentinel), stored: stored.includes(sentinel), prompts: prompts.includes(sentinel), comments: comments.includes(sentinel) };
  };
  return {
    root,
    remote,
    github,
    world,
    execution,
    githubBoundary,
    sites,
    credentialReads: () => credentialReads,
    start,
    stop,
    works,
    jiraWork,
    githubWork,
    status,
    doctor,
    settle,
    cycles,
    mergeAll,
    leaks,
    restoreToken,
    removeToken: () => rm(tokenPath),
    jumpCalendar: (ms: number) => {
      calendarOffsetMs += ms;
    },
    access: () => current!.access,
  };
}

/** Only reads, the comment, remote link and JQL search POSTs and the edit that takes a label off: never a status, assignee or resolution write, never another origin. */
function onlyAllowedJira(world: ReturnType<typeof jiraHttpWorld>) {
  assert.deepEqual(world.unexpected, []);
  for (const [index, request] of world.requests().entries()) {
    if (/^PUT \/rest\/api\/3\/issue\/\d+$/.test(request)) {
      const update = (JSON.parse(world.exchanges[index]!.body ?? '{}') as { update?: Record<string, { remove?: string }[]> }).update ?? {};
      assert.ok(Object.keys(update).join() === 'labels' && update.labels!.every(operation => Object.keys(operation).join() === 'remove'), request);
      continue;
    }
    assert.ok(request.startsWith('GET ') || /^POST \/rest\/api\/3\/(search\/jql|issue\/\d+\/(comment|remotelink))$/.test(request), request);
  }
}

test('GitHub acme/tickets#42 and Jira PAG-42 routed to acme/project: two Works with distinct origins; the Card runs to its answer, PR, merge, link and notice', async t => {
  const remote: Remote = { pulls: {}, issues: [tracked(42, { blockedBy: [41] }), tracked(41, { labels: [] })] };
  const h = await harness(t, {
    remote,
    cards: [pag('81042', 'PAG-42')],
    scripts: [
      { kind: 'ask', head: 'd'.repeat(40), question: 'Preservo a API v1?', questionId: qid, pushes: true },
      { kind: 'implement', head: 'd'.repeat(40) },
      { kind: 'publish', publish: publishJira, end: 'success' },
    ],
  });
  await h.start(withJira(true));
  await h.settle('both Tickets admitted', async () => (await h.works()).length === 2);
  const [github, jira] = [(await h.githubWork())!, (await h.jiraWork())!];
  assert.deepEqual([github.ticket.tracker, github.ticket.number, github.repository.repository], ['github', 42, 'acme/tickets']);
  assert.equal(jira.ticket.tracker, 'jira');
  if (jira.ticket.tracker !== 'jira') return;
  assert.deepEqual([jira.ticket.key, jira.ticket.issueId, jira.ticket.siteId, jira.repository.repository], ['PAG-42', '81042', 'site-A', 'acme/project']);
  assert.notEqual(github.work_id, jira.work_id, 'same apparent number, two identities');

  // The Jira Work asks and is answered on its Card; the journey goes on.
  await h.settle('Question published on the Card', async () => h.world.posted('81042').some(text => text.startsWith('[Software Factory · Pergunta Q-1]')));
  h.world.write('81042', '/factory sim, preserve a API');
  await h.settle('answered, resumed, published and linked', async () => (await h.status()).jiraLinks?.confirmed === 1);
  assert.equal((await h.jiraWork())!.pullRequest?.url, prUrl);
  h.mergeAll();
  await h.settle(
    'delivered, notice published',
    async () => (await h.jiraWork())!.result === 'delivered' && h.world.posted('81042').some(text => text.startsWith('[Software Factory · Entrega T-')),
  );
  await h.settle('link Entregue', async () => Object.values(h.world.links['81042'] ?? {}).some(link => link.title.endsWith('· Entregue')));
  await h.cycles(2);
  assert.deepEqual(
    Object.values(h.world.links['81042']!).map(link => [link.url, link.title]),
    [[prUrl, 'Trabalho T-2 · Entregue']],
  );
  assert.deepEqual(
    h.world.posted('81042').filter(text => text.startsWith('[Software Factory · Entrega')),
    [`[Software Factory · Entrega T-2] O PR foi integrado a main: ${prUrl}`],
    'told once, on the origin Card',
  );

  // The GitHub Work keeps the GitHub rules (still waiting for its native blocker) and was never written by the Jira flow.
  const after = (await h.githubWork())!;
  assert.deepEqual([after.result, after.queue.pending, after.dispatch.reasons], ['open', true, ['DEPENDENCY_PENDING']]);
  assert.deepEqual(
    withoutClaims(h.github.calls).filter(call => call.method === 'postComment'),
    [],
    'the Jira flow wrote no GitHub comment (the GitHub Work has its own Claim)',
  );
  onlyAllowedJira(h.world);
  // Positive control: the host transport did read the token file and send it as basic auth; it reached nothing else.
  assert.ok(h.credentialReads() > 0);
  assert.ok(
    h.world.exchanges.every(
      exchange => Buffer.from((exchange.headers.authorization ?? '').replace(/^Basic /, ''), 'base64').toString() === `fabrica@example.org:${sentinel}`,
    ),
  );
  assert.deepEqual(await h.leaks(), { views: false, stored: false, prompts: false, comments: false });
  assert.deepEqual(h.githubBoundary.calls, []);
});

test('discover: false admits no new Card of the source, yet the existing Work keeps its Card; without the token its effects stay pending locally and resume when it is restored', async t => {
  const cards = [pag('81042', 'PAG-42')];
  const h = await harness(t, {
    remote: { pulls: {}, issues: [] },
    cards,
    scripts: [
      { kind: 'ask', head: 'd'.repeat(40), question: 'Preservo a API v1?', questionId: qid, pushes: true },
      { kind: 'implement', head: 'd'.repeat(40) },
      { kind: 'publish', publish: publishJira, end: 'success' },
    ],
  });
  await h.start(withJira(true));
  await h.settle('Question published on the Card', async () => h.world.posted('81042').some(text => text.startsWith('[Software Factory · Pergunta Q-1]')));
  await h.stop();

  // Suspended: the source is still configured, discovery is off. A newly marked Card is never listed nor admitted.
  cards.push(pag('81043', 'PAG-43'));
  const searches = () => h.world.requests().filter(request => request === 'POST /rest/api/3/search/jql').length;
  const before = searches();
  await h.start(withJira(false));
  assert.equal(h.access().sources?.find(source => source.tracker === 'jira')?.discover, false);
  h.world.write('81042', '/factory sim, preserve a API');
  await h.settle('answered on the persisted Card, resumed, published and linked', async () => (await h.status()).jiraLinks?.confirmed === 1);
  assert.equal(searches(), before, 'no Jira listing while discovery is off');
  assert.deepEqual(
    (await h.works()).map(work => (work.ticket.tracker === 'jira' ? work.ticket.key : null)),
    ['PAG-42'],
    'PAG-43 was not admitted',
  );
  assert.ok(!h.world.requests().some(request => request.includes('/issue/81043')), 'the new Card is never read');

  // The token file is removed: the merge is still Delivered from GitHub; the Card's link and notice stay pending, diagnosed locally.
  await h.removeToken();
  h.mergeAll();
  await h.settle('delivered from GitHub alone', async () => (await h.jiraWork())!.result === 'delivered');
  const work = (await h.jiraWork())!;
  await h.cycles(8);
  const status = await h.status();
  const report = (await h.jiraWork())!.deliveryReport!;
  assert.ok(report, 'the Delivery report is pending, never abandoned while the credential is missing');
  assert.deepEqual(
    [report.ref, report.publication.state, report.publication.code],
    ['T-1', 'failed', 'JIRA_CREDENTIAL_UNAVAILABLE'],
    'refused without the token (nothing was sent), retried after its wait, never abandoned',
  );
  assert.equal(status.reports.failed, 1);
  const link = status.jiraLinks!.pending.find(item => item.workId === work.work_id)!;
  assert.deepEqual([link.destination.key, link.desired, link.diagnostic?.code], ['PAG-42', 'delivered', 'JIRA_CREDENTIAL_UNAVAILABLE']);
  assert.equal(h.world.posted('81042').filter(text => text.startsWith('[Software Factory · Entrega')).length, 0, 'nothing sent without the token');

  // Restored: the same effects complete on the same Card, once, after the report's wait; nothing is redirected to GitHub, no operator command is needed.
  await h.restoreToken();
  h.jumpCalendar(15 * 60_000);
  await h.settle(
    'notice and link settled after the token returns',
    async () => (await h.status()).jiraLinks?.pending.length === 0 && (await h.jiraWork())!.deliveryReport?.publication.state === 'published',
  );
  await h.cycles(2);
  assert.deepEqual(
    h.world.posted('81042').filter(text => text.startsWith('[Software Factory · Entrega')),
    [`[Software Factory · Entrega T-1] O PR foi integrado a main: ${prUrl}`],
  );
  assert.deepEqual(
    Object.values(h.world.links['81042']!).map(item => item.title),
    ['Trabalho T-1 · Entregue'],
  );
  assert.deepEqual(
    withoutClaims(h.github.calls).filter(call => call.method === 'postComment'),
    [],
    'never redirected to GitHub',
  );
  onlyAllowedJira(h.world);
  assert.deepEqual(await h.leaks(), { views: false, stored: false, prompts: false, comments: false });
});

test('without a Jira source, the GitHub flow runs to delivery without creating a Jira client, reading the Jira token or calling Jira', async t => {
  const remote: Remote = { pulls: {}, issues: [remoteIssue(42)] };
  const h = await harness(t, {
    remote,
    cards: [pag('81042', 'PAG-42')],
    scripts: [
      { kind: 'implement', head: 'd'.repeat(40) },
      { kind: 'publish', publish: publishGitHub(42), end: 'success' },
    ],
  });
  await h.start(githubOnly);
  assert.equal(h.access().trackers?.jira, undefined);
  await h.settle('GitHub Work published', async () => (await h.githubWork())?.pullRequest?.number === 4);
  h.mergeAll();
  await h.settle('GitHub Work delivered', async () => (await h.githubWork())?.result === 'delivered');
  await h.cycles(2);
  assert.deepEqual(
    (await h.works()).map(work => work.ticket.tracker),
    ['github'],
  );
  // The marked Card exists in the Jira double (the tests with a Jira source show it is listed and admitted there): here nothing reached it.
  assert.deepEqual([h.sites, h.credentialReads(), h.world.exchanges.length], [[], 0, 0]);
  assert.equal((await h.status()).jiraNotices, undefined);
  assert.equal((await h.status()).jiraLinks, undefined);
});

test('factory doctor diagnoses the Jira account beside GitHub: permissions as facts; a missing token blocks with a local diagnostic and nothing else', async t => {
  const h = await harness(t, { remote: { pulls: {}, issues: [] }, cards: [], scripts: [] });
  await h.start(withJira(true));
  const granted = (await h.doctor()).jiraResults!;
  assert.deepEqual(
    granted.map(item => [item.siteId, item.projectId, item.status, item.code]),
    [['site-A', '10010', 'ok', 'JIRA_ACCESS_OK']],
  );
  assert.deepEqual(granted[0]!.facts, {
    projectRead: 'granted',
    commentCreate: 'granted',
    remoteLinks: 'granted',
    commentAudience: 'unverified',
    blockerVisibility: 'unverified',
  });
  await h.removeToken();
  const missing = (await h.doctor()).jiraResults![0]!;
  assert.deepEqual([missing.status, missing.code], ['blocked', 'JIRA_CREDENTIAL_UNAVAILABLE']);
  assert.match(missing.nextStep, /tokenFile/);
  assert.ok(
    h.world.requests().every(request => request.startsWith('GET ') || request === 'POST /rest/api/3/search/jql'),
    'the diagnosis only reads',
  );
  assert.doesNotMatch(JSON.stringify(await h.doctor()), /SENTINEL/);
});

test('factory doctor with Retro on diagnoses the Jira account: Create issues, the project Card types with their IDs, and an unknown issueTypeId', async t => {
  const h = await harness(t, { remote: { pulls: {}, issues: [] }, cards: [], scripts: [] });
  await h.start(withJiraRetro('10101'));
  const granted = (await h.doctor()).jiraResults!;
  assert.deepEqual(
    granted.map(item => [item.siteId, item.projectId, item.status, item.code]),
    [['site-A', '10010', 'ok', 'JIRA_ACCESS_OK']],
  );
  assert.deepEqual(granted[0]!.facts, {
    projectRead: 'granted',
    commentCreate: 'granted',
    remoteLinks: 'granted',
    issueCreate: 'granted',
    commentAudience: 'unverified',
    blockerVisibility: 'unverified',
  });
  assert.deepEqual(granted[0]!.issueTypes, [
    { id: '10101', name: 'Task' },
    { id: '10102', name: 'Bug' },
  ]);
  assert.deepEqual(granted[0]!.retro, { issueTypeId: '10101', known: true });
  assert.doesNotMatch(JSON.stringify(await h.doctor()), /SENTINEL/);

  const unknown = await harness(t, { remote: { pulls: {}, issues: [] }, cards: [], scripts: [] });
  await unknown.start(withJiraRetro('99999'));
  const accused = (await unknown.doctor()).jiraResults![0]!;
  assert.deepEqual([accused.status, accused.code], ['blocked', 'JIRA_ISSUE_TYPE_UNKNOWN']);
  assert.deepEqual(accused.retro, { issueTypeId: '99999', known: false });
  assert.deepEqual(
    accused.issueTypes?.map(item => item.id),
    ['10101', '10102'],
  );
  assert.match(accused.nextStep, /99999.*10101 \(Task\), 10102 \(Bug\)/);
  assert.doesNotMatch(JSON.stringify(accused), /SENTINEL/);

  const denied = await harness(t, { remote: { pulls: {}, issues: [] }, cards: [], scripts: [], worldOptions: { deniedPermissions: ['CREATE_ISSUES'] } });
  await denied.start(withJiraRetro('10101'));
  const missing = (await denied.doctor()).jiraResults![0]!;
  assert.deepEqual([missing.status, missing.code], ['blocked', 'JIRA_PERMISSION_MISSING']);
  assert.equal(missing.facts?.issueCreate, 'missing');
  assert.match(missing.nextStep, /"Create issues"/);
  assert.equal(missing.issueTypes, undefined);
  assert.doesNotMatch(JSON.stringify(missing), /SENTINEL/);
});

test('factory doctor asks for Create issues only of the Jira source the Retro can publish through', async t => {
  for (const [name, config] of [
    ['a Jira source without Triage', withJiraRetro('10101', { triage: false })],
    ['retro.repository off', withJiraRetro('10101', { repository: false })],
  ] as const) {
    const h = await harness(t, { remote: { pulls: {}, issues: [] }, cards: [], scripts: [], worldOptions: { deniedPermissions: ['CREATE_ISSUES'] } });
    await h.start(config);
    const result = (await h.doctor()).jiraResults![0]!;
    assert.deepEqual([result.status, result.code], ['ok', 'JIRA_ACCESS_OK'], name);
    assert.equal(result.facts?.issueCreate, undefined, `${name}: Create issues is not asked`);
    assert.equal(result.retro, undefined, `${name}: no Retro diagnosis on the source`);
    assert.equal(result.issueTypes, undefined, name);
  }
});

test("an exact /factory cancel on the Card cancels only that Card's Work, with its reply on the Card; the GitHub Work of the same number is untouched", async t => {
  const remote: Remote = { pulls: {}, issues: [tracked(42, { blockedBy: [41] }), tracked(41, { labels: [] })] };
  const h = await harness(t, {
    remote,
    cards: [pag('81042', 'PAG-42')],
    scripts: [{ kind: 'ask', head: 'd'.repeat(40), question: 'Preservo a API v1?', questionId: qid }],
  });
  await h.start(withJira(false));
  await h.settle('GitHub Ticket admitted', async () => (await h.githubWork()) !== undefined);
  assert.equal(await h.jiraWork(), undefined, 'discover:false from the start: the marked Card is never admitted');
  assert.ok(!h.world.requests().includes('POST /rest/api/3/search/jql'));
  await h.stop();
  await h.start(withJira(true));
  await h.settle('Question published on the Card', async () => h.world.posted('81042').some(text => text.startsWith('[Software Factory · Pergunta Q-1]')));
  h.world.write('81042', '/factory cancel', 'acc-human');
  await h.settle(
    'cancelled, reply on the Card',
    async () => (await h.jiraWork())!.result === 'cancelled' && h.world.posted('81042').some(text => text.startsWith('[Software Factory · Cancelamento R-')),
  );
  const github = (await h.githubWork())!;
  assert.deepEqual([github.result, github.queue.pending], ['open', true]);
  assert.deepEqual(
    withoutClaims(h.github.calls).filter(call => call.method === 'postComment'),
    [],
    'no GitHub write but the Claim of the GitHub Work',
  );
  onlyAllowedJira(h.world);
});
