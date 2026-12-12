import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { openStore } from '../../src/control/durable/store.js';
import { admitTicket, initialize, recordDependencies } from '../../src/control/durable/admission.js';
import { readWork, works } from '../../src/control/durable/work-record.js';
import { admitExecution, beginRenewal, recordEnd, recordIssuance, releaseAfterCessation } from '../../src/control/durable/execution.js';
import { recordPhaseEvent } from '../../src/control/durable/execution-phases.js';
import { acceptPublicationReevaluation, recordDiscovery } from '../../src/control/durable/publication.js';
import { blockLostCommit } from '../../src/control/rules/reconciliation.js';
import type { ControlInput, DependencyEvaluation, DivergenceView, PublicationView } from '../../src/control/types.js';
import { ticket } from './doubles.js';

// Ticket 14, real Pi Durable/SQLite commits: the publication activation is admitted only for the Work's requested publication, holds the
// publish grant (never the start one, and never the reverse), renews with that purpose, and once started is never requested again.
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
const grant = (purpose: 'builder-start' | 'builder-publish') => ({
  role: 'builder' as const,
  purpose,
  repository: 'acme/project',
  repositoryId: 3,
  installationId: 2,
  permissions: { contents: purpose === 'builder-publish' ? ('write' as const) : ('read' as const) },
  issuedAt: 'a',
  expiresAt: 'b',
});

async function ready(t: { after(fn: () => Promise<void>): void }) {
  const dir = await mkdtemp(join(tmpdir(), 'factory-publication-commits-'));
  const opened = await openStore(join(dir, 'c.sqlite'));
  t.after(async () => {
    await opened.close();
    await rm(dir, { recursive: true, force: true });
  });
  const session = opened.session;
  await initialize(session);
  const admitted = await admitTicket(session, {
    ticket: ticket(3),
    repository: { repository: 'acme/project', repositoryId: 3, base: 'main' },
    observedAt: 'x',
    label: { id: 55, name: 'ready-for-agent' },
    publication: { observedAt: 'x', limitations: [] },
  });
  assert.equal(admitted.kind, 'admitted');
  const work_id = admitted.kind === 'admitted' ? admitted.work_id : '';
  const branch = `factory/3-${work_id.slice(0, 8)}`;
  const request = { ticket: 'https://github.com/acme/project/issues/3', repository: 'acme/project', base: 'main', branch, policies: {} };
  /** One Execution through reserve -> activation -> start, with the given grant. */
  const run = async (
    attempt: string,
    extra: Partial<Parameters<typeof admitExecution>[1]> = {},
    purpose: 'builder-start' | 'builder-publish' = 'builder-start',
  ) => {
    await session.commit(async tx => {
      const document = await tx.doc(works, work_id, null);
      document.work!.queue = { ...document.work!.queue, pending: true };
    }, BACKGROUND_CONTEXT);
    await recordDependencies(session, work_id, evaluation(attempt));
    const reserved = await admitExecution(session, {
      work_id,
      attemptId: attempt,
      adapters: [{ adapter: 'test', capacity: 1 }],
      authorizationObservedAt: 'x',
      request,
      ...extra,
    });
    if (reserved.kind !== 'reserved') return reserved;
    const id = reserved.execution.executionId;
    await recordPhaseEvent(session, work_id, id, { phase: 'prepare', event: { kind: 'prepared' } });
    await recordPhaseEvent(session, work_id, id, { phase: 'start', event: { kind: 'booted' } });
    await recordIssuance(session, work_id, id, { requestedAt: 'x', outcome: 'requested' });
    await recordIssuance(session, work_id, id, { outcome: 'issued', metadata: grant(purpose) });
    const activation = await recordPhaseEvent(session, work_id, id, {
      phase: 'credential',
      event: { kind: 'credential-confirmed', resume: false },
      activation: { attemptId: attempt, credential: grant(purpose), promptSha256: 'p', session: null, bootNotice: null },
    });
    return { reserved, activation, id };
  };
  return { session, work_id, branch, run };
}
/** The publication the discovery would record: a requested publication of the verified commit of `basis`. */
async function request(session: Awaited<ReturnType<typeof ready>>['session'], work_id: string, basis: string, branch: string) {
  await session.commit(async tx => {
    const document = await tx.doc(works, work_id, null);
    const publication: PublicationView = {
      state: 'requested',
      basisExecutionId: basis,
      marker: `<!-- software-factory:work:${work_id} -->`,
      branch,
      base: 'main',
      verified: { executionId: basis, head, contentSha256: 'f'.repeat(64), verifiedAt: null, reviewedRound: 1, gates: [], requiredChecks: [] },
      expectedRemote: { state: 'absent' },
      requestedAt: 'x',
      pullRequest: null,
      description: null,
      discoveries: [],
      reasons: [],
      nextStep: null,
      updatedAt: 'x',
    };
    document.work!.publication = publication;
    document.work!.queue = { ...document.work!.queue, pending: true };
  }, BACKGROUND_CONTEXT);
}

