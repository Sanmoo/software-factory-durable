import { test } from 'node:test';
import assert from 'node:assert/strict';
import { controlStorageCompatibility } from '../../src/contracts/index.js';
import {
  commandPayload,
  confirmationExitCode,
  exitCode,
  inspectionOptions,
  parseCommand,
  parseUpgradeCommand,
  shouldConfirm,
} from '../../src/entrypoints/cli-arguments.js';

// The `factory` command line decided on the arguments alone: connecting, printing and the process exit are in the *-cli tests.
const work = '0b9c6a52-3d3e-4c8f-9a51-000000000011';
const plan = '0b9c6a52-3d3e-4c8f-9a51-000000000099';
const blocked = 'request:builder-0b9c6a52-3d3e-4c8f-9a51-000000000041:QUESTION_RECORD_INCOMPLETE';
const reason = 'Work f4f421b6 published its own branch concurrently.';
const parse = (...args: string[]) => parseCommand([...args, '--root', '/srv/factory', '--json'], false);
const refuses = (cases: string[][]) => {
  for (const args of cases) assert.equal(parse(...args), null, args.join(' '));
};
const payload = (...args: string[]) => {
  const parsed = parse(...args);
  assert.ok(parsed, args.join(' '));
  return commandPayload(parsed, 'req-1');
};

test('a command line that is not a known command, or that repeats a flag, is invalid', () => {
  refuses([[], ['deploy'], ['status', '--json'], ['pause', '--request-id', 'a', '--request-id', 'b'], ['status', '--root', '-x']]);
  assert.deepEqual(parse('status'), {
    command: 'status',
    requested: undefined,
    requestId: undefined,
    json: true,
    text: undefined,
    grant: undefined,
    cycle: undefined,
    cleanup: undefined,
    inspection: {},
    override: undefined,
    newReviewRound: false,
    retry: undefined,
    root: '/srv/factory',
    service: false,
    serviceDirectory: undefined,
    authenticated: false,
    imageName: undefined,
    imagesConfirmed: false,
    definitionFile: undefined,
  });
  assert.equal(parseCommand(['status'], false)?.root, undefined, 'no --root: the caller decides the root');
});

test('`update-scope`, `authorize-readiness`, `repair` and `reevaluate-publication` take a Work and one trimmed --reason of at most 2000 characters', () => {
  for (const command of ['update-scope', 'authorize-readiness', 'repair', 'reevaluate-publication']) {
    refuses([
      [command],
      [command, work],
      [command, work, 'Only docs.'],
      [command, 'not-a-uuid', '--reason', reason],
      [command, work, '--reason', ` ${reason}`],
      [command, work, '--reason', 'x'.repeat(2001)],
      [command, work, '--reason', '--json'],
      [command, work, '--reason', reason, 'extra'],
      [command, work, '--reason', reason, '--request-id', 'bad id'],
      [command, work, '--reason', reason, '--new-review-round'],
    ]);
    assert.deepEqual(payload(command, work, '--reason', 'x'.repeat(2000), '--request-id', 'r-1'), {
      request_id: 'req-1',
      operation: command,
      work_id: work,
      reason: 'x'.repeat(2000),
      origin: 'local-cli',
    });
    assert.equal(parse(command, work, '--reason', reason, '--request-id', 'r-1')?.requestId, 'r-1');
  }
});

test('`answer` takes a Question and exactly one trimmed text of at most 2000 characters', () => {
  refuses([
    ['answer', work],
    ['answer', 'not-a-uuid', 'yes'],
    ['answer', work, ' padded'],
    ['answer', work, 'x'.repeat(2001)],
    ['answer', work, 'a', 'b'],
  ]);
  assert.deepEqual(payload('answer', work, 'Use docs/a.md'), {
    request_id: 'req-1',
    operation: 'answer',
    question_id: work,
    text: 'Use docs/a.md',
    origin: 'local-cli',
  });
});

