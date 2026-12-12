import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { openStore } from '../../src/control/durable/store.js';
import { admitTicket, initialize, recordDependencies } from '../../src/control/durable/admission.js';
import { readWork, works } from '../../src/control/durable/work-record.js';
import {
  admitExecution,
  confirmActivation,
  confirmStart,
  recordEnd,
  recordIssuance,
  recordPhase,
  releaseAfterCessation,
} from '../../src/control/durable/execution.js';
import { createDiscovery, type DiscoveryOutcome, type DiscoveryRun } from '../../src/control/durable/discovery.js';
import { workBranchName } from '../../src/control/rules/admission.js';
import type { AccessDependencies, DependencyEvaluation, PublicationView } from '../../src/control/types.js';
import type { GitHubTicketRef } from '../../src/issue-tracker/index.js';
import { app, executionDoubles, ownPull } from './publication-doubles.js';
import { githubDoubles, remoteIssue, scope, ticket, type Remote } from './doubles.js';
import { card, refOf, site } from './jira-doubles.js';

// Integration level: real Pi Durable and SQLite, the discovery operation of the Publication context driven through its interface; only
// GitHub is doubled, by the repository double of the Control flow tests. The Work, its Execution and its publication basis are the real
// durable records Control writes.
const head = 'd'.repeat(40);
const evaluation = (attemptId: string): DependencyEvaluation => ({
  evaluationId: `ev-${attemptId}`,
  attemptId,
  source: 'github-rest',
  observedAt: 'x',
  evaluatedAt: 'x',
  access: [],
  completeness: 'complete',
  conclusion: 'satisfied',
  blockers: [],
  reasons: [],
  limitations: [],
});
const grant = {
  role: 'builder' as const,
  purpose: 'builder-start' as const,
  repository: 'acme/project',
  repositoryId: 3,
  installationId: 2,
  permissions: { contents: 'read' as const },
  issuedAt: 'a',
  expiresAt: 'b',
};
const publicationOf = (input: { workId: string; executionId: string; branch: string }): PublicationView => ({
  state: 'awaiting-discovery',
  basisExecutionId: input.executionId,
  marker: `<!-- software-factory:work:${input.workId} -->`,
  branch: input.branch,
  base: 'main',
  verified: { executionId: input.executionId, head, contentSha256: 'f'.repeat(64), verifiedAt: null, reviewedRound: 1, gates: [], requiredChecks: [] },
  expectedRemote: null,
  requestedAt: null,
  pullRequest: null,
  description: null,
  discoveries: [],
  reasons: [],
  nextStep: null,
  updatedAt: 'x',
});

/**
 * A Work whose publication awaits THIS test's discovery: a real admitted Work with a real Execution (ended after its cessation, or started
 * while its boot is up with `live`), and the publication basis Control evaluates for it.
 */
async function scenario(t: { after(fn: () => Promise<void>): void }, options: { remote: Remote; jira?: boolean; live?: boolean }) {
  const dir = await mkdtemp(join(tmpdir(), 'factory-discovery-'));
  const opened = await openStore(join(dir, 'control.sqlite'));
  t.after(async () => {
    await opened.close();
    await rm(dir, { recursive: true, force: true });
  });
  const session = opened.session;
  await initialize(session);
  const github = githubDoubles(options.remote);
  const ports = executionDoubles(options.remote, []).ports;
  const workTicket = options.jira ? refOf(card('10001', 'ACME-1')) : ticket(3);
  const admitted = await admitTicket(
    session,
    options.jira
      ? {
          ticket: workTicket as ReturnType<typeof refOf>,
          repository: { repository: 'acme/project', repositoryId: 3, base: 'main' },
          observedAt: 'x',
          authorization: {
            source: 'jira-rest',
            basis: {
              sourceConfigured: true,
              siteId: site.siteId,
              projectId: '10010',
              label: { name: 'factory-ready' },
              route: { componentIds: ['10022'], repository: 'acme/project' },
            },
          },
        }
      : {
          ticket: workTicket as GitHubTicketRef,
          repository: { repository: 'acme/project', repositoryId: 3, base: 'main' },
          observedAt: 'x',
          label: { id: 55, name: 'ready-for-agent' },
          publication: { observedAt: 'x', limitations: [] },
        },
  );
  assert.equal(admitted.kind, 'admitted');
  const work_id = (admitted as { work_id: string }).work_id;
  const branch = workBranchName(options.jira ? { tracker: 'jira', issueId: '10001' } : { tracker: 'github', number: 3 }, work_id);
  await session.commit(async tx => {
    const record = (await tx.doc(works, work_id, null)).work!;
    record.queue = { ...record.queue, pending: true };
  }, BACKGROUND_CONTEXT);
  await recordDependencies(session, work_id, evaluation('a1'));
  const reserved = await admitExecution(session, {
    work_id,
    attemptId: 'a1',
    adapters: [{ adapter: 'sandbox', capacity: 1 }],
    authorizationObservedAt: 'x',
    request: { ticket: workTicket.url, repository: 'acme/project', base: 'main', branch, policies: {} },
  });
  assert.equal(reserved.kind, 'reserved');
  const executionId = (reserved as { execution: { executionId: string } }).execution.executionId;
  await recordPhase(session, work_id, executionId, 'reserved', 'prepared', 'execution-prepared', () => {});
  await recordPhase(session, work_id, executionId, 'prepared', 'booted', 'execution-booted', () => {});
  await recordIssuance(session, work_id, executionId, { requestedAt: 'x', outcome: 'requested' });
  await recordIssuance(session, work_id, executionId, { outcome: 'issued', metadata: grant });
  await confirmActivation(session, work_id, executionId, 'a1', grant, 'p');
  await confirmStart(session, work_id, executionId, { workId: work_id, id: 'r1', executionId, invocationId: `builder-${executionId}` });
  if (!options.live) {
    await recordEnd(session, work_id, executionId, 'completed', null);
    await releaseAfterCessation(session, work_id, executionId, 'confirmed');
  }
  await session.commit(async tx => {
    (await tx.doc(works, work_id, null)).work!.publication = publicationOf({ workId: work_id, executionId, branch });
  }, BACKGROUND_CONTEXT);
  const access: AccessDependencies = {
    tracker: github.tracker,
    repository: github.repository,
    repositories: [scope],
    sources: [],
    factoryApp: async () => app,
  };
  const discovery = createDiscovery({ session, access, ports, appIdentity: async () => app });
  const work = async () => (await readWork(session, work_id))!;
  /** The operation through its interface: the Work as Control holds it, read for this discovery. */
  const discover = async (run: Partial<DiscoveryRun> = {}): Promise<DiscoveryOutcome> => {
    const listed = await work();
    const publication = listed.publication!;
    return discovery.discover(
      { ...listed, publication: { ...publication, verified: publication.verified! } },
      { trigger: 'verified', attempted: false, live: Boolean(options.live), listing: [listed], ...run },
    );
  };
  return { work_id, branch, executionId, work, discover, remote: options.remote };
}

test('the discovery finds a GitHub Work own pull request by its issue number', async t => {
  const remote: Remote = { pulls: {}, issues: [remoteIssue(3)] };
  const h = await scenario(t, { remote });
  remote.refs = { [h.branch]: head };
  remote.pulls[3] = [ownPull(h.work_id, h.branch, head)];
  const outcome = await h.discover();
  assert.equal(outcome.decision.outcome, 'linked');
  const publication = (await h.work()).publication!;
  assert.deepEqual([publication.state, publication.pullRequest?.number, publication.pullRequest?.headSha], ['published', 4, head]);
});
