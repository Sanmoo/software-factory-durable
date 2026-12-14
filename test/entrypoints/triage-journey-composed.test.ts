import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { readConfiguration } from '../../src/entrypoints/configuration.js';
import { composeProductionAccess, composeProductionExecution, composeProductionTriage } from '../../src/entrypoints/controller/composition.js';
import { productionProfile } from '../../src/entrypoints/release.js';
import { createGitHubAccess, type GitHubAccess } from '../../src/platform/github/index.js';
import type { AccessDependencies, AdapterExecutionPorts, ListView, ShowView, TriagePorts, TriageRequest, WorkView } from '../../src/control/index.js';
import { githubDoubles, type Remote } from '../control/doubles.js';
import { app, executionDoubles, facts, ownPull, type Activation, type Script } from '../control/publication-doubles.js';
import { call, firstPrompt, toolResults, triageWorld, type ModelTurn } from '../control/triage-investigation-fixture.js';
import { untilHolds } from '../runner/budget.js';
import { anthropicApi } from '../workers/anthropic-api.fixture.js';
import { modelId } from '../workers/claude-code-guest.fixture.js';
import { builderGh, githubWorld, issue } from './github-world-fixture.js';
import { jiraHttpServer, jiraHttpWorld, jiraOrigin, type HttpCard } from './jira-http-world.js';
import { writeMigratedConfiguration } from './configuration.fixture.js';

// The journey of one Ticket from `needs-triage` to its admitted Work, one case per origin, with
// the Control restarted between the publication of the Verdict and the discovery of the admission label.
//
// What runs: `config.yaml` schema 3 read by `readConfiguration`, then the PRODUCTION access composition (`composeProductionAccess`) over
// the gh world (GitHub case: real adapters, issuer and `gh` transport) or over the Jira HTTP world served on a local port (Jira case:
// the production transport, its raw exchange sent to 127.0.0.1); real Control, Pi Durable and SQLite; the real Triager agent and session
// under a scripted model provider: on the Pi in the GitHub case, on the Claude Code Harness (the pinned binary against the Anthropic API
// scripted on loopback) in the Jira case. The Triage ports take their numbers (limits, time, capacity, attempts) from `composeProductionTriage`.
//
// What is substituted, and therefore NOT proven here: the Investigation Environment is the in-process one (the real unit is the subject
// of triager-agent.test.ts), the Triager's Pi profile is the fixture key profile, never the production OAuth one, the candidate is
// cloned from a local upstream, and the Builder, the reviewers and the Sandbox are scripted doubles. In the Jira case the GitHub side of
// the destination repository is `githubDoubles`. No model, credential, tenant or VM is real.
const model = `{provider: ${productionProfile.model.providerId}, model: ${productionProfile.model.modelId}}`;
const claudeCode = `{provider: anthropic, model: ${modelId}, harness: claude-code, credentialFile: credentials/claude-code.json}`;
const head = (triager: string) => `schemaVersion: 4
models:
  builder: ${model}
  standards: ${model}
  spec: ${model}
  triager: ${triager}
githubApp: {appId: 1, privateKeyFile: credentials/app.pem}
sandboxes:
  - {adapter: lambda, concurrency: 1, schemaVersion: 1, awsProfile: factory-test-no-such-profile, installation: acme}
repositories:
  - {repository: acme/project, base: main, installationId: 2, workflows: false, label: ready-for-agent}
`;
const githubYaml = `${head(model)}ticketSources:
  - {tracker: github, repository: acme/project, discover: true, triage: {}}
`;
const jiraYaml = `${head(claudeCode)}ticketSources:
  - tracker: jira
    discover: true
    siteId: site-A
    url: ${jiraOrigin}
    email: fabrica@example.org
    tokenFile: credentials/jira-token
    projectId: '10010'
    label: factory-ready
    triage: {}
    routes:
      - {componentId: '10022', repository: acme/project}
`;