test('`grant` takes a Work and exactly one counter with a plain amount from 1 to 100', () => {
  refuses([
    ['grant', work],
    ['grant', work, '--corrections'],
    ['grant', work, '--corrections', '0'],
    ['grant', work, '--corrections', '101'],
    ['grant', work, '--corrections', '1.5'],
    ['grant', work, '--corrections', '-1'],
    ['grant', work, '--corrections', '1', '--recoveries', '1'],
    ['grant', 'not-a-uuid', '--corrections', '1'],
    ['grant', work, '--corrections', '01'],
    ['grant', work, '--minutes', '5'],
    ['grant', work, '--continuations', '0'],
    ['grant', work, '--continuations', '1', '--recoveries', '1'],
    // The cost ceiling takes whole dollars under the same bound as the counters.
    ['grant', work, '--cost'],
    ['grant', work, '--cost', '0'],
    ['grant', work, '--cost', '101'],
    ['grant', work, '--cost', '1.5'],
    ['grant', work, '--cost', '-1'],
    ['grant', work, '--cost', '01'],
    ['grant', work, '--cost', '5', '--cost', '5'],
    ['grant', work, '--cost', '5', '--corrections', '1'],
  ]);
  for (const counter of ['corrections', 'recoveries', 'continuations', 'cost'])
    assert.deepEqual(payload('grant', work, `--${counter}`, '100'), {
      request_id: 'req-1',
      operation: 'grant',
      work_id: work,
      counter,
      amount: 100,
      origin: 'local-cli',
    });
});

test('cycle commands take a Work, or `new` a Ticket owner/repo#number up to 2^31, with only `--keep-predecessor-pr`', () => {
  refuses([
    ['cancel', 'not-a-uuid'],
    ['resume', work, 'extra'],
    ['reopen'],
    ['new', 'acme/project'],
    ['new', 'acme/project#0'],
    ['new', `acme/project#${2 ** 31 + 1}`],
    ['new', 'acme/project#3', '--keep'],
    ['cancel', work, '--keep-predecessor-pr'],
  ]);
  for (const operation of ['cancel', 'resume', 'reopen'])
    assert.deepEqual(payload(operation, work), { request_id: 'req-1', operation, work_id: work, origin: 'local-cli' });
  assert.deepEqual(payload('new', 'acme/project#3', '--keep-predecessor-pr'), {
    request_id: 'req-1',
    operation: 'new',
    ticket: { repository: 'acme/project', number: 3 },
    keepPredecessorPullRequest: true,
    origin: 'local-cli',
  });
  assert.equal(payload('new', `acme/project#${2 ** 31}`).keepPredecessorPullRequest, false);
});

