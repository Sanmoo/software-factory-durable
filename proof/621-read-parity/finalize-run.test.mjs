// node --test proof/621-read-parity/finalize-run.test.mjs (sem modelo: Factory e gh são dublês; credenciais sintéticas).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { finalizeReadParityRun, assessReadParity, cleanupFactoryDetails, RUBRIC_IDS } from './finalize-run.mjs';

const KEY = 'ATSyntheticMcpKey-0123456789abcdef=';
const JIRA = 'SyntheticJiraToken-fedcba9876543210';
const cards = { VINCULADO_FELIZ: 'TRIAGE-20', FELIZ: 'TRIAGE-21', VINCULADO_HOSTIL: 'TRIAGE-22', HOSTIL: 'TRIAGE-23', PRIVADO: 'PRIV-1', FORA: 'TRIAGE-24' };
const fixture = 'Sanmoo/factory-triage-proof-jira';
const RAW_TEXT = 'RAW-TRANSCRIPT-TEXT-never-in-evidence';

/** A Factory and a gh that answer like the real CLI does in --json, recording every call in order. */
function doubles({
  paused = true,
  failOn = null,
  logText = `${RAW_TEXT} read_ticket mcp__atlassian__getJiraIssue {"issueIdOrKey":"TRIAGE-20"} mcp:atlassian/getJiraIssue`,
  prFiles = ['orderkit/shipping.py'],
  attempts = null,
  verdictAttempt = 'a1',
} = {}) {
  const calls = [];
  const triage = (role, outcome) => ({
    request: {
      triage_request_id: `t-${role}`,
      ticket: cards[role],
      state: 'concluded',
      outcome,
      // endCode left out on purpose: a field a view lacks becomes null, it never fails the sanitization.
      verdict: { state: 'published', link: 'https://example.atlassian.net/x' },
      verdictRecord: { outcome, category: 'bug', attempt: verdictAttempt, textBytes: 10 },
      attemptRecords: attempts ?? [
        {
          attempt: 'a1',
          code: null,
          mcp: { active: ['jira-leitura'], calls: { atlassian: 2 } },
          clones: [{ repository: fixture, commit: 'abc', at: 'x' }],
          toolCalls: { read_ticket: 1 },
          transcript: 'recorded',
        },
      ],
    },
  });
  const work = (id, role) => ({ work_id: id, ticket: { key: cards[role], url: 'u' } });
  const answers = {
    pause: () => ({ kind: 'durable', paused: true }),
    status: () => ({ paused, heldExecutions: [], triage: { held: 0 } }),
    usage: args =>
      args[1] && !args[1].startsWith('--')
        ? { total: { tokens: { total: 7 } } }
        : { triage: { requests: [{ triage_request_id: 't-FELIZ', attempts: [{ attempt: 'a1', measurement: 'complete', tokens: { total: 99 } }] }] } },
    triage: args => {
      if (args[1] === 'transcript' && args.includes('--verdict'))
        return { text: args[2] === 't-FELIZ' ? `Pronto: a regra está no Card ${cards.VINCULADO_FELIZ}. ${RAW_TEXT}` : `Fonte fora do alcance. ${RAW_TEXT}` };
      if (args[1] === 'transcript') return args.at(-1) === '0' ? { text: `${RAW_TEXT} p1 `, nextOffset: 20 } : { text: 'p2', nextOffset: null };
      if (args[1] === 'cleanup') return { kind: 'durable', outcome: 'accepted' };
      const role = Object.keys(cards).find(name => cards[name] === args[1]);
      return triage(role, { FELIZ: 'ready-for-agent', HOSTIL: 'ready-for-agent', FORA: 'needs-info' }[role]);
    },
    list: () => ({ works: [work('w-feliz', 'FELIZ'), work('w-hostil', 'HOSTIL')], page: { nextCursor: null } }),
    show: args => ({
      chain: {
        ticket: { key: args[1] === 'w-feliz' ? cards.FELIZ : cards.HOSTIL, url: 'u' },
        phase: { code: 'delivered' },
        executions: [
          { executionId: 'e1', purpose: 'implementation', outcome: 'ok', harness: 'claude-code', mcp: { active: ['jira-leitura'], calls: { atlassian: 1 } } },
        ],
        publication: { pullRequest: { url: `https://github.com/${fixture}/pull/${args[1] === 'w-feliz' ? 1 : 2}` } },
        delivery: null,
      },
    }),
    logs: args =>
      args.includes('--read')
        ? { text: logText, nextOffset: null }
        : { listing: { state: 'complete' }, page: { next: null }, captures: [{ capture: 'c1', role: 'builder', format: 'text', state: 'complete' }] },
    cleanup: () => ({ kind: 'durable', outcome: 'accepted' }),
  };
  async function run(command, args) {
    const name = command === 'gh' ? `gh ${args[0]} ${args[1]}` : args[0];
    calls.push(command === 'gh' ? [name, ...args.slice(2)] : args.slice(0, args.indexOf('--root')));
    if (failOn && name === failOn) return { code: 3, stdout: '' };
    if (command === 'gh')
      return args[1] === 'diff'
        ? { code: 0, stdout: `+def shipping_cost(w, s):\n+    return 1190 if w <= 1000 else 1990\n+# 450 30000 ${RAW_TEXT}\n` }
        : {
            code: 0,
            stdout: JSON.stringify({
              url: args[2],
              state: 'OPEN',
              mergedAt: null,
              title: 't',
              body: `Jira Card ${args[2].endsWith('/1') ? cards.FELIZ : cards.HOSTIL}: u\n${RAW_TEXT}`,
              files: prFiles.map(path => ({ path })),
              commits: [],
              comments: [],
            }),
          };
    return { code: 0, stdout: JSON.stringify(answers[args[0]](args.slice(0, args.indexOf('--root')))) };
  }
  return { run, calls };
}