/** The start of `executionId` through the writer, with the receipt its Builder reported: what the writer recorded. */
const startOfExecution = (
  session: Awaited<ReturnType<typeof ready>>['session'],
  work_id: string,
  executionId: string,
  receipt: { id: string; invocationId: string },
) =>
  recordPhaseEvent(session, work_id, executionId, {
    phase: 'activate',
    event: { kind: 'activated' },
    start: { receipt: { workId: work_id, executionId, ...receipt }, origin: null },
  });

test('AC1/AC5: only the requested publication is admitted, with exactly its commit/branch/base/marker/lease, and only with the publish grant', async t => {
  const { session, work_id, branch, run } = await ready(t);
  const first = await run('d1');
  assert.ok('activation' in first && first.activation.kind === 'recorded', 'implementation activation with the start grant');
  const basis = (first as { id: string }).id;
  assert.equal(
    (
      await recordPhaseEvent(session, work_id, basis, {
        phase: 'activate',
        event: { kind: 'activated' },
        start: { receipt: { workId: work_id, id: 'r1', executionId: basis, invocationId: `builder-${basis}` }, origin: null },
      })
    ).kind,
    'recorded',
  );
  await recordEnd(session, work_id, basis, 'completed', null);
  await releaseAfterCessation(session, work_id, basis, 'confirmed');
  const publication = {
    basisExecutionId: basis,
    head,
    branch,
    base: 'main',
    marker: `<!-- software-factory:work:${work_id} -->`,
    expectedRemote: { state: 'absent' as const },
  };
  const resume = { previousExecutionId: basis, questionId: null, answerSha256: null, scopeUpdateIds: [], reason: 'PUBLICATION_REQUESTED' as const };
  // Not requested by a discovery: refused.
  assert.deepEqual(await run('d2', { resume, request: { ticket: '', repository: 'acme/project', base: 'main', branch, policies: {}, publication } }), {
    kind: 'refused',
    reasons: ['RESUME_BASIS_CHANGED'],
  });
  await request(session, work_id, basis, branch);
  // A different commit or lease than requested: refused in the admission commit.
  for (const changed of [
    { ...publication, head: 'e'.repeat(40) },
    { ...publication, expectedRemote: { state: 'present' as const, sha: head } },
  ]) {
    assert.deepEqual(
      await run('d3', { resume, request: { ticket: '', repository: 'acme/project', base: 'main', branch, policies: {}, publication: changed } }),
      { kind: 'refused', reasons: ['RESUME_BASIS_CHANGED'] },
    );
  }
  // The start grant can never activate a publication.
  const wrong = await run(
    'd4',
    { resume, request: { ticket: '', repository: 'acme/project', base: 'main', branch, policies: {}, publication } },
    'builder-start',
  );
  assert.ok('activation' in wrong);
  assert.deepEqual((wrong as { activation: unknown }).activation, { kind: 'refused', reasons: ['CREDENTIAL_PURPOSE_MISMATCH'] });
  assert.equal((await readWork(session, work_id))!.publication!.state, 'requested', 'a refused activation is not an attempt');
  assert.equal((await readWork(session, work_id))!.publication!.attempts ?? undefined, undefined);
});

