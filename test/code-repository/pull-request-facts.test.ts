// Pure reading of GitHub's pull request payloads into facts (no request, no clock).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  cappedCheckRuns,
  checkRunsCap,
  classicRequired,
  classicSettings,
  classicSettingsRead,
  classicSummary,
  rule,
  run,
  status,
  type CheckRunFact,
  type Known,
} from '../../src/code-repository/pull-request-facts.js';

const head = 'd'.repeat(40),
  tip = 'b'.repeat(40);
const checkRun = (id: number, name: string) => ({
  id,
  name,
  head_sha: head,
  status: 'completed',
  conclusion: 'success',
  app: { id: 15368, slug: 'github-actions' },
  check_suite: { id: 500 },
  html_url: `https://github.com/acme/project/runs/${id}`,
});
const commitStatus = (id: number, context: string, state: string) => ({ id, context, state, creator: { id: 77, login: 'ci-bot[bot]', type: 'Bot' } });
const protection = (enabled: { lock?: boolean; signatures?: boolean; linear?: boolean }, extra: object = {}) => ({
  required_signatures: { enabled: enabled.signatures ?? false },
  enforce_admins: { enabled: false },
  required_linear_history: { enabled: enabled.linear ?? false },
  allow_force_pushes: { enabled: false },
  lock_branch: { enabled: enabled.lock ?? false },
  ...extra,
});

test('an item that fails its schema is unparsed alone, keeping its readable identity; the others are read in full', () => {
  assert.deepEqual(
    [checkRun(1, 'build'), { id: 2, name: 'lint', head_sha: head, status: 42 }, { garbage: true }]
      .map(item => run(item, head))
      .map(item => [item.id, item.name, item.status]),
    [
      [1, 'build', 'completed'],
      [2, 'lint', 'unparsed'],
      [0, '', 'unparsed'],
    ],
  );
  assert.deepEqual(run({ id: 2, name: 'lint', status: 42 }, head).headSha, head, 'the head of the listing, never one the item lacks');
  assert.deepEqual(
    [commitStatus(20, 'ci/external', 'success'), { id: 21, context: 'ci/other', state: null }].map(status).map(item => [item.id, item.context, item.state]),
    [
      [20, 'ci/external', 'success'],
      [21, 'ci/other', 'unparsed'],
    ],
  );
  assert.deepEqual(
    [{ type: 'required_status_checks', ruleset_id: 11, parameters: { broken: true } }, { type: 'pull_request', ruleset_id: 12 }, { nope: 1 }]
      .map(rule)
      .map(item => [item.type, item.ruleset.id, item.unparsed ?? false]),
    [
      ['required_status_checks', 11, true],
      ['pull_request', 12, false],
      ['unparsed', null, true],
    ],
  );
});

test('a check run keeps its attempt, app and suite; a status keeps its creator', () => {
  assert.deepEqual(run({ ...checkRun(2, 'build'), status: 'queued', conclusion: null }, head), {
    id: 2,
    name: 'build',
    headSha: head,
    status: 'queued',
    conclusion: null,
    appId: 15368,
    appSlug: 'github-actions',
    checkSuiteId: 500,
    startedAt: null,
    completedAt: null,
    url: 'https://github.com/acme/project/runs/2',
  });
  assert.deepEqual(status(commitStatus(19, 'ci/external', 'pending')).creator, { id: 77, login: 'ci-bot[bot]', type: 'Bot' });
});

test('rules keep their ruleset source; status check rules read their integrations (non-positive or absent is any source)', () => {
  assert.deepEqual(
    rule({
      type: 'required_status_checks',
      ruleset_source_type: 'Organization',
      ruleset_source: 'acme',
      ruleset_id: 11,
      parameters: {
        strict_required_status_checks_policy: false,
        required_status_checks: [{ context: 'lint', integration_id: 15368 }, { context: 'ci/external' }, { context: 'any', integration_id: 0 }],
      },
    }),
    {
      type: 'required_status_checks',
      ruleset: { id: 11, sourceType: 'Organization', source: 'acme' },
      statusChecks: {
        strict: false,
        checks: [
          { context: 'lint', integrationId: 15368 },
          { context: 'ci/external', integrationId: null },
          { context: 'any', integrationId: null },
        ],
      },
    },
  );
  assert.deepEqual(rule({ type: 'workflows', ruleset_id: 12, parameters: { workflows: [] } }), {
    type: 'workflows',
    ruleset: { id: 12, sourceType: null, source: null },
  });
  assert.deepEqual(rule({ type: 'update' }).parameters, { kind: 'update', updateAllowsFetchAndMerge: false }, 'absent parameters are GitHub defaults');
  assert.deepEqual(rule({ type: 'required_deployments', parameters: { required_deployment_environments: ['prod'] } }).parameters, {
    kind: 'required_deployments',
    environments: ['prod'],
  });
  assert.equal(rule({ type: 'required_deployments', parameters: {} }).unparsed, true);
});