/** Only in the Triager's session (a tool result of its investigation): raw evidence, which the Verdict does not transcribe. */
const rawEvidence = 'RAW-EVIDENCE-7f3a91';
const verdictText = [
  'Observed: `total` in cart.js sums the prices and never subtracts the coupon.',
  'Inferred: the discount is lost in the cart total, not in the checkout.',
  'Brief: subtract the coupon value in `total` and cover it with a test of a cart with one coupon.',
].join('\n');
/** The investigation: one command in the environment (its output is the raw evidence), then the Verdict. */
const investigation = (verdict: object): ModelTurn[] => [
  () => call('bash', { command: `echo ${rawEvidence}` }),
  body => {
    assert.ok(
      toolResults(body).some(result => result.includes(rawEvidence)),
      'the command ran in the Investigation Environment',
    );
    return call('concluir_triagem', verdict);
  },
];
const sha = 'd'.repeat(40);
type World = Awaited<ReturnType<typeof triageWorld>>;

async function effectiveOf(root: string, yaml: string) {
  await writeMigratedConfiguration(root, yaml);
  const { configuration } = await readConfiguration(root, { triageHost: async () => [] });
  assert.equal(configuration.valid, true, JSON.stringify(configuration));
  if (!configuration.valid) throw new Error('unreachable');
  assert.deepEqual(configuration.effective.triage, { status: 'on' });
  return configuration.effective;
}
/** What the production composition decides of the Triage ports; the environment, the Triager and the clones stay the fixture's. */
async function productionTriageNumbers(input: Parameters<typeof composeProductionTriage>[0]): Promise<Partial<TriagePorts>> {
  const composed = await composeProductionTriage(input);
  assert.equal(composed.status, 'composed');
  if (composed.status !== 'composed') throw new Error('unreachable');
  const { release, limits, investigationMinutes, capacity, attempts } = composed.ports;
  return { release, limits, investigationMinutes, capacity, attempts };
}

const works = async (w: World) => ((await w.control().inspect({ kind: 'list' })) as ListView).works as WorkView[];
const shown = async (w: World, work: WorkView) => (await w.control().inspect({ kind: 'show', work_id: work.work_id })) as Extract<ShowView, { kind: 'work' }>;
/** Polls until the condition holds; bounded by the runner budget, never by a count. */
const settle = (w: World, label: string, predicate: () => Promise<boolean>) =>
  untilHolds(
    label,
    async () => {
      if (await predicate()) return true;
      await w.poll();
      return false;
    },
    5,
  );
/** The request once its Verdict is published, with the Control asleep right after that pass: no polling cycle ran since. */
async function published(w: World): Promise<TriageRequest> {
  await settle(w, 'the Verdict published', async () => ['concluded', 'abandoned', 'failed'].includes((await w.requests())[0]?.state ?? ''));
  const [request] = await w.requests();
  assert.deepEqual([request!.state, request!.end?.code], ['concluded', 'VERDICT_PUBLISHED'], JSON.stringify(request));
  assert.deepEqual(
    request!.intended!.map(effect => effect.status),
    request!.intended!.map(() => 'confirmed'),
  );
  return request!;
}
/** Every text of `value` without the comment published on the Ticket (the one thing of the Triage the tracker carries on). */
const withoutPublished = (value: unknown, comment: string) => {
  const lines = comment.split('\n').filter(line => line.trim());
  return JSON.stringify(value, (_key, item: unknown) =>
    typeof item === 'string' ? lines.reduce((text, line) => text.split(line).join(''), item.replace(/\r\n?/g, '\n')) : item,
  );
};
/** Nothing of the Triage request beyond the published comment: no identity, attempt, Verdict record, raw evidence or mention. */
function assertNoTriageTrace(subject: string, value: unknown, request: TriageRequest, comment: string) {
  const whole = JSON.stringify(value);
  const forbidden = [rawEvidence, request.verdict!.textSha256, ...request.attempts!.map(attempt => attempt.attempt)];
  for (const item of forbidden) assert.ok(!whole.includes(item), `${subject} carries ${item}`);
  const rest = withoutPublished(value, comment);
  assert.ok(!rest.includes(request.triage_request_id), `${subject} carries the request identity outside the published comment`);
  // ("verdict" alone is not searched: the reviewers' own prompt names their JSON verdict.)
  const mention = /triag|needs-info|ready-for-human|wontfix/i.exec(rest);
  assert.equal(
    mention && rest.slice(Math.max(0, mention.index - 200), mention.index + 200),
    null,
    `${subject} mentions the Triage outside the published comment`,
  );
}
const activations = (execution: ReturnType<typeof executionDoubles>) =>
  execution.calls.filter(item => item.kind === 'activate').map(item => item.detail as Activation);