test('AC6: a started publication activation is an attempt: never requested again, discovery pending, and it renews only its publish grant', async t => {
  const { session, work_id, branch, run } = await ready(t);
  const first = (await run('d1')) as { id: string };
  await startOfExecution(session, work_id, first.id, { id: 'r1', invocationId: `builder-${first.id}` });
  await recordEnd(session, work_id, first.id, 'completed', null);
  await releaseAfterCessation(session, work_id, first.id, 'confirmed');
  await request(session, work_id, first.id, branch);
  const publication = {
    basisExecutionId: first.id,
    head,
    branch,
    base: 'main',
    marker: `<!-- software-factory:work:${work_id} -->`,
    expectedRemote: { state: 'absent' as const },
  };
  const resume = { previousExecutionId: first.id, questionId: null, answerSha256: null, scopeUpdateIds: [], reason: 'PUBLICATION_REQUESTED' as const };
  const second = (await run(
    'd2',
    { resume, request: { ticket: '', repository: 'acme/project', base: 'main', branch, policies: {}, publication } },
    'builder-publish',
  )) as { id: string; activation: { kind: string } };
  assert.equal(second.activation.kind, 'recorded');
  // Review HIGH 2: the attempt is durable at the ACTIVATION commit, before any launch or receipt: a lost receipt never re-requests.
  const activated = await readWork(session, work_id);
  assert.equal(activated!.publication!.state, 'awaiting-discovery');
  assert.deepEqual(
    activated!.publication!.attempts!.map(item => [item.executionId, item.head]),
    [[second.id, head]],
  );
  assert.equal((await startOfExecution(session, work_id, second.id, { id: 'r2', invocationId: `builder-${second.id}` })).kind, 'recorded');
  const started = await readWork(session, work_id);
  assert.equal(started!.publication!.state, 'awaiting-discovery');
  assert.ok(started!.history.some(item => item.event === 'publication-started'));
  assert.deepEqual(
    await beginRenewal(session, work_id, second.id, { repositoryConfigured: true }),
    { kind: 'begun', sequence: 1 },
    'renewal keeps the publish purpose',
  );
  await recordEnd(session, work_id, second.id, 'failure', 'WORKER_CHANNEL_LOST');
  await releaseAfterCessation(session, work_id, second.id, 'confirmed');
  // Even with the Work queued again by some other path, nothing runs before the discovery decides.
  const again = await run(
    'd3',
    { resume, request: { ticket: '', repository: 'acme/project', base: 'main', branch, policies: {}, publication } },
    'builder-publish',
  );
  assert.ok('kind' in again && again.kind === 'refused' && again.reasons.includes('PUBLICATION_DISCOVERY_PENDING'));
});