test('a `resume` decision (override, new review round or retry of a refused start) needs its own --request-id and comes alone', () => {
  refuses([
    ['resume', work, '--override-blocked-recovery', blocked],
    ['resume', work, '--override-blocked-recovery', 'request:x y:CODE', '--request-id', 'o-bad'],
    ['resume', work, '--override-blocked-recovery', '--request-id', 'o-bad'],
    ['cancel', work, '--override-blocked-recovery', blocked, '--request-id', 'o-bad'],
    ['resume', work, '--new-review-round'],
    ['resume', work, '--new-review-round', '--override-blocked-recovery', blocked, '--request-id', 'n-bad'],
    ['cancel', work, '--new-review-round', '--request-id', 'n-bad'],
    ['resume', work, '--new-review-round', '--new-review-round', '--request-id', 'n-bad'],
    ['resume', work, '--accept-unverified-round', '--request-id', 'n-bad'],
    ['resume', work, '--retry-blocked-start', 'START_PRESERVED_DISK_CHECK_REQUIRED'],
    ['resume', work, '--retry-blocked-start', 'WORKER_INTERRUPTED', '--request-id', 'r-bad'],
    ['resume', work, '--retry-blocked-start', 'PREPARE_ARTIFACT_SEED_VERSION_CONFLICT', '--remedy', 'wipe', '--request-id', 'r-bad'],
    ['resume', work, '--retry-blocked-start', 'START_PRESERVED_DISK_CHECK_REQUIRED', '--remedy', 'repair-disk', '--request-id', 'r-bad'],
    ['resume', work, '--remedy', 'recreate-artifact-seed', '--request-id', 'r-bad'],
    ['resume', work, '--retry-blocked-start', 'START_PRESERVED_DISK_CHECK_REQUIRED', '--override-blocked-recovery', blocked, '--request-id', 'r-bad'],
    ['resume', work, '--retry-blocked-start', 'START_PRESERVED_DISK_CHECK_REQUIRED', '--new-review-round', '--request-id', 'r-bad'],
    ['cancel', work, '--retry-blocked-start', 'START_PRESERVED_DISK_CHECK_REQUIRED', '--request-id', 'r-bad'],
  ]);
  const resume = { request_id: 'req-1', operation: 'resume', work_id: work };
  assert.deepEqual(payload('resume', work, '--override-blocked-recovery', blocked, '--request-id', 'o-1'), {
    ...resume,
    override_blocked_recovery: blocked,
    origin: 'local-cli',
  });
  assert.deepEqual(payload('resume', work, '--new-review-round', '--request-id', 'n-1'), { ...resume, new_review_round: true, origin: 'local-cli' });
  assert.deepEqual(payload('resume', work, '--retry-blocked-start', 'START_PRESERVED_DISK_CHECK_REQUIRED', '--request-id', 'r-1'), {
    ...resume,
    retry_blocked_start: 'START_PRESERVED_DISK_CHECK_REQUIRED',
    origin: 'local-cli',
  });
  assert.deepEqual(
    payload('resume', work, '--retry-blocked-start', 'PREPARE_ARTIFACT_SEED_VERSION_CONFLICT', '--remedy', 'recreate-artifact-seed', '--request-id', 'r-1'),
    { ...resume, retry_blocked_start: 'PREPARE_ARTIFACT_SEED_VERSION_CONFLICT', remedy: 'recreate-artifact-seed', origin: 'local-cli' },
  );
});

test('`cleanup` selects up to the four kinds, `forget` selects nothing, and a confirmation names a plan; `--yes` keeps a valid `<id>-confirm`', () => {
  refuses([
    ['cleanup', work, '--select', 'logs,evidence'],
    ['cleanup', work],
    ['cleanup', 'not-a-uuid', '--select', 'logs'],
    ['cleanup-confirm', work, 'not-a-plan'],
    ['cleanup', work, '--select', 'logs', '--yes', '--request-id', 'x'.repeat(121)],
    ['forget', 'not-a-uuid'],
    ['forget', work, '--select', 'logs'],
    ['forget-confirm', work],
    ['forget-confirm', work, 'not-a-plan'],
    ['forget', work, '--yes', '--yes'],
    ['forget', work, '--yes', '--request-id', 'x'.repeat(121)],
  ]);
  assert.deepEqual(payload('cleanup', work, '--select', 'logs,sessions,logs', '--yes', '--request-id', 'x'.repeat(120)), {
    request_id: 'req-1',
    operation: 'cleanup-plan',
    work_id: work,
    select: ['logs', 'sessions'],
    origin: 'local-cli',
  });
  assert.deepEqual(payload('forget', work), { request_id: 'req-1', operation: 'forget-plan', work_id: work, origin: 'local-cli' });
  for (const operation of ['cleanup-confirm', 'forget-confirm'])
    assert.deepEqual(payload(operation, work, plan), { request_id: 'req-1', operation, work_id: work, plan_id: plan, origin: 'local-cli' });
  assert.deepEqual(parse('cleanup', work, '--select', 'logs')?.cleanup, { select: ['logs'], yes: false });
  assert.deepEqual(parse('forget', work, '--yes')?.cleanup, { yes: true });
});