test('GitHub: a needs-triage issue is investigated, its Verdict published, and after a restart of the Control ONE Work is born by the discovery of the admission label, with nothing of the request beyond the published comment', async t => {
  const human = { id: 9, login: 'human', type: 'User' };
  const tip = 'b'.repeat(40);
  /** Stops the Control of the Triage world this case starts; it does nothing until that world exists. */
  let stopTriage = async () => {};
  // `after` hooks run in the order they were added, so this one runs before every hook of the GitHub world below: the Control ends its
  // execution `clean` while the world still serves it — the draft directories under its `run/`, its socket — on the case that passes and
  // on the one an assertion fails. The Triage world's own hook stops a Control the case left running, and after this one it finds it stopped.
  t.after(() => stopTriage());
  const world = await githubWorld(t, {
    issues: [
      issue(7, {
        title: 'Total errado no carrinho',
        body: 'O total ignora o desconto do cupom.',
        labels: [{ id: 56, name: 'needs-triage' }],
        timeline: [
          { id: 11, event: 'labeled', label: { name: 'needs-triage' }, created_at: '2026-11-20T10:00:11Z', actor: human, performed_via_github_app: null },
        ],
      }),
    ],
    comments: [{ id: 501, issue: 7, body: 'Acontece desde a versão 3.', user: { id: 12, login: 'maria', type: 'User' }, author_association: 'MEMBER' }],
    pulls: [],
    refs: {},
    rulesets: { 1: { enforcement: 'active', current_user_can_bypass: 'never' } },
    checks: {
      branches: { main: { sha: tip, protected: true, protection: { enabled: false, required_status_checks: { enforcement_level: 'off', contexts: [] } } } },
      rules: { main: [{ type: 'pull_request', ruleset_id: 1, ruleset_source_type: 'Repository', ruleset_source: 'acme/project' }] },
      checkRuns: { [sha]: [] },
      statuses: { [sha]: [] },
      compare: { [`${tip}...${sha}`]: { status: 'ahead', ahead_by: 1, behind_by: 0 } },
    },
  });
  const effective = await effectiveOf(world.root, githubYaml);
  const github = createGitHubAccess({ root: world.root, executable: world.executable, appId: 1, privateKeyFile: 'credentials/app.pem' });
  const composed = await composeProductionExecution({
    root: world.root,
    effective,
    github,
  });
  assert.equal(composed.status, 'composed');
  if (composed.status !== 'composed') return;
  /** The Builder publishes with ITS grant through the world's gh: its branch at the verified commit, then one draft PR closing the issue. */
  const publish = async (_remote: Remote, activation: Activation) => {
    const { workId, branch, head } = facts(activation.prompt);
    const body = [
      `<!-- software-factory:work:${workId} -->`,
      '## Summary',
      'Subtracts the coupon. Closes #7',
      '## Validation',
      'Gate t1 passed.',
      '## Risk',
      'Low: one total.',
    ].join('\n');
    assert.equal(await builderGh(world.executable, activation.token, '/repos/acme/project/git/refs', { ref: `refs/heads/${branch}`, sha: head }), 201);
    assert.equal(
      await builderGh(world.executable, activation.token, '/repos/acme/project/pulls', {
        title: 'Coupon in the total',
        head: branch,
        base: 'main',
        body,
        draft: true,
      }),
      201,
    );
  };
  const scripts: Script[] = [
    { kind: 'implement', head: sha },
    { kind: 'publish', publish, end: 'success' },
  ];
  const builders = executionDoubles({ issues: [], pulls: {} }, scripts);
  // The guest is clean at the verified commit; the preservation gate reads the Work branch of the world's GitHub.
  const tipOf = async (branch: string) => {
    let tip: string | undefined;
    await world.update(current => void (tip = current.refs?.[branch]));
    return tip;
  };
  const sandbox = {
    ...builders.sandbox,
    preservationGate: async ({ branch }: { branch: string }) => {
      const tip = await tipOf(branch);
      return {
        status: 'observed' as const,
        head: sha,
        branch,
        modified: 0,
        untracked: 0,
        stashes: 0,
        remote: tip ? { state: 'present' as const, sha: tip } : { state: 'absent' as const },
      };
    },
  };
  // Substituted in the execution: the Sandbox lifecycle and the agents. Credentials, policies and capacity stay the production composition's.
  const execution: AdapterExecutionPorts = {
    ...composed.ports,
    sandboxes: composed.ports.sandboxes.map(item => ({ ...item, sandbox })),
    workers: builders.ports.workers,
  };
  const w = await triageWorld(t, {
    sources: [],
    script: investigation({ outcome: 'ready-for-agent', category: 'bug', text: verdictText }),
    ports: await productionTriageNumbers({ root: world.root, release: 'release-under-test', effective, github }),
    execution,
    access: () => composeProductionAccess({ root: world.root, github, effective }),
  });
  stopTriage = () => w.stop();
  const state = async () => {
    let snapshot!: Parameters<Parameters<typeof world.update>[0]>[0];
    await world.update(current => void (snapshot = structuredClone(current)));
    return snapshot;
  };

  await w.start();
  const request = await published(w);
  // The Triager got the Ticket through the production adapters: text, every comment with its author's association.
  const triagerPrompt = firstPrompt(w.bodies[0]!);
  assert.match(triagerPrompt, /Title: Total errado no carrinho/);
  assert.match(triagerPrompt, /by @maria \(association with the origin: MEMBER\)/);
  // The publication wrote on the issue, as the App, and nothing else: one comment, the admission label, the withdrawal of needs-triage.
  const [, verdictComment] = (await state()).comments!;
  assert.deepEqual(
    (await world.trace())
      .filter(entry => entry.method !== 'GET' && !entry.endpoint.includes('access_tokens') && entry.endpoint !== '/installation/token')
      .map(entry => `${entry.method} ${entry.endpoint}`),
    ['POST /repos/acme/project/issues/7/comments', 'POST /repos/acme/project/issues/7/labels', 'DELETE /repos/acme/project/issues/7/labels/needs-triage'],
  );
  // The publication created no Work: the label is on the issue and no polling cycle ran since.
  assert.deepEqual(await works(w), [], 'no Work is born of the publication');
  assert.deepEqual(activations(builders), []);

  // Restart between the publication and the discovery: a new Control on the same storage, composed anew.
  await w.stop();
  await w.start();
  const admitted = await works(w);
  assert.equal(admitted.length, 1, 'the first polling cycle of the new Control admits the Ticket');
  const [work] = admitted;
  assert.deepEqual([work!.ticket.tracker, work!.ticket.tracker === 'github' && work!.ticket.number], ['github', 7]);
  assert.equal(work!.authorization.source, 'github-rest');
  if (work!.authorization.source !== 'github-rest') return;
  assert.deepEqual(
    [work!.authorization.state, work!.authorization.basis.label.name, work!.authorization.basis.issueState],
    ['authorized', 'ready-for-agent', 'open'],
    'born by the normal discovery of the admission label',
  );

  // The reviews end in the publication request; linking the Builder's PR is the subject of journey-composed.
  await settle(w, 'the publication requested', async () => activations(builders).some(activation => activation.phaseId === 'builder-publication'));
  await w.poll();
  await w.poll();
  const final = await works(w);
  assert.equal(final.length, 1, 'one Work only');
  assert.deepEqual([(await w.requests()).length, (await w.requests())[0]!.state], [1, 'concluded'], 'no second request, the first stays concluded');
  assert.equal(w.bodies.length, 2, 'the model of the Triager was called for the investigation only');

  // The Builder's first Ticket carries the published Verdict through the comment delivery, with the person's comment before it; its prompt
  // carries the reference and summary of the issue.
  const [first, ...later] = activations(builders);
  assert.equal(first!.phaseId, 'builder-initial');
  assert.ok(first!.prompt.includes('Ticket: GitHub issue acme/project#7 https://github.com/acme/project/issues/7.'));
  const ticket = first!.ticket!;
  assert.ok(ticket.includes("Comments of the issue (only the Factory's own and those of authors with write access"));
  assert.ok(ticket.includes('**Triage Verdict, generated by AI.**'));
  assert.ok(ticket.indexOf('Acontece desde a versão 3.') < ticket.indexOf(verdictText));
  assert.match(ticket, /FACTORY/);
  assert.ok(later.some(activation => activation.phaseId === 'builder-publication'));

  // Nothing of the request beyond what is published on the Ticket: the Builder, the reviewers and the Work. (The PR body is the
  // Builder's own text.)
  const comment = verdictComment!.body!;
  assertNoTriageTrace('what the Builder and the reviewers received', builders.calls, request, comment);
  assertNoTriageTrace('the Work', [final[0], await shown(w, final[0]!)], request, comment);
});