// Acceptance finding A6: a Work an earlier version left blocked with its verified commit on the own branch gets out by the operator command.
test('A6: reevaluate-publication lifts a live-basis block whose verified commit is on the own branch back to the ordinary discovery; without that evidence it refuses', async t => {
  const { session, work_id, branch } = await ready(t);
  const reasons = ['VERIFIED_COMMIT_NOT_PUBLISHED_BEFORE_STOP', 'BASE_PROTECTION_UNKNOWN:GITHUB_ACCESS_DENIED'];
  const seed = (tip: PublicationView['discoveries'][number]['branch']) =>
    session.commit(async tx => {
      const work = (await tx.doc(works, work_id, null)).work!;
      work.publication = {
        state: 'blocked',
        basisExecutionId: 'e1',
        marker: `<!-- software-factory:work:${work_id} -->`,
        branch,
        base: 'main',
        verified: { executionId: 'e1', head, contentSha256: 'f'.repeat(64), verifiedAt: null, reviewedRound: 1, gates: [], requiredChecks: [] },
        expectedRemote: null,
        requestedAt: null,
        pullRequest: null,
        description: null,
        reasons,
        nextStep: 'old text',
        updatedAt: 'x',
        attempts: [],
        refsBefore: null,
        discoveries: [{ at: 'x', observedAt: 'x', trigger: 'verified', outcome: 'incomplete', reasons: [reasons[1]!], branch: tip, candidates: [] }],
      };
      work.impediments = [{ code: 'PUBLICATION_BLOCKED', scope: 'work', owner: 'developer', since: 'x', nextStep: 'old text' }];
    }, BACKGROUND_CONTEXT);
  const input = (request_id: string): Extract<ControlInput, { operation: 'reevaluate-publication' }> => ({
    request_id,
    operation: 'reevaluate-publication',
    work_id,
    reason: 'The verified commit is on the Work branch.',
    origin: 'local-cli',
  });
  await seed({ state: 'absent' });
  assert.deepEqual(await acceptPublicationReevaluation(session, input('a6-0')), {
    kind: 'durable',
    request_id: 'a6-0',
    operation: 'reevaluate-publication',
    work_id,
    outcome: 'not-applied',
    reason: `NOT_REEVALUABLE:${reasons.join(',')}`,
    nextStep: null,
  });
  assert.equal((await readWork(session, work_id))!.publication!.state, 'blocked');
  await seed({ state: 'present', sha: head });
  const receipt = await acceptPublicationReevaluation(session, input('a6-1'));
  assert.deepEqual([(receipt as { outcome: string }).outcome, (receipt as { reason: string | null }).reason], ['accepted', null]);
  const work = (await readWork(session, work_id))!;
  assert.deepEqual(
    [work.publication!.state, work.publication!.reasons, work.impediments],
    ['awaiting-discovery', ['BASE_PROTECTION_UNKNOWN:GITHUB_ACCESS_DENIED'], []],
  );
  assert.deepEqual([work.publication!.reevaluation!.state, work.publication!.reevaluation!.request_id], ['accepted', 'a6-1']);
  assert.deepEqual(
    work.history.filter(item => item.event.startsWith('publication-')).map(item => [item.event, (item as { detail?: string }).detail]),
    [
      ['publication-reevaluation-requested', 'a6-1'],
      ['publication-block-lifted', `reevaluation:a6-1:${head}`],
    ],
  );
  assert.deepEqual(await acceptPublicationReevaluation(session, input('a6-1')), receipt, 'same identity and content: same receipt');
  assert.equal(((await acceptPublicationReevaluation(session, input('a6-2'))) as { reason: string | null }).reason, 'PUBLICATION_NOT_BLOCKED');
});