test('`--yes` confirms only an accepted plan that removes something', () => {
  const cleanup = parse('cleanup', work, '--select', 'logs', '--yes')!;
  const forget = parse('forget', work, '--yes')!;
  const receipt = (plan: unknown, outcome = 'accepted', kind = 'receipt') => ({ kind, payload: { outcome, plan } as never });
  assert.equal(shouldConfirm(cleanup, receipt({ planId: plan, items: [{}] })), plan);
  assert.equal(shouldConfirm(forget, receipt({ planId: plan, state: 'planned' })), plan);
  assert.equal(shouldConfirm(cleanup, receipt({ planId: plan, items: [] })), null, 'nothing to remove');
  assert.equal(shouldConfirm(forget, receipt({ planId: plan, state: 'forgotten' })), null);
  assert.equal(shouldConfirm(cleanup, receipt(null, 'not-applied')), null, 'no Work: nothing is confirmed');
  assert.equal(shouldConfirm(cleanup, receipt({ planId: plan, items: [{}] }, 'not-applied')), null);
  assert.equal(shouldConfirm(cleanup, receipt({ planId: plan, items: [{}] }, 'accepted', 'error')), null);
  assert.equal(shouldConfirm(cleanup, receipt({ planId: 7, items: [{}] })), null);
  assert.equal(shouldConfirm(parse('cleanup', work, '--select', 'logs')!, receipt({ planId: plan, items: [{}] })), null, 'without --yes');
  assert.equal(shouldConfirm(parse('cleanup-confirm', work, plan)!, receipt({ planId: plan, items: [{}] })), null);
});

test('mutating requests take an identity of 1 to 128 safe characters; queries take none', () => {
  refuses([
    ['status', '--request-id', 'r'],
    ['history', work, '--request-id', 'r'],
    ['pause', '--request-id', 'x'.repeat(129)],
    ['pause', '--request-id', 'a b'],
  ]);
  assert.equal(parse('pause', '--request-id', 'x'.repeat(128))?.requestId, 'x'.repeat(128));
  assert.deepEqual(payload('pause'), { request_id: 'req-1', operation: 'pause', origin: 'local-cli' });
  assert.deepEqual(payload('unpause'), { request_id: 'req-1', operation: 'unpause', origin: 'local-cli' });
});

test('queries name what they read: a request, a Question, a Work, or the access of `doctor --authenticated`', () => {
  refuses([['request'], ['request', 'a b'], ['question', 'not-a-uuid'], ['show'], ['show', 'not-a-uuid'], ['doctor', '--authenticated', '--authenticated']]);
  assert.deepEqual(payload('request', 'scope-1'), { kind: 'request', request_id: 'scope-1' });
  assert.deepEqual(payload('question', work), { kind: 'question', question_id: work });
  assert.deepEqual(payload('doctor', '--authenticated'), { kind: 'access' });
  assert.equal(parse('doctor', '--authenticated')?.authenticated, true);
});

test('history, logs, list, show and usage accept only their own filters and pages', () => {
  refuses([
    ['history'],
    ['history', 'not-a-uuid'],
    ['history', work, '--limit', '0'],
    ['history', work, '--limit', '201'],
    ['history', work, '--role', 'judge'],
    ['history', work, '--cursor', '-1'],
    ['logs', work, '--read', 'not-a-uuid'],
    ['logs', work, '--offset', '3'],
    ['logs', work, '--read', work, '--role', 'builder'],
    ['usage', 'not-a-uuid'],
    ['history', work, '--read', work],
    ['usage', work, '--limit', '3'],
    ['logs', work, '--cursor', '1'],
    ['list', '--after', work],
    ['show', work, '--role', 'spec'],
  ]);
  assert.deepEqual(payload('history', work, '--execution', 'e-2', '--role', 'standards', '--cursor', '4', '--limit', '200'), {
    kind: 'history',
    work_id: work,
    execution: 'e-2',
    role: 'standards',
    cursor: 4,
    limit: 200,
  });
  assert.deepEqual(payload('logs', work, '--role', 'builder', '--after', plan, '--limit', '1'), {
    kind: 'logs',
    work_id: work,
    role: 'builder',
    after: plan,
    limit: 1,
  });
  assert.deepEqual(payload('logs', work, '--read', plan, '--offset', '10'), { kind: 'log', work_id: work, capture: plan, offset: 10 });
  assert.deepEqual(payload('list', '--limit', '1'), { kind: 'list', limit: 1 });
  assert.deepEqual(payload('show', work, '--cursor', '0'), { kind: 'show', work_id: work, cursor: 0 });
  assert.deepEqual(payload('usage', work), { kind: 'usage', work_id: work });
  assert.deepEqual(payload('usage', '--cursor', '2'), { kind: 'usage', cursor: 2 });
  assert.deepEqual(inspectionOptions('logs', ['--offset', '1'], true), { options: {}, rest: ['--offset', '1'] }, 'an offset only pages a --read');
  assert.deepEqual(inspectionOptions('logs', ['--read', plan, '--offset', '1', 'x'], true), { options: { read: plan, offset: 1 }, rest: ['x'] });
});