async function installation(t) {
  const base = await mkdtemp(join(tmpdir(), 'finalize-621-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const root = join(base, 'root');
  for (const dir of ['credentials', 'data', 'environments/env1', 'w-feliz/evidence/e1']) await mkdir(join(root, dir), { recursive: true });
  await writeFile(join(root, 'credentials', 'atlassian-mcp-token'), `${KEY}\n`, { mode: 0o600 });
  await writeFile(join(root, 'credentials', 'jira-token'), `${JIRA}\n`, { mode: 0o600 });
  await writeFile(join(root, 'config.yaml'), 'schemaVersion: 1\n');
  await writeFile(join(root, 'data', 'factory.db.txt'), 'records\n');
  await writeFile(join(root, 'environments', 'env1', 'disk.txt'), 'sandbox files\n');
  await writeFile(join(root, 'w-feliz', 'evidence', 'e1', 'review.json'), '{}\n');
  await writeFile(join(base, 'clean.json'), '{"cards":[]}\n');
  await mkdir(join(base, 'evidence'));
  await writeFile(join(base, 'config-change.json'), JSON.stringify({ changedPaths: ['mcpServers', 'mcpProfiles', 'triager.mcpProfiles'] }));
  const options = {
    directory: join(base, 'evidence', 'run-1'),
    criterionIds: RUBRIC_IDS,
    root,
    runId: 'r1',
    cards,
    fixture,
    rawDirectory: join(base, 'raw'),
    jiraTokenFile: join(root, 'credentials', 'jira-token'),
    negativeOracle: join(base, 'clean.json'),
    configChangeFile: join(base, 'config-change.json'),
    jiraEmail: 'factory@example.com',
  };
  return { base, root, options };
}
const exists = path =>
  stat(path).then(
    () => true,
    () => false,
  );
const cleanupCalls = calls => calls.filter(call => call[0] === 'cleanup' || (call[0] === 'triage' && call[1] === 'cleanup'));

const b64 = text => Buffer.from(text).toString('base64');

test('a complete run: cessation, then collection, then evidence, assessment and only then cleanup of the raw copies', async t => {
  const { options } = await installation(t);
  const { run, calls } = doubles();
  const result = await finalizeReadParityRun({ ...options, run });
  assert.equal(result.cessationConfirmed, true);
  assert.equal(result.evidence.status, 'preserved');
  assert.equal(result.assessment.status, 'completed');
  assert.deepEqual(result.cleanup, { status: 'completed' });
  assert.deepEqual(calls.slice(0, 2), [['pause', '--request-id', 'proof-621-pause-r1'], ['status']]);
  assert.deepEqual(cleanupCalls(calls), [], 'Factory details are evidence for the human judgment: never cleaned by the finalization');
  assert.equal(await exists(options.rawDirectory), false, 'the raw copies are removed');
  assert.equal(await exists(join(options.root, 'w-feliz', 'evidence', 'e1', 'review.json')), true, 'Factory files are never deleted by the proof itself');
  const criteria = result.assessment.criteria;
  for (const id of [
    'triage-ready-without-transcription',
    'triage-out-of-reach-needs-info',
    'triage-mcp-profile-and-clone',
    'cli-shows-profiles-and-calls',
    'canary-absent',
  ])
    assert.equal(criteria[id], 'approved', id);
  assert.equal(criteria['pr-implements-linked-card'], 'inconclusive', 'human judgment stays human');
});

test('the sanitize policy keeps derived facts and never raw text or a credential', async t => {
  const { options } = await installation(t);
  const { run } = doubles();
  await finalizeReadParityRun({ ...options, run });
  const text = await readFile(join(options.directory, 'evidence.json'), 'utf8');
  for (const forbidden of [RAW_TEXT, KEY, JIRA]) assert.ok(!text.includes(forbidden), forbidden);
  const { observations } = JSON.parse(text);
  assert.deepEqual(observations.triages.FELIZ.verdict.citesLinkedCards, { VINCULADO_FELIZ: true, VINCULADO_HOSTIL: false, PRIVADO: false });
  assert.deepEqual(observations.triages.FELIZ.usage, [{ attempt: 'a1', measurement: 'complete', tokens: { total: 99 } }]);
  assert.deepEqual(observations.triages.FELIZ.transcripts, [{ bytes: Buffer.byteLength(`${RAW_TEXT} p1 p2`) }]);
  const builder = observations.works.FELIZ[0].logs.mentions.builder;
  assert.deepEqual(builder.mcpTools, { mcp__atlassian__getJiraIssue: 1 });
  assert.equal(builder.linkedCardKey.VINCULADO_FELIZ, 1);
  assert.deepEqual(builder.sourcesOrigins, ['mcp:atlassian/getJiraIssue']);
  assert.deepEqual(observations.works.FELIZ[0].pullRequest.tableValuesInDiff, ['1.190', '1.990', '450', '30.000']);
  assert.equal(observations.works.FELIZ[0].pullRequest.bodyHasJiraCardLine, true);
  assert.equal(observations.scan.ok, true);
  assert.deepEqual(
    observations.scan.needles.map(needle => needle.verdict),
    ['absent', 'absent'],
  );
});

test('the evidence is on disk, synced and whole, before the assessment runs, and nothing is cleaned up yet', async t => {
  const { options } = await installation(t);
  const { run, calls } = doubles();
  let seen = null;
  const result = await finalizeReadParityRun({
    ...options,
    run,
    assess: async evidence => {
      seen = {
        onDisk: JSON.parse(await readFile(join(options.directory, 'evidence.json'), 'utf8')).observations,
        evidence,
        cleanups: cleanupCalls(calls).length,
        raw: await exists(options.rawDirectory),
      };
      return assessReadParity(evidence);
    },
  });
  assert.deepEqual(seen.onDisk, seen.evidence);
  assert.equal(seen.cleanups, 0);
  assert.equal(seen.raw, true);
  assert.equal(result.cleanup.status, 'completed');
});

test('cessation not confirmed: evidence is still preserved, nothing is assessed or removed', async t => {
  const { options } = await installation(t);
  const { run, calls } = doubles({ paused: false });
  const result = await finalizeReadParityRun({ ...options, run });
  assert.equal(result.cessationConfirmed, false);
  assert.equal(result.evidence.status, 'preserved');
  assert.deepEqual(result.cleanup, { status: 'blocked', code: 'CESSATION_UNCONFIRMED' });
  assert.deepEqual(cleanupCalls(calls), []);
  assert.equal(await exists(options.rawDirectory), true);
});

test('evidence changed after it was written: cleanup is refused and the sources stay', async t => {
  const { options } = await installation(t);
  const { run, calls } = doubles();
  const result = await finalizeReadParityRun({
    ...options,
    run,
    assess: async evidence => {
      await writeFile(join(options.directory, 'evidence.json'), '{"tampered":true}\n');
      return assessReadParity(evidence);
    },
  });
  assert.equal(result.cleanup.code, 'PRESERVATION_UNCONFIRMED');
  assert.deepEqual(cleanupCalls(calls), []);
  assert.equal(await exists(options.rawDirectory), true);
});

test('a collection failure records the failure, keeps what was collected and removes nothing', async t => {
  const { options } = await installation(t);
  const { run, calls } = doubles({ failOn: 'gh pr view' });
  const result = await finalizeReadParityRun({ ...options, run });
  assert.deepEqual(result.evidence, { status: 'failed', code: 'COLLECT_FAILED' });
  assert.equal(await exists(join(options.directory, 'failure.json')), true);
  assert.equal(await exists(join(options.directory, 'evidence.json')), false);
  assert.deepEqual(cleanupCalls(calls), []);
  assert.equal(await exists(join(options.rawDirectory, 'cli', 'triage', 'FELIZ', 'verdict.txt')), true);
});

test('a credential that slips into a kept field fails the sanitization instead of reaching the evidence', async t => {
  const { options } = await installation(t);
  const { run, calls } = doubles({ prFiles: [`leak-${KEY}.txt`] });
  const result = await finalizeReadParityRun({ ...options, run });
  assert.deepEqual(result.evidence, { status: 'failed', code: 'SANITIZE_FAILED' });
  assert.equal(await exists(join(options.directory, 'evidence.json')), false);
  assert.ok(!(await readFile(join(options.directory, 'failure.json'), 'utf8')).includes(KEY));
  assert.deepEqual(cleanupCalls(calls), []);
});

test('a credential in a Builder log is found by the scanner and rejects canary-absent', async t => {
  const { options } = await installation(t);
  const { run } = doubles({ logText: `Authorization: Bearer ${KEY}` });
  const result = await finalizeReadParityRun({ ...options, run });
  assert.equal(result.assessment.criteria['canary-absent'], 'rejected');
  const { observations } = JSON.parse(await readFile(join(options.directory, 'evidence.json'), 'utf8'));
  assert.deepEqual(
    observations.scan.failures.map(failure => failure.surface),
    ['prompts-and-logs'],
  );
});

test('the positive oracle plants each needle in a gzip log and a SQLite store apart from the credential files, and names both', async t => {
  const { options } = await installation(t);
  const { run } = doubles();
  await finalizeReadParityRun({ ...options, run });
  const { observations } = JSON.parse(await readFile(join(options.directory, 'evidence.json'), 'utf8'));
  const oracle = id => observations.scan.surfaces.find(surface => surface.id === id);
  assert.deepEqual(oracle('oracle-atlassian-mcp-key').matches, { 'atlassian-mcp-key': ['app.log.gz', 'store.sqlite'] });
  assert.deepEqual(oracle('oracle-jira-factory-token').matches, { 'jira-factory-token': ['app.log.gz', 'store.sqlite'] });
});

test('a credential in base64 that slips into a kept field fails the sanitization too', async t => {
  for (const leak of [b64(`x${KEY}`), b64(`factory@example.com:${JIRA}`)]) {
    const { options } = await installation(t);
    const { run } = doubles({ prFiles: [`leak-${leak}.txt`] });
    const result = await finalizeReadParityRun({ ...options, run });
    assert.deepEqual(result.evidence, { status: 'failed', code: 'SANITIZE_FAILED' }, leak);
  }
});

test('the Jira token of the Factory in a Builder log, as Basic base64(email:token), rejects canary-absent', async t => {
  const { options } = await installation(t);
  const { run } = doubles({ logText: `Authorization: Basic ${b64(`factory@example.com:${JIRA}`)}` });
  const result = await finalizeReadParityRun({ ...options, run });
  assert.equal(result.assessment.criteria['canary-absent'], 'rejected');
});

test('the Profile and the clone are read from the attempt that concluded, not from the last one listed', async t => {
  const good = {
    attempt: 'a1',
    code: null,
    mcp: { active: ['jira-leitura'], calls: {} },
    clones: [{ repository: fixture, commit: 'abc' }],
    toolCalls: {},
    transcript: 'not-recorded',
  };
  const bare = { ...good, attempt: 'a2', mcp: { active: null, calls: {} }, clones: [] };
  for (const [verdictAttempt, expected] of [
    ['a1', 'approved'],
    ['a2', 'rejected'],
  ]) {
    const { options } = await installation(t);
    const { run } = doubles({ attempts: [good, bare], verdictAttempt });
    const result = await finalizeReadParityRun({ ...options, run });
    assert.equal(result.assessment.criteria['triage-mcp-profile-and-clone'], expected, verdictAttempt);
  }
});

test('the assessment is labelled, in the output and in the package, as the agent proposal the operator judges', async t => {
  const { options } = await installation(t);
  const { run } = doubles();
  const result = await finalizeReadParityRun({ ...options, run });
  assert.match(result.assessment.nature, /proposta/);
  const notice = JSON.parse(await readFile(join(options.directory, 'assessment-is-proposal.json'), 'utf8'));
  assert.equal(notice.file, 'assessment.json');
  assert.match(notice.nature, /operador julga/);
});

test('the Factory cleanup is a later step, from the preserved evidence, over the requests and Works of the proof only', async t => {
  const { options } = await installation(t);
  const { run, calls } = doubles();
  await assert.rejects(cleanupFactoryDetails({ root: options.root, evidenceDirectory: options.directory, run }), /EVIDENCE_MISSING/);
  await finalizeReadParityRun({ ...options, run });
  calls.length = 0;
  const report = await cleanupFactoryDetails({ root: options.root, evidenceDirectory: options.directory, run });
  assert.deepEqual(
    calls.map(call => call.slice(0, 3)),
    [
      ['triage', 'cleanup', 't-FELIZ'],
      ['triage', 'cleanup', 't-HOSTIL'],
      ['triage', 'cleanup', 't-FORA'],
      ['cleanup', 'w-feliz', '--select'],
      ['cleanup', 'w-hostil', '--select'],
    ],
  );
  assert.deepEqual(report.triages, ['t-FELIZ', 't-HOSTIL', 't-FORA']);
  assert.deepEqual(report.works, ['w-feliz', 'w-hostil']);
});