// #124: the discovery in the boot was rate limited (the own branch was never read) and so were the preservation gate's reads: nothing read
// `origin` again after the boot ended, and the block stayed although the commit had been pushed.
test('#124: a live-basis block whose read never saw the own branch is read again; the branch at the verified head lifts it, elsewhere it stays', async t => {
  const { session, work_id, branch, run } = await ready(t);
  const first = await run('d1');
  const basis = (first as { id: string }).id;
  assert.equal(
    (
      await recordPhaseEvent(session, work_id, basis, {
        phase: 'activate',
        event: { kind: 'activated' },
        start: { receipt: { workId: work_id, id: 'r1', executionId: basis, invocationId: `builder-${basis}` }, origin: null },
      })
    ).kind,
    'recorded',
  );
  await recordEnd(session, work_id, basis, 'failure', 'PRESERVATION_GATE_REFUSED');
  await releaseAfterCessation(session, work_id, basis, 'confirmed');
  const reasons = ['VERIFIED_COMMIT_NOT_PUBLISHED_BEFORE_STOP', 'GITHUB_RATE_LIMITED'];
  const incomplete = { outcome: 'incomplete' as const, reasons: ['GITHUB_RATE_LIMITED'], candidates: [] };
  const seed = () =>
    session.commit(async tx => {
      const work = (await tx.doc(works, work_id, null)).work!;
      work.publication = {
        state: 'blocked',
        basisExecutionId: basis,
        marker: `<!-- software-factory:work:${work_id} -->`,
        branch,
        base: 'main',
        verified: { executionId: basis, head, contentSha256: 'f'.repeat(64), verifiedAt: null, reviewedRound: 1, gates: [], requiredChecks: [] },
        expectedRemote: null,
        requestedAt: null,
        pullRequest: null,
        description: null,
        reasons,
        nextStep: 'old text',
        updatedAt: 'x',
        attempts: [],
        refsBefore: null,
        discoveries: [{ at: 'x', observedAt: 'x', trigger: 'verified', ...incomplete, branch: { state: 'unknown', code: 'GITHUB_RATE_LIMITED' } }],
      };
      work.impediments = [{ code: 'PUBLICATION_BLOCKED', scope: 'work', owner: 'developer', since: 'x', nextStep: 'old text' }];
    }, BACKGROUND_CONTEXT);
  const read = (tip: PublicationView['discoveries'][number]['branch']) =>
    recordDiscovery(session, work_id, {
      basisExecutionId: basis,
      executionId: basis,
      trigger: 'verified',
      observedAt: 'y',
      ticketNumber: 3,
      branch: tip,
      decision: incomplete,
    });
  const state = async () => {
    const work = (await readWork(session, work_id))!;
    return [work.publication!.state, work.publication!.reasons, work.impediments.map(item => item.code)];
  };

  await seed();
  assert.notEqual(await read({ state: 'unknown', code: 'GITHUB_RATE_LIMITED' }), 'stale');
  assert.deepEqual(await state(), ['blocked', reasons, ['PUBLICATION_BLOCKED']], 'still unread: nothing decided');
  assert.notEqual(await read({ state: 'present', sha: head }), 'stale');
  assert.deepEqual(await state(), ['awaiting-discovery', ['GITHUB_RATE_LIMITED'], []]);
  const lifted = (await readWork(session, work_id))!.history.filter(item => item.event === 'publication-block-lifted');
  assert.deepEqual(
    lifted.map(item => (item as { detail?: string }).detail),
    [`discovery:${head}`],
  );

  await seed();
  assert.notEqual(await read({ state: 'present', sha: 'e'.repeat(40) }), 'stale');
  assert.deepEqual(await state(), ['blocked', reasons, ['PUBLICATION_BLOCKED']], 'the commit is not on the own branch: the operator decides');
  assert.equal(await read({ state: 'present', sha: head }), 'stale', 'a settled block is not read again');
});