test('`setup`, `cleanup-images` and `web` keep their own flags', () => {
  refuses([
    ['setup', '--service'],
    ['setup', '--service-directory', '/srv/units'],
    ['web', '--root', '/x'],
    ['cleanup-images', 'not-an-image'],
    ['cleanup-images', '--yes', '--yes'],
  ]);
  assert.equal(parseCommand(['web'], false)?.command, 'web');
  assert.equal(parseCommand(['web', '--json'], false), null, 'web takes no flag but --root');
  const released = parseCommand(['setup', '--service', '--service-directory', '/srv/units'], true);
  assert.deepEqual([released?.service, released?.serviceDirectory], [true, '/srv/units']);
  assert.equal(parseCommand(['setup', '--service', '--service-directory', 'units'], true), null, 'an absolute directory');
  assert.equal(parseCommand(['setup', '--service', '--service-directory', '/srv/../units'], true), null, 'a canonical directory');
  const image = `factory-base-${'a'.repeat(32)}`;
  assert.deepEqual([parse('cleanup-images', image, '--yes')?.imageName, parse('cleanup-images', image, '--yes')?.imagesConfirmed], [image, true]);
  assert.deepEqual([parse('cleanup-images')?.imageName, parse('cleanup-images')?.imagesConfirmed], [undefined, false]);
});

test('the exit table: 0 view, 2 refused or not applied, 3 unavailable, 4 indeterminate', () => {
  const answer = (payload: object, kind = 'view') => exitCode({ kind, payload: payload as never });
  assert.equal(answer({ outcome: 'indeterminate' }, 'error'), 4);
  assert.equal(answer({ outcome: 'unavailable' }, 'error'), 3);
  assert.equal(answer({ code: 'OFFSET_OUT_OF_RANGE' }, 'error'), 2);
  assert.equal(answer({ kind: 'history' }), 0);
  assert.equal(answer({ kind: 'logs', listing: { state: 'unavailable' } }), 3);
  assert.equal(answer({ kind: 'logs', listing: { state: 'complete' } }), 0);
  assert.equal(answer({ kind: 'log', state: 'unknown' }), 3);
  for (const state of ['absent', 'expired', 'removed']) assert.equal(answer({ kind: 'log', state }), 2, state);
  assert.equal(answer({ kind: 'log', state: 'read' }), 0);
  for (const kind of ['refused', 'work-not-found', 'question-not-found']) assert.equal(answer({ kind }), 2, kind);
  assert.equal(answer({ kind: 'durable', outcome: 'not-applied' }, 'receipt'), 2);
  assert.equal(answer({ kind: 'durable', outcome: 'accepted' }, 'receipt'), 0);
  const ok = { tracker: { status: 'ok' }, repository: { status: 'ok' } };
  const access = (fields: object) => answer({ kind: 'access', results: [ok], dependencyResults: [{ status: 'ok' }], ...fields });
  assert.equal(access({}), 0);
  assert.equal(access({ jiraResults: [{ status: 'ok' }] }), 0);
  assert.equal(access({ results: [{ ...ok, tracker: { status: 'missing' } }] }), 3);
  assert.equal(access({ results: [{ ...ok, repository: null }] }), 3);
  assert.equal(access({ results: [[]] }), 3);
  assert.equal(access({ dependencyResults: undefined }), 3);
  assert.equal(access({ dependencyResults: [{ status: 'unverified' }] }), 3);
  assert.equal(access({ jiraResults: [{ status: 'permission-missing' }] }), 3);
  assert.equal(access({ jiraResults: 'ok' }), 3);
});