test('a check-run listing that reaches the check-suite cap is incomplete; below it, or already unknown, it is kept', () => {
  const runs = (length: number) => ({
    state: 'complete' as const,
    value: Array.from({ length }, (_, index) => run(checkRun(index + 1, `job-${index + 1}`), head)),
  });
  const capped = cappedCheckRuns(runs(checkRunsCap));
  assert.deepEqual([checkRunsCap, capped.state, capped.state === 'unknown' && capped.code], [1000, 'unknown', 'CHECK_RUNS_LIMIT_REACHED']);
  assert.equal(cappedCheckRuns(runs(checkRunsCap - 1)).state, 'complete');
  const unknown: Known<CheckRunFact[]> = { state: 'unknown', code: 'GITHUB_RATE_LIMITED', nextStep: 'wait' };
  assert.equal(cappedCheckRuns(unknown), unknown);
});

test('classic absence is concluded only from the branch read: not protected, or status checks not enforced', () => {
  const branch = (fields: object) => ({ commit: { sha: tip }, ...fields }) as Parameters<typeof classicSummary>[0];
  const unprotected = branch({ protected: false });
  assert.deepEqual(classicSummary(unprotected), { state: 'complete', value: { kind: 'none', evidence: 'BRANCH_NOT_PROTECTED' } });
  assert.equal(classicSettingsRead(unprotected), false);
  const off = branch({ protected: true, protection: { enabled: true, required_status_checks: { enforcement_level: 'off', contexts: [] } } });
  assert.deepEqual(classicSummary(off), { state: 'complete', value: { kind: 'none', evidence: 'STATUS_CHECKS_NOT_ENFORCED' } });
  assert.equal(classicSettingsRead(off), true, 'classic protection without status checks: its settings are still read');
  const rulesetOnly = branch({ protected: true, protection: { enabled: false, required_status_checks: { enforcement_level: 'off', contexts: [] } } });
  assert.deepEqual(classicSummary(rulesetOnly), { state: 'complete', value: { kind: 'none', evidence: 'STATUS_CHECKS_NOT_ENFORCED' } });
  assert.equal(classicSettingsRead(rulesetOnly), false, 'ruleset-only base (enabled false): nothing more is read');
  const summaryless = branch({ protected: true });
  const absent = classicSummary(summaryless);
  assert.deepEqual(absent.state === 'unknown' && absent.code, 'CLASSIC_PROTECTION_SUMMARY_ABSENT', 'a protected branch without a readable summary is unknown');
  const enforced = branch({ protected: true, protection: { enabled: true, required_status_checks: { enforcement_level: 'everyone', contexts: ['build'] } } });
  assert.deepEqual(classicSummary(enforced), { state: 'detail', enforcement: 'everyone' });
  assert.equal(classicSettingsRead(enforced), true);
});

test('classic detail: checks with their app, legacy contexts from any source; a payload off its schema is not read', () => {
  assert.deepEqual(
    classicRequired(
      {
        strict: true,
        contexts: ['build', 'legacy'],
        checks: [
          { context: 'build', app_id: 15368 },
          { context: 'legacy', app_id: null },
        ],
      },
      'everyone',
    ),
    {
      kind: 'required',
      strict: true,
      enforcement: 'everyone',
      checks: [
        { context: 'build', integrationId: 15368 },
        { context: 'legacy', integrationId: null },
      ],
    },
  );
  assert.deepEqual(classicRequired({ strict: false, contexts: ['old'] }, 'non_admins')?.checks, [{ context: 'old', integrationId: null }]);
  assert.equal(classicRequired({ strict: 'yes', contexts: [] }, 'everyone'), null);
});

test('classic settings are read from the full protection; one absent setting is unknown, never false', () => {
  assert.deepEqual(classicSettings(protection({ lock: true, signatures: true, linear: true })), {
    lockBranch: true,
    requiredSignatures: true,
    requiredLinearHistory: true,
    pushRestrictions: false,
  });
  assert.equal(classicSettings(protection({}, { restrictions: { users: [], teams: [], apps: [] } }))?.pushRestrictions, true);
  assert.equal(classicSettings(protection({}, { restrictions: null }))?.pushRestrictions, false);
  const { lock_branch: _lock, ...partial } = protection({});
  assert.equal(classicSettings(partial), null);
});