/** The composed access without its GitHub consumption, which belongs to the boundary that is never reached. */
const withoutConsumption = ({ github: _consumption, ...access }: AccessDependencies): AccessDependencies => access;

/** The GitHub boundary of the Jira case: never reached (the GitHub contracts of the destination are doubled), every call recorded. */
function unreachableGitHub() {
  const calls: string[] = [];
  const github = new Proxy({ appId: 1 } as unknown as GitHubAccess, {
    get(_target, property) {
      if (property === 'appId') return 1;
      if (property === 'then') return undefined;
      return async () => {
        calls.push(String(property));
        throw new Error('GITHUB_BOUNDARY_NOT_USED');
      };
    },
  });
  return { calls, github };
}

/** The world of the Jira case, not started: the site with one Card to triage, the production access over it, the Triager on Claude Code and the Builder. */
async function cardJourney(t: Parameters<typeof triageWorld>[0]) {
  const root = await mkdtemp(join(tmpdir(), 'factory-triage-journey-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'credentials'), { mode: 0o700 });
  await writeFile(join(root, 'credentials', 'jira-token'), 'synthetic-jira-token\n', { mode: 0o600 });
  // The installation holds the credential file the Factory definition cites; the Triager reads its own copy under its root.
  await writeFile(join(root, 'credentials', 'claude-code.json'), '{}\n', { mode: 0o600 });
  const effective = await effectiveOf(root, jiraYaml);
  // The Card as a person left it: no component, `needs-triage` applied by a person (its changelog says so), one comment.
  const card: HttpCard = { id: '81042', key: 'PAG-42', projectId: '10010', labels: [], components: [], summary: 'Total errado no carrinho' };
  card.description = 'O total ignora o desconto do cupom.';
  const jira = jiraHttpWorld([card]);
  jira.edit(card, { labels: [{ add: 'needs-triage' }] });
  jira.write('81042', 'Acontece desde a versão 3.', 'acc-person');
  const server = await jiraHttpServer(jira);
  t.after(() => server.close());
  const boundary = unreachableGitHub();
  const remote: Remote = { issues: [], pulls: {} };
  const destination = githubDoubles(remote);
  const cardUrl = `${jiraOrigin}/browse/PAG-42`;
  /** The Builder of the Card's Work publishes its own PR from its own branch, with the Card reference. */
  const publish = (_remote: Remote, activation: Activation) => {
    const { workId, branch, head } = facts(activation.prompt);
    (remote.refs ??= {})[branch] = head;
    const body = [
      `<!-- software-factory:work:${workId} -->`,
      '## Summary',
      'Subtracts the coupon.',
      `Jira Card PAG-42: ${cardUrl}`,
      '## Validation',
      'Gate t1 passed.',
      '## Risk',
      'Low: one total.',
    ];
    remote.pulls[0] = [ownPull(workId, branch, head, { association: ['known-branch'], body: body.join('\n') })];
  };
  const scripts: Script[] = [
    { kind: 'implement', head: sha },
    { kind: 'publish', publish, end: 'success' },
  ];
  const builders = executionDoubles(remote, scripts);
  const api = await anthropicApi([
    { toolUse: { name: 'mcp__factory__bash', input: { command: `echo ${rawEvidence}` } } },
    { toolUse: { name: 'mcp__factory__concluir_triagem', input: { outcome: 'ready-for-agent', category: 'bug', text: verdictText, component: '10022' } } },
  ]);
  t.after(() => api.close());
  const w = await triageWorld(t, {
    sources: [],
    script: [],
    credentials: { 'claude-code.json': JSON.stringify({ type: 'api-key', value: api.apiKey, createdAt: new Date().toISOString() }) },
    // The profile the production composition gives this entry, pointed at the scripted API.
    profile: triagerRoot => ({
      harness: 'claude-code',
      systemPrompt: productionProfile.prompts.triager,
      providerId: 'anthropic',
      modelId: effective.models.triager.model,
      thinkingLevel: productionProfile.model.thinkingLevel.default,
      credentialFile: join(triagerRoot, 'credentials', 'claude-code.json'),
      baseUrl: api.baseUrl,
    }),
    ports: await productionTriageNumbers({ root, release: 'release-under-test', effective, github: boundary.github }),
    execution: builders.ports,
    access: (): AccessDependencies => ({
      // The GitHub consumption is the boundary's too: it is never measured here.
      ...withoutConsumption(composeProductionAccess({ root, github: boundary.github, effective, jira: { send: server.send } })),
      tracker: { ...destination.tracker, checkAccess: async () => ({ status: 'ok' }) as never },
      repository: { ...destination.repository, checkAccess: async () => ({ status: 'ok' }) as never },
      factoryApp: async () => app,
    }),
  });
  const writes = () => jira.requests().filter(request => !request.startsWith('GET ') && request !== 'POST /rest/api/3/search/jql');

  return {
    w,
    api,
    jira,
    remote,
    builders,
    boundary,
    writes,
  };
}

test('Jira, the Triager on Claude Code: a needs-triage Card is investigated, its Verdict and route published in one comment and one edit, and after a restart of the Control ONE Work is born by the discovery of the admission label, with nothing of the request beyond the published comment', async t => {
  const { w, api, jira, remote, builders, boundary, writes } = await cardJourney(t);

  await w.start();
  const request = await published(w);
  const [first, second] = api.messages();
  const triagerPrompt = JSON.stringify(first!.messages[0]);
  assert.match(triagerPrompt, /Total errado no carrinho/);
  assert.match(triagerPrompt, /Acontece desde a versão 3\./);
  assert.match(JSON.stringify(second!.messages.at(-1)), new RegExp(rawEvidence), 'the command ran in the Investigation Environment');
  // The publication wrote on the Card, as the configured account: one comment, then ONE edit with the label change and the component.
  assert.deepEqual(writes(), ['POST /rest/api/3/issue/81042/comment', 'PUT /rest/api/3/issue/81042']);
  assert.deepEqual(jira.unexpected, []);
  const comment = jira.comments['81042']![1]!.text;
  assert.deepEqual(await works(w), [], 'no Work is born of the publication');
  assert.deepEqual(activations(builders), []);

  // Restart between the publication and the discovery: a new Control on the same storage, composed anew over the same site.
  await w.stop();
  await w.start();
  const admitted = await works(w);
  assert.equal(admitted.length, 1, 'the first polling cycle of the new Control admits the Card');
  const [work] = admitted;
  assert.deepEqual(
    [work!.ticket.tracker, work!.ticket.tracker === 'jira' && work!.ticket.key, work!.repository.repository],
    ['jira', 'PAG-42', 'acme/project'],
  );
  assert.equal(work!.authorization.source, 'jira-rest');
  if (work!.authorization.source !== 'jira-rest') return;
  assert.deepEqual(
    [work!.authorization.state, work!.authorization.basis.label.name, work!.authorization.basis.route],
    ['authorized', 'factory-ready', { componentIds: ['10022'], repository: 'acme/project' }],
    'born by the normal discovery of the admission label, routed by the component the publication wrote',
  );

  // The reviews end in the publication request; linking the Builder's PR is the subject of journey-composed.
  await settle(w, 'the publication requested', async () => activations(builders).some(activation => activation.phaseId === 'builder-publication'));
  await w.poll();
  await w.poll();
  const final = await works(w);
  assert.equal(final.length, 1, 'one Work only');
  assert.deepEqual([(await w.requests()).length, (await w.requests())[0]!.state], [1, 'concluded'], 'no second request, the first stays concluded');
  assert.equal(api.messages().length, 2, 'the model of the Triager was called for the investigation only');
  assert.deepEqual(w.bodies, [], 'no request of the Pi');
  // Any other comment is the Factory's own Question about the publication, which these doubles leave undecided.
  const asked = jira.comments['81042']!.filter(item => /The Software Factory needs an answer/.test(item.text)).length;
  // The one Work's Claim on the Card (#444).
  const claimed = jira.comments['81042']!.filter(item => item.text.startsWith('[Software Factory · Reivindicação ')).length;
  assert.equal(claimed, 1, 'the Work claims the Card once');
  assert.deepEqual(
    writes().filter(item => !/\/remotelink$/.test(item)),
    ['POST /rest/api/3/issue/81042/comment', 'PUT /rest/api/3/issue/81042', ...Array<string>(asked + claimed).fill('POST /rest/api/3/issue/81042/comment')],
    'the Card is never edited again, and no second Triage comment is written',
  );
  assert.deepEqual(jira.unexpected, []);
  assert.deepEqual(boundary.calls, []);

  // The Builder's first Ticket carries the published Verdict among the comments of the Card, with the person's comment before it; its
  // prompt carries the reference and summary of the Card.
  const [initial, ...later] = activations(builders);
  assert.equal(initial!.phaseId, 'builder-initial');
  assert.ok(initial!.prompt.includes('Ticket: Jira Card PAG-42 https://equipe.atlassian.net/browse/PAG-42.'));
  const ticket = initial!.ticket!;
  assert.match(ticket, /Comments of the Card/);
  assert.ok(ticket.includes('Triage Verdict, generated by AI.'), 'the published Verdict reaches the Builder as the Card shows it');
  assert.ok(!ticket.includes('**Triage Verdict'), 'the Markdown of the Verdict is converted on the Card, never read back literally');
  assert.ok(ticket.indexOf('Acontece desde a versão 3.') < ticket.indexOf('Triage Verdict, generated by AI.'));
  assert.ok(later.some(activation => activation.phaseId === 'builder-publication'));

  assertNoTriageTrace('what the Builder and the reviewers received', builders.calls, request, comment);
  assertNoTriageTrace('the Work', [final[0], await shown(w, final[0]!)], request, comment);
  assertNoTriageTrace('the pull request', remote.pulls, request, comment);
});