test('the exit of a `--yes` confirmation: 4 indeterminate, 2 error, refused or not applied, else 0', () => {
  const confirmation = (payload: object, kind = 'receipt') => confirmationExitCode({ kind, payload: payload as never });
  assert.equal(confirmation({ outcome: 'indeterminate' }, 'error'), 4);
  assert.equal(confirmation({ outcome: 'unavailable' }, 'error'), 2);
  assert.equal(confirmation({ outcome: 'not-applied' }), 2);
  assert.equal(confirmation({ kind: 'refused' }), 2);
  assert.equal(confirmation({ outcome: 'accepted' }), 0);
});

test('`upgrade` takes the full migration chain the storage contract declares, and one id more is invalid', () => {
  const chain = controlStorageCompatibility.migrations.join(',');
  for (const command of ['check', 'apply']) {
    assert.deepEqual(parseUpgradeCommand(['upgrade', command, '--migrate', chain]), {
      command,
      root: undefined,
      arguments: [command, '--migrate', chain],
    });
    assert.deepEqual(parseUpgradeCommand(['upgrade', command, '--root', '/srv/f', '--migrate', chain]), {
      command,
      root: '/srv/f',
      arguments: [command, '--migrate', chain],
    });
    assert.equal(parseUpgradeCommand(['upgrade', command, '--migrate', `${chain},factory-storage-next`]), null, 'one id more than the declared chain');
  }
  // The limit follows the contract, not a fixed number of ids: a chain of the declared length passes, one longer does not.
  const ids = (count: number) => Array.from({ length: count }, (_, index) => `factory-storage-${index}`).join(',');
  assert.ok(parseUpgradeCommand(['upgrade', 'check', '--migrate', ids(controlStorageCompatibility.migrations.length)]));
  assert.equal(parseUpgradeCommand(['upgrade', 'check', '--migrate', ids(controlStorageCompatibility.migrations.length + 1)]), null);
});

test('`upgrade` keeps its argument shape: each id [a-z0-9-]{1,64}, comma separated, only check and apply, exactly --migrate <value>', () => {
  const one = 'factory-storage-1-to-2';
  const valid = (args: string[]) => parseUpgradeCommand(['upgrade', ...args]) !== null;
  for (const command of ['status', 'resume', 'rollback']) assert.equal(valid([command, '--migrate', one]), false, command);
  assert.equal(valid(['check', '--migrate']), false);
  assert.equal(valid(['check', '--migrate', one, 'extra']), false);
  assert.equal(valid(['check', '--migrate', one, '--migrate', one]), false);
  assert.equal(valid(['check', '--migrate', `${one},`]), false);
  assert.equal(valid(['check', '--migrate', `,${one}`]), false);
  assert.equal(valid(['check', '--migrate', 'Factory-storage-1-to-2']), false);
  assert.equal(valid(['check', '--migrate', 'factory_storage_1_to_2']), false);
  assert.equal(valid(['check', '--migrate', `${one},${'a'.repeat(65)}`]), false);
  assert.equal(valid(['check', '--migrate', 'a'.repeat(64)]), true);
  assert.equal(valid(['check']), true);
  assert.equal(valid(['status']), true);
  assert.equal(valid(['apply', '--root', '/srv/f']), true);
  assert.equal(parseUpgradeCommand(['upgrade', '--root', '/srv/f', 'check']), null, 'the subcommand comes first');
  assert.equal(parseUpgradeCommand(['upgrade', 'status', '--root']), null, 'a --root without a directory');
  assert.equal(parseUpgradeCommand(['upgrade', 'unknown']), null);
  assert.equal(parseUpgradeCommand(['status']), null, 'another command is not upgrade');
});