test('a lost commit an upgraded record blocks the Work on, without a Question: the same commit still lost changes nothing; a push back lifts the block and is incorporated', async t => {
  const { session, work_id, branch, run } = await ready(t);
  const basis = ((await run('d1')) as { id: string }).id;
  await startOfExecution(session, work_id, basis, { id: 'r1', invocationId: `builder-${basis}` });
  await recordEnd(session, work_id, basis, 'completed', null);
  await releaseAfterCessation(session, work_id, basis, 'confirmed');
  const factory = 'e'.repeat(40);
  const lostCommit = '1'.repeat(40);
  const pushedBack = '2'.repeat(40);
  await session.commit(async tx => {
    const work = (await tx.doc(works, work_id, null)).work!;
    work.publication = {
      state: 'awaiting-discovery',
      basisExecutionId: basis,
      marker: `<!-- software-factory:work:${work_id} -->`,
      branch,
      base: 'main',
      verified: { executionId: basis, head, contentSha256: 'f'.repeat(64), verifiedAt: null, reviewedRound: 1, gates: [], requiredChecks: [] },
      expectedRemote: null,
      requestedAt: null,
      pullRequest: null,
      description: null,
      reasons: [],
      nextStep: null,
      updatedAt: 'x',
      linkedHeads: [factory],
      discoveries: [],
    };
    // As factory-storage-7-to-8 leaves a lost commit whose divergence Question it withdrew.
    const divergence: DivergenceView = {
      divergenceId: 'div-lost',
      detectedAt: 'x',
      trigger: 'after-publication',
      repository: 'acme/project',
      branch,
      base: 'main',
      pullRequest: { number: 4, url: 'https://github.com/acme/project/pull/4' },
      expected: { state: 'present', sha: factory },
      current: lostCommit,
      local: head,
      comparison: { state: 'unknown', code: 'COMPARISON_NOT_READ' },
      uncertainties: [],
      proposal: 'incorporate',
      kind: 'lost',
      questionId: 'q-withdrawn',
      state: 'awaiting-answer',
      resolvedAt: null,
      answer: null,
    };
    work.publication.divergences = [divergence];
    blockLostCommit(work, work.publication, work.publication.divergences[0]!, 'x', null);
  }, BACKGROUND_CONTEXT);
  const pull = {
    pullRequestId: 40,
    nodeId: 'PR_4',
    number: 4,
    url: 'https://github.com/acme/project/pull/4',
    state: 'open' as const,
    merged: false,
    draft: true,
    headRef: branch,
    headSha: factory,
    baseRef: 'main',
    headRepositoryId: 3,
    author: { id: 1, login: 'factory-app[bot]', type: 'Bot' },
    body: null,
    association: [],
  };
  const diverged = (current: string, kind: 'change' | 'lost') => ({
    outcome: 'diverged' as const,
    kind,
    reasons: [kind === 'lost' ? `LOST_HUMAN_CHANGE:${current}` : `HUMAN_CHANGE_NOT_ATTRIBUTABLE:${current}`],
    pullRequest: { ...pull, headSha: kind === 'lost' ? factory : current },
    expected: { state: 'present' as const, sha: factory },
    current,
    trigger: 'after-publication' as const,
    comparison: { state: 'unknown' as const, code: 'COMPARISON_NOT_READ' },
    uncertainties: [],
    candidates: [],
  });
  const read = (decision: Parameters<typeof recordDiscovery>[2]['decision']) =>
    recordDiscovery(session, work_id, {
      basisExecutionId: basis,
      executionId: basis,
      trigger: 'reconciliation',
      observedAt: 'y',
      ticketNumber: 3,
      branch: { state: 'present', sha: decision.outcome === 'diverged' ? decision.pullRequest.headSha : factory },
      decision,
    });

  const blocked = (await readWork(session, work_id))!;
  assert.deepEqual(
    blocked.publication!.divergences!.map(item => [item.current, item.kind, item.state]),
    [[lostCommit, 'lost', 'blocked']],
  );
  assert.deepEqual([blocked.publication!.state, blocked.publication!.reconciliation ?? null, blocked.questions ?? []], ['diverged', null, []], 'no Question');
  assert.deepEqual(
    blocked.impediments.map(item => [item.code, item.owner, item.questionId]),
    [['HUMAN_CHANGE_RECONCILIATION', 'developer', undefined]],
  );
  assert.match(blocked.impediments[0]!.nextStep, new RegExp(`does not preserve ${lostCommit}.*push it back onto the branch`));

  for (const same of [diverged(lostCommit, 'lost'), { outcome: 'incomplete' as const, reasons: ['GITHUB_RATE_LIMITED'], candidates: [] }]) {
    assert.notEqual(await read(same), 'stale', 'the branch is read again while the commit is lost');
    assert.deepEqual((await readWork(session, work_id))!, blocked, `${same.outcome}: nothing recorded again`);
  }

  // Someone pushes the lost commit back: the block lifts and the new tip is incorporated like any human change.
  assert.notEqual(await read(diverged(pushedBack, 'change')), 'stale');
  const incorporating = (await readWork(session, work_id))!;
  assert.deepEqual(
    incorporating.publication!.divergences!.map(item => [item.current, item.state]),
    [
      [lostCommit, 'superseded'],
      [pushedBack, 'incorporating'],
    ],
  );
  assert.deepEqual(
    [incorporating.publication!.state, incorporating.publication!.reconciliation?.authorizedRemote, incorporating.publication!.reconciliation?.state],
    ['reconciling', pushedBack, 'queued'],
  );
  assert.deepEqual(incorporating.impediments, [], 'the block lifted');
  assert.deepEqual(
    incorporating.history.filter(item => item.event === 'publication-block-lifted').map(item => (item as { detail: string }).detail),
    [`lost:${lostCommit}`],
  );
});
