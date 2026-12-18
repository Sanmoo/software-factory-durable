import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { readConfiguration } from '../../src/entrypoints/configuration.js';
import { composeProductionAccess } from '../../src/entrypoints/controller/composition.js';
import { createGitHubAccess } from '../../src/platform/github/index.js';
import { openControl, type ControlStatus, type ListView, type ShowView } from '../../src/control/index.js';
import { manualClock } from '../control/doubles.js';
import { controllerConfiguration, prepareController } from './controller-configuration.js';
import { writeMigratedConfiguration } from './configuration.fixture.js';
import { crossReferenced, githubWorld, issue, pull } from './github-world-fixture.js';

// What the owner composes for admission, run by import: `config.yaml` read by `readConfiguration`, the PRODUCTION access composition
// (adapters, App issuer and `gh` transport) and a real Control over Pi Durable/SQLite, restarted on the same storage. The polling clock is
// driven by the test. Only gh/GitHub (and the App HTTPS endpoints) are the local world fixture: NOT evidence of the real GitHub boundary.
// The CLI over the owner's socket (offline exit, list/show/status views, exit codes, SIGTERM): operational-cli and cli-arguments.
test('the production access admits one durable Work per eligible Ticket across repeated polling and a restart of the Control', async t => {
  const world = await githubWorld(
    t,
    {
      issues: [issue(1), issue(2, { timeline: [crossReferenced(20)] }), issue(3, { labels: [] })],
      pulls: [pull(20, { body: 'Fixes #2' })],
    },
    'world',
    { inProcess: true },
  );
  const root = world.root;
  await prepareController(root);
  await writeMigratedConfiguration(
    root,
    controllerConfiguration
      .replace('credentials/unused.pem', 'credentials/app.pem')
      .replace('repositories: []', 'repositories: [{repository: acme/project, base: main, installationId: 2, workflows: false}]\npollingSeconds: 1')
      .replace('ticketSources: []', 'ticketSources: [{tracker: github, repository: acme/project, discover: true}]'),
  );
  const { configuration } = await readConfiguration(root);
  assert.equal(configuration.valid, true, JSON.stringify(configuration));
  if (!configuration.valid) return;
  const effective = configuration.effective;
  const github = createGitHubAccess({ root, gh: world.gh!, ...effective.githubApp });

  /** One owner run: three polling rounds back to back on the driven clock, then asleep until stopped. */
  async function owner() {
    const time = manualClock();
    const control = await openControl({
      storagePath: join(root, 'data', 'control.sqlite'),
      runtimeInventory: 'empty',
      access: composeProductionAccess({ root, github, effective }),
      polling: { intervalSeconds: effective.pollingSeconds, clock: time.clock },
    });
    const stop = new AbortController();
    const running = control.run(stop.signal);
    t.after(async () => {
      stop.abort();
      await running;
    });
    for (let round = 1; round < 3; round++) {
      await time.sleeping();
      time.advance();
    }
    await time.sleeping();
    return {
      inspect: control.inspect.bind(control),
      async stop() {
        stop.abort();
        assert.deepEqual(await running, { kind: 'clean' });
      },
    };
  }

  let running = await owner();
  const view = (await running.inspect({ kind: 'list' })) as ListView;
  assert.equal(view.kind, 'list');
  assert.equal(view.polling.state, 'sleeping');
  assert.equal(view.dispatch, 'closed');
  assert.deepEqual(
    view.works.map(work => [work.ticket.number, work.ticket.issueId, work.ticket.nodeId, work.ticket.repositoryId, work.queue.sequence]),
    [[1, 7001, 'I_node1', 3, 1]],
  );
  const work = view.works[0]!;
  assert.deepEqual(work.dispatch.reasons, ['EXECUTION_NOT_ENABLED'], 'no native blocker: only the execution barrier holds');
  assert.equal(work.dependencies.latest!.conclusion, 'satisfied');
  const candidates = view.polling.repositories[0]!.candidates!;
  const foreign = candidates.find(candidate => candidate.ticket.number === 2)!;
  assert.equal(foreign.outcome, 'held');
  assert.equal(foreign.holds[0]!.code, 'FOREIGN_PULL_REQUEST');
  assert.deepEqual(
    foreign.holds[0]!.pullRequests!.map(pr => [pr.number, pr.pullRequestId]),
    [[20, 9020]],
  );
  assert.equal(
    candidates.some(candidate => candidate.ticket.number === 3),
    false,
  );
  const refused = ((await running.inspect({ kind: 'status' })) as ControlStatus).polling.repositories[0]!.refusals!;
  assert.deepEqual(
    [refused.total, refused.tickets.map(item => [item.ticket.number, item.code, item.notice?.state])],
    [1, [[2, 'FOREIGN_PULL_REQUEST', 'published']]],
    'status lists the refused Ticket and its Notice',
  );
  const shown = (await running.inspect({ kind: 'show', work_id: work.work_id })) as ShowView;
  assert.equal(shown.kind, 'work');
  if (shown.kind !== 'work') return;
  assert.equal(shown.work.authorization.basis.label.name, 'ready-for-agent');
  assert.equal(((await running.inspect({ kind: 'show', work_id: '00000000-0000-4000-8000-000000000000' })) as ShowView).kind, 'work-not-found');
  await running.stop();

  // Operator resolves the foreign PR on GitHub (closed without merge, still on the timeline); the restarted Control admits Ticket 2 once,
  // Ticket 1 is not duplicated.
  await world.update(state => {
    state.pulls = state.pulls.map(item => ({ ...item, state: 'closed' }));
  });
  running = await owner();
  const after = (await running.inspect({ kind: 'list' })) as ListView;
  assert.deepEqual(
    after.works.map(item => [item.work_id === work.work_id, item.ticket.number, item.queue.sequence]),
    [
      [true, 1, 1],
      [false, 2, 2],
    ],
  );
  const status = (await running.inspect({ kind: 'status' })) as ControlStatus;
  assert.deepEqual([status.works.total, status.queues.normal, status.historyLength, status.polling.intervalSeconds, status.polling.cycles], [2, 2, 0, 1, 3]);
  assert.equal(status.polling.repositories[0]!.refusals, undefined, 'the Ticket is admitted: nothing is refused any more');
  await running.stop();

  const trace = await world.trace();
  // Admission reads. Its writes are the Notice that tells the refused Ticket why, on that Ticket, once however many rounds read it, and the
  // Claim of each admitted Ticket, once per Work.
  const comments = trace.filter(entry => entry.method === 'POST' && /\/issues\/\d+\/comments$/.test(entry.endpoint));
  const notices = comments.filter(entry => entry.body!.startsWith('<!-- software-factory:notice:'));
  const claims = comments.filter(entry => entry.body!.startsWith('<!-- software-factory:claim:'));
  assert.deepEqual(
    [notices.map(entry => entry.endpoint), claims.map(entry => entry.endpoint).sort(), comments.length],
    [['/repos/acme/project/issues/2/comments'], ['/repos/acme/project/issues/1/comments', '/repos/acme/project/issues/2/comments'], 3],
  );
  assert.match(notices[0]!.body!, /Software Factory notice[\s\S]*pull request #20 \(open\): https:\/\/github\.com\/acme\/project\/pull\/20/);
  const reads = trace.filter(entry => !comments.includes(entry));
  assert.ok(reads.filter(entry => entry.credential === 'installation' && entry.endpoint !== '/installation/token').every(entry => entry.method === 'GET'));
  assert.ok(reads.filter(entry => entry.method === 'POST').every(entry => entry.endpoint === '/app/installations/2/access_tokens'));
  const writeGrants = trace.filter(entry => entry.method === 'POST' && Object.values(entry.permissions ?? {}).includes('write'));
  assert.deepEqual(
    writeGrants.map(entry => [entry.permissions, entry.sequence]).sort(),
    comments.map(entry => [{ metadata: 'read', issues: 'write' }, entry.grant]).sort(),
    "the only grants that write are the Notice's and the Claims'; polling grants are read-only",
  );
  assert.ok(
    trace.some(entry => entry.method === 'DELETE' && entry.endpoint === '/installation/token' && entry.grant === notices[0]!.grant),
    'and it is revoked',
  );
  assert.ok(!trace.some(entry => /\/(labels|assignees|projects)\b/.test(entry.endpoint.split('?')[0]!)));
  assert.ok(
    // Each Claim takes its own single-use write grant: neither counts.
    trace.filter(entry => entry.method === 'POST' && !claims.some(claim => claim === entry || claim.grant === entry.sequence)).length <= 10,
    'grants are reused across polls of one owner (tracker, repository, association, dependency and environment reads per owner)',
  );
  // The environment declaration is read at the base tip commit, never at a moving branch name.
  assert.ok(trace.some(entry => /\/contents\/\.factory\/Dockerfile\?ref=[0-9a-f]{40}$/.test(entry.endpoint)));
  const database = Buffer.concat(
    await Promise.all(['control.sqlite', 'control.sqlite-wal'].map(name => readFile(join(root, 'data', name)).catch(() => Buffer.alloc(0)))),
  );
  for (const forbidden of ['SPEC-BODY', 'synthetic-installation-secret', 'PRIVATE KEY'])
    assert.equal(database.includes(Buffer.from(forbidden)), false, forbidden);
});
