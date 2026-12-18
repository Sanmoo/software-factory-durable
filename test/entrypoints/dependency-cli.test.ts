import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { runMain } from './cli-main.fixture.js';
import { controllerConfiguration, prepareController } from './controller-configuration.js';
import { writeMigratedConfiguration } from './configuration.fixture.js';
import { githubWorldServer, issue } from './github-world-fixture.js';
import { remainingMs, untilHolds } from '../runner/budget.js';
import type { ControlStatus, ListView, ShowView, WorkView } from '../../src/control/index.js';

// Composition: the CLI's `main` in this process against one real controller owner under flock, its protocol socket, Pi Durable/SQLite,
// IssueTracker/CodeRepository adapters, issuer and gh transport. The owner is a process because nothing but `factory run` opens the Control
// the installation's `config.yaml` composes (its dependency repositories, its polling, the inventory of an account it cannot reach). Only
// gh/GitHub (and the App HTTPS endpoints) are substituted by the local world fixture: NOT evidence of the real GitHub boundary.
function owner(root: string) {
  const child = spawn(process.execPath, ['--import', join(root, 'native-fixture.mjs'), resolve('dist/src/entrypoints/cli.js'), 'run', '--root', root], {
    env: { PATH: `${root}:${process.env.PATH ?? ''}`, GH_TOKEN: 'synthetic-personal-not-authorized', HOME: '/forbidden-personal-profile' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  for (const stream of [child.stdout, child.stderr]) stream.resume();
  return {
    child,
    result: new Promise<{ code: number | null }>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', code => resolve({ code }));
    }),
  };
}
/** The `--json` view each CLI command prints (the Control's inspection views). */
type Views = { list: ListView; status: ControlStatus; show: ShowView };
const remote = (repository: string, id: number, number: number, overrides: Parameters<typeof issue>[1] = {}) =>
  issue(number, { repository, id, node_id: `I_${id}`, labels: [], ...overrides });

test(
  'CLI list/show/status expose native dependency gating across executable, dependency-only and unconfigured repositories',
  { timeout: remainingMs() },
  async t => {
    // `after` hooks run in the order they were added: the owner stops before the world's directory, where it writes, goes.
    let stopOwner = async () => {};
    t.after(() => stopOwner());
    const world = await githubWorldServer(t, {
      pageSize: 1,
      pulls: [],
      repositories: [
        { name: 'acme/project', id: 3, installation: 2 },
        { name: 'acme/deps', id: 4, installation: 2 },
        { name: 'other/lib', id: 5, installation: 6 },
      ],
      issues: [
        issue(1, { blocked_by: [{ number: 2 }, { repository: 'acme/deps', number: 5 }] }),
        issue(2),
        issue(3, { blocked_by: [{ repository: 'other/lib', number: 7 }] }),
        issue(4),
        remote('acme/deps', 8005, 5, { state: 'closed', state_reason: 'completed' }),
        remote('other/lib', 9007, 7, { state: 'closed', state_reason: 'completed' }),
      ],
    });
    const root = world.root;
    await prepareController(root);
    await writeMigratedConfiguration(
      root,
      controllerConfiguration
        .replace('credentials/unused.pem', 'credentials/app.pem')
        .replace(
          'repositories: []',
          'repositories: [{repository: acme/project, base: main, installationId: 2, workflows: false}]\n' +
            'dependencyRepositories: [{repository: acme/deps, installationId: 2}]\npollingSeconds: 30',
        )
        .replace('ticketSources: []', 'ticketSources: [{tracker: github, repository: acme/project, discover: true}]'),
    );
    const cli = async <Command extends keyof Views>(...args: [Command, ...string[]]) => {
      const result = await runMain([...args, '--root', root, '--json']);
      return { ...result, json: result.stdout ? (JSON.parse(result.stdout) as Views[Command]) : undefined };
    };
    const controller = owner(root);
    stopOwner = async () => {
      controller.child.kill('SIGTERM');
      await controller.result;
    };
    let status: ControlStatus | undefined;
    await untilHolds(
      'controller completed a polling round',
      async () => {
        const reply = await cli('status');
        if (reply.code === 0) status = reply.json;
        return Boolean(status && status.polling.cycles >= 1);
      },
      50,
    );
    assert.ok(status && status.polling.cycles >= 1, 'controller completed a polling round (the next one is 30 s later)');
    const view = (await cli('list')).json!;
    const works = Object.fromEntries(view.works.map(work => [work.ticket.number, work])) as Record<number, WorkView>;
    assert.deepEqual(Object.keys(works), ['1', '2', '3', '4']);
    // #1: own blocker #2 (a Factory Work, not Done) plus a satisfied dependency-only blocker acme/deps#5 with equal-looking identity.
    assert.equal(works[1]!.dependencies.latest!.conclusion, 'pending');
    assert.deepEqual(
      works[1]!.dependencies.latest!.blockers.map(b => [b.url, b.label, b.classification, b.satisfied, b.code]),
      [
        ['https://github.com/acme/project/issues/2', '#2', 'own', false, 'OWN_TICKET_NOT_DONE'],
        ['https://github.com/acme/deps/issues/5', '#5', 'external', true, null],
      ],
    );
    // #3: the blocker lives in a repository that is not configured: inconclusive, never released, never read with another identity; without
    // its repository's identity its status is unknown.
    assert.deepEqual(
      [works[3]!.dependencies.latest!.conclusion, works[3]!.dependencies.latest!.reasons.map(r => r.code)],
      ['inconclusive', ['DEPENDENCY_REPOSITORY_NOT_CONFIGURED', 'DEPENDENCY_STATUS_UNKNOWN']],
    );
    // The Lambda account of the configuration cannot be reached (its AWS profile does not exist), so the runtime inventory is unknown and
    // dispatch stays closed for reconciliation behind the dependency reasons.
    assert.deepEqual(works[1]!.dispatch.reasons, ['DEPENDENCY_PENDING', 'RECONCILIATION_REQUIRED']);
    assert.deepEqual(works[3]!.dispatch.reasons, ['DEPENDENCY_EVALUATION_INCONCLUSIVE', 'RECONCILIATION_REQUIRED']);
    assert.deepEqual(works[2]!.dispatch.reasons, ['RECONCILIATION_REQUIRED']);
    assert.equal(view.selection.next, works[2]!.work_id, 'impeded #1 does not block independent #2');
    // The access evidence the operator diagnoses with, as text the adapter wrote: no GitHub field crosses the observation.
    assert.deepEqual(works[1]!.dependencies.latest!.access, [
      {
        label: 'acme/project',
        description: 'GitHub App installation 2, executable repository (id 3); token-free dependency-read grant: metadata read, issues read.',
      },
      {
        label: 'acme/deps',
        description: 'GitHub App installation 2, dependency-only repository (id 4); token-free dependency-read grant: metadata read, issues read.',
      },
    ]);
    const pendingShown = (await cli('show', works[1]!.work_id)).json as Extract<ShowView, { kind: 'work' }>;
    assert.deepEqual(pendingShown.work.dependencies.latest!.access, works[1]!.dependencies.latest!.access, '`show` carries the same access evidence');
    const shown = (await cli('show', works[3]!.work_id)).json as Extract<ShowView, { kind: 'work' }>;
    assert.match(shown.work.impediments[0]!.nextStep, /dependencyRepositories/);
    const current = (await cli('status')).json!;
    assert.deepEqual(current.dependencies, { satisfied: 2, pending: 1, inconclusive: 1, notEvaluated: 0 });
    assert.equal(current.selection.next, works[2]!.work_id);
    controller.child.kill('SIGTERM');
    assert.equal((await controller.result).code, 0);

    // The Claim of each admitted Work is the admission's own write, with its own grant: everything else only reads.
    const traced = await world.trace();
    const claimGrants = new Set(
      traced.filter(entry => entry.method === 'POST' && entry.body?.startsWith('<!-- software-factory:claim:')).map(entry => entry.grant),
    );
    const trace = traced.filter(entry => !claimGrants.has(entry.grant) && !claimGrants.has(entry.sequence));
    assert.ok(
      trace.filter(entry => entry.credential === 'installation').every(entry => entry.method === 'GET'),
      'no issue, relation, label or comment is created besides the Claims',
    );
    assert.ok(!trace.some(entry => /installations\/6|other\/lib|repositories\/5/.test(entry.endpoint)), 'unconfigured repository never read');
    const grants = trace
      .filter(entry => entry.method === 'POST')
      .map(entry => [(entry as { repository?: string }).repository, JSON.stringify(entry.permissions)]);
    assert.ok(
      grants.every(([, permissions]) => !permissions!.includes('write')),
      'polling and dependency grants are read-only',
    );
    assert.ok(
      grants.some(([repository]) => repository === 'acme/deps'),
      'dependency-only repository read with its own reduced token',
    );
    assert.ok(
      trace.some(entry => /\/dependencies\/blocked_by\?per_page=100&page=2/.test(entry.endpoint)),
      'Link pages followed',
    );
    const database = Buffer.concat(
      await Promise.all(['control.sqlite', 'control.sqlite-wal'].map(name => readFile(join(root, 'data', name)).catch(() => Buffer.alloc(0)))),
    );
    for (const forbidden of ['SPEC-BODY', 'synthetic-installation-secret', 'PRIVATE KEY'])
      assert.equal(database.includes(Buffer.from(forbidden)), false, forbidden);
  },
);
