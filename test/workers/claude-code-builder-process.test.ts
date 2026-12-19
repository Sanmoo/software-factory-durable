import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { access, chmod, readFile, readdir, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { suite, test } from 'node:test';
import { claudeCodeProfileId } from '../../src/contracts/index.js';
import { copyPreservedSession, observePreservedSession, profileUsageRecord, recordWorkerLaunch } from '../../src/platform/host/index.js';
import { createWorkers } from '../../src/workers/index.js';
import { piProfileId } from '../../src/contracts/index.js';
import { skillPacks } from '../../src/workers/skill-pack.js';
import { remainingMs, untilHolds } from '../runner/budget.js';
import { assertRepeatsCachedPrefix, type ScriptedTurn } from './anthropic-api.fixture.js';
import { baseCommit, context, installation, modelId, pack, skill, summaryOf } from './claude-code-guest.fixture.js';
import { booted, claudeCodeConfiguration, claudeCodeProcesses, launch } from './claude-code-worker.fixture.js';

/** Every file under `root` holding `value`. */
async function filesHolding(root: string, value: string) {
  const found: string[] = [];
  for (const entry of await readdir(root, { recursive: true, withFileTypes: true }))
    if (entry.isFile() && (await readFile(join(entry.parentPath, entry.name))).includes(value)) found.push(join(entry.parentPath, entry.name));
  return found;
}

// A Builder on the Claude Code Harness at the worker process boundary. Only what needs the binary or the worker process is here; the
// Builder's policies on the doubled Harness are in claude-code-builder-session.test.ts. Each test launches its own worker and binary, in
// its own directories, against its own API double: they run a few at a time.
suite('a Builder on Claude Code at the worker process boundary', { concurrency: 4 }, () => {
  test(
    'a Builder on Claude Code runs a turn whose Factory tools reach the Sandbox, with no native tool and nothing personal',
    { timeout: remainingMs() },
    async t => {
      const run = await launch(t, [
        { toolUse: { name: 'mcp__factory__write', input: { path: 'a.txt', content: 'old' } } },
        { toolUse: { name: 'mcp__factory__edit', input: { path: 'a.txt', edits: [{ oldText: 'old', newText: 'new' }] } } },
        { toolUse: { name: 'mcp__factory__read', input: { path: skill } } },
        { toolUse: { name: 'mcp__factory__bash', input: { command: 'echo bash-ran' } } },
        { toolUse: { name: 'Bash', input: { command: 'touch /tmp/native-ran' } } },
        { text: 'done' },
      ]);
      assert.equal(run.output, '');
      assert.equal(run.code, 0);
      const result = run.messages.find(message => message.kind === 'worker-result');
      assert.ok(result, JSON.stringify(run.messages));
      // The same result the Pi's Builder gives its owner.
      assert.deepEqual(Object.keys(result).sort(), ['kind', 'receipt', 'sessionFile', 'sessionTools', 'status']);
      assert.equal(result.status, 'completed');
      assert.deepEqual(result.sessionTools, ['ask_user', 'bash', 'edit', 'read', 'ticket_note', 'write']);

      // The tools reached the Sandbox, the native one did not exist, and each result went back to the model.
      assert.deepEqual(run.disk.calls, [
        'mkdir /workspace',
        'create /workspace/a.txt',
        'read /workspace/a.txt',
        'commit /workspace/a.txt',
        `read ${skill}`,
        'bash echo bash-ran',
      ]);
      assert.equal(run.disk.files.get('/workspace/a.txt')?.toString(), 'new');
      const bodies = run.api.messages();
      assert.equal(bodies.length, 6);
      const results = bodies.map(body => JSON.stringify(body.messages.at(-1)));
      assert.match(results[1]!, /Successfully wrote to a.txt/);
      assert.match(results[2]!, /Successfully replaced/);
      assert.match(results[3]!, /name: implement/);
      assert.match(results[4]!, /bash-ran/);
      assert.match(results[5]!, /No such tool available: Bash/);

      // The announced inventory is exactly the derived set; the Factory prompt carries the pack index, and the request the expanded template.
      for (const body of bodies) {
        assert.deepEqual(body.tools?.map(item => item.name).sort(), [
          'mcp__factory__ask_user',
          'mcp__factory__bash',
          'mcp__factory__edit',
          'mcp__factory__read',
          'mcp__factory__ticket_note',
          'mcp__factory__write',
        ]);
        assert.equal(body.model, modelId);
        assert.equal(body.output_config?.effort, 'high');
      }
      const system = JSON.stringify(bodies[0]!.system);
      assert.match(system, /You are the Factory Builder of this test\./);
      assert.match(system, new RegExp(`<location>${skillPacks[pack].guestDirectory}/skills/tdd/SKILL.md</location>`));
      assert.match(JSON.stringify(bodies[0]!.messages[0]), /Start the Factory `implement` skill now for Ticket https:\/\/example\.invalid\/issues\/1/);

      // Nothing of the operator's personal configuration was loaded.
      for (const body of bodies) assert.doesNotMatch(JSON.stringify(body), /DECOY/);
      await assert.rejects(access(run.decoy.mark));

      // Exactly one credential reached the subprocess, the declared one; never the launcher's other variable or configuration.
      assert.ok(run.subprocesses.length > 0);
      for (const environment of run.subprocesses) {
        assert.equal(environment.ANTHROPIC_API_KEY, run.api.apiKey);
        assert.equal(environment.CLAUDE_CODE_OAUTH_TOKEN, undefined);
        assert.equal(environment.CLAUDE_CONFIG_DIR, join(run.directory, 'claude-code-config'));
      }
      assert.ok(run.api.requests.every(request => request.headers['x-api-key'] === run.api.apiKey));

      // The native session is left, uninterpreted, in the worker's sessions directory under its id; the credential never enters a record or the guest.
      assert.match(String(result.sessionFile), new RegExp(`^${join(run.directory, 'sessions')}/[0-9a-f-]{36}\\.jsonl$`));
      await access(String(result.sessionFile));
      for (const root of [join(run.f.root, 'records'), join(run.f.root, 'worker-records')]) assert.deepEqual(await filesHolding(root, run.api.apiKey), []);
      for (const content of run.disk.files.values()) assert.equal(content.includes(run.api.apiKey), false);
    },
  );

  test('a credential the Harness refuses ends the activation as a refused credential, without waiting for the retries', { timeout: remainingMs() }, async t => {
    const run = await launch(t, [{ text: 'never answered' }], { credential: 'sk-ant-api03-' + 'refused' });
    assert.equal(run.code, 0);
    const result = run.messages.find(message => message.kind === 'worker-result');
    assert.deepEqual([result?.status, result?.harnessFailure], ['interrupted', 'credential-refused'], JSON.stringify(run.messages));
    // The binary retries a 401 ten times over minutes; the worker ends the session at the first retry, while the abort reaches the binary.
    const requests = run.api.messages().length;
    assert.ok(requests >= 1 && requests < 6, String(requests));
    assert.ok(run.api.requests.every(request => request.headers['x-api-key'] === 'sk-ant-api03-' + 'refused'));
  });

  test('a quota the subscription ran out of ends the activation as a quota limit with its reset, without retrying', { timeout: remainingMs() }, async t => {
    const resetsAt = Math.floor(Date.now() / 1000) + 7200;
    const run = await launch(t, [{ quota: resetsAt }], { subscription: true });
    assert.equal(run.code, 0);
    const result = run.messages.find(message => message.kind === 'worker-result');
    assert.deepEqual(
      [result?.status, result?.harnessFailure, result?.quotaResetsAt],
      ['interrupted', 'quota-limit', new Date(resetsAt * 1000).toISOString()],
      JSON.stringify(run.messages),
    );
    assert.equal(run.api.messages().length, 1);
  });

  test('a 429 enforced_spend_limit_reached of the API key ends the activation as a quota limit, without retrying', { timeout: remainingMs() }, async t => {
    const run = await launch(t, [{ spendLimit: true }]);
    assert.equal(run.code, 0);
    const result = run.messages.find(message => message.kind === 'worker-result');
    assert.deepEqual([result?.status, result?.harnessFailure, result?.quotaResetsAt], ['interrupted', 'quota-limit', undefined], JSON.stringify(run.messages));
    assert.equal(run.api.messages().length, 1, 'the binary does not retry a spend limit of the key');
  });

  test(
    'a credit balance the API says is too low ends the activation as a lack of credits, not as a refused credential, without retrying',
    { timeout: remainingMs() },
    async t => {
      const run = await launch(t, [{ creditBalance: true }]);
      assert.equal(run.code, 0);
      const result = run.messages.find(message => message.kind === 'worker-result');
      assert.deepEqual(
        [result?.status, result?.harnessFailure, result?.quotaResetsAt],
        ['interrupted', 'credits-exhausted', undefined],
        JSON.stringify(run.messages),
      );
      assert.equal(run.api.messages().length, 1, 'the binary does not retry a balance too low');
    },
  );

  test('a Builder whose request ran in the paid overage of the subscription says so in its result', { timeout: remainingMs() }, async t => {
    const run = await launch(t, [{ text: 'done', overage: true }], { subscription: true });
    assert.equal(run.code, 0);
    const result = run.messages.find(message => message.kind === 'worker-result');
    assert.deepEqual([result?.status, result?.overage], ['completed', true], JSON.stringify(run.messages));
  });

  /** The repository's adjustment of `builder-v1` the owner passes, with the release's per-request timeout. */
  const budget = (requests: number, tools: number) => ({ builderBudget: { requests, tools, deadlineMs: 60 * 60 * 1000 } });
  const bash = (command: string): ScriptedTurn => ({ toolUse: { name: 'mcp__factory__bash', input: { command } } });

  /**
   * The model was asked `asked` times before a refused call closed the session. The close interrupts that call in the binary, which may ask
   * the model once more before it exits: that request carries only the error of the interrupted call, never a tool output.
   */
  function askedBeforeClose(run: Awaited<ReturnType<typeof launch>>, asked: number) {
    const bodies = run.api.messages();
    if (bodies.length === asked) return;
    assert.equal(bodies.length, asked + 1);
    const last = bodies.at(-1)!.messages.at(-1) as { content: { type: string; is_error?: boolean }[] };
    assert.ok(
      last.content.every(block => block.type === 'tool_result' && block.is_error === true),
      JSON.stringify(last),
    );
  }

  test('a tool call past the budget is refused before it runs and closes the session with the Pi end code', { timeout: remainingMs() }, async t => {
    const run = await launch(t, [bash('echo one'), bash('echo two'), { text: 'never' }], { bootstrap: budget(150, 1) });
    assert.equal(run.output, '');
    const result = resultOf(run);
    assert.deepEqual([result.status, result.budgetExhausted], ['interrupted', 'tools'], JSON.stringify(run.messages));
    assert.deepEqual(run.disk.calls, ['bash echo one']);
    askedBeforeClose(run, 2);
  });

  test(
    'requests to the model are counted from the observed responses: the session passes the limit by at most one request',
    { timeout: remainingMs() },
    async t => {
      const run = await launch(t, [bash('echo 1'), bash('echo 2'), bash('echo 3'), bash('echo 4'), { text: 'never' }], { bootstrap: budget(2, 300) });
      const result = resultOf(run);
      assert.deepEqual([result.status, result.budgetExhausted], ['interrupted', 'requests'], JSON.stringify(run.messages));
      assert.ok(run.api.messages().length <= 3, String(run.api.messages().length));
      assert.deepEqual(run.disk.calls, ['bash echo 1', 'bash echo 2']);
    },
  );

  test(
    "the usage of each response is read from the worker's own file, with the token fields of today and the Harness cost estimate",
    { timeout: remainingMs() },
    async t => {
      const installed = await installation(t);
      const { boot, tree } = booted(installed.root);
      const first = await installed.worker(tree, 'aaaa');
      const run = await launch(t, [bash('echo 1'), bash('echo 2'), { text: 'done' }], { directory: first.profile });
      const result = resultOf(run);
      assert.equal(result.status, 'completed');
      const ref = await observePreservedSession(installed.root, first.sessions, result.sessionFile, result.sessionTools, launched);
      assert.ok(ref);
      const workers = claudeCodeConfiguration(installed.root);
      const usage = await workers.observeUsage({ workId: context.workId, boot, session: { ref: ref.ref, sha256: ref.sha256 } });
      assert.equal(usage.state, 'read', JSON.stringify(usage));
      assert.ok(usage.state === 'read');
      assert.deepEqual([usage.sessionId, usage.integrity, usage.malformed], [ref.sessionId, 'verified', 0]);
      assert.deepEqual(
        usage.entries.map(entry => [entry.id, entry.provider, entry.model, entry.outcome, entry.tokens]),
        ['msg_1', 'msg_2', 'msg_3'].map(id => [id, 'anthropic', modelId, 'ok', { input: 10, output: 5, cacheRead: 3, cacheWrite: 2, total: 20 }]),
      );
      // The Harness prices the turn as a whole: its estimate is carried by the turn's last response.
      assert.deepEqual(
        usage.entries.slice(0, 2).map(entry => entry.cost),
        [0, 0],
      );
      assert.ok((usage.entries[2]!.cost ?? 0) > 0, JSON.stringify(usage.entries));

      // The native session is never the source: without the worker's file the usage is not measured.
      await unlink(profileUsageRecord(first.profile));
      const gone = await workers.observeUsage({ workId: context.workId, boot, session: { ref: ref.ref, sha256: ref.sha256 } });
      assert.notEqual(gone.state, 'read', JSON.stringify(gone));
    },
  );

  test('when its worker dies mid-session, the usage of the responses already received is still counted', { timeout: remainingMs() }, async t => {
    const installed = await installation(t);
    const { boot, tree } = booted(installed.root);
    const first = await installed.worker(tree, 'aaaa');
    await recordWorkerLaunch(join(first.profile, '..'), { ...context, role: 'builder' });
    let bashes = 0;
    const run = await launch(t, [bash('echo 1'), bash('echo 2'), { text: 'never' }], {
      directory: first.profile,
      async onBash(child) {
        if (++bashes === 2) child.kill('SIGKILL');
      },
    });
    assert.equal(
      run.messages.find(message => message.kind === 'worker-result'),
      undefined,
    );
    const usage = await claudeCodeConfiguration(installed.root).observeUsage({
      workId: context.workId,
      boot,
      session: { invocation: { executionId: context.executionId, invocationId: context.invocationId } },
    });
    assert.equal(usage.state, 'read', JSON.stringify(usage));
    assert.ok(usage.state === 'read');
    assert.equal(usage.integrity, 'unverified');
    assert.deepEqual(
      usage.entries.map(entry => [entry.id, entry.tokens.total]),
      [
        ['msg_1', 20],
        ['msg_2', 20],
      ],
    );
    // The turn never ended, so the Harness never priced it: its cost is unknown, never a zero.
    assert.deepEqual(
      usage.entries.map(entry => entry.cost),
      [null, null],
    );
  });

  // How the worker ends does not depend on its launch.
  for (const end of ['an abort its owner asked for', 'its failure', 'an abrupt kill'] as const)
    test(`after ${end}, a worker with no boot cgroup leaves no Claude Code process alive`, { timeout: remainingMs() }, async t => {
      let during: number[] = [];
      const run = await launch(
        t,
        [{ toolUse: { name: 'mcp__factory__bash', input: { command: 'sleep 1' } } }, { text: 'done', model: 'claude-other-model' }, { text: 'never' }],
        {
          async onBash(child, directory) {
            during = await claudeCodeProcesses(directory);
            if (end === 'an abort its owner asked for') {
              child.send({ kind: 'abort' });
              // The abort arrives while the tool runs: the tool answers only once it ended the binary.
              await untilHolds('the abort ended the binary', async () => (await claudeCodeProcesses(directory)).length === 0);
            }
            if (end === 'an abrupt kill') child.kill('SIGKILL');
          },
        },
      );
      assert.equal(during.length, 1, run.output + JSON.stringify(run.messages));
      const requests = run.api.requests.length;
      await untilHolds('no Claude Code process alive', async () => (await claudeCodeProcesses(run.directory)).length === 0);
      // Once no binary is left, no request can come any more.
      assert.equal(run.api.requests.length, requests, 'no request reached the API after the worker ended');
      // The worker failed on the response after the tool's, from another model than the configured one, with the Pi code and no further
      // request; an abort or a kill reached the binary while the tool ran, before any other request.
      if (end === 'its failure') {
        assert.equal(run.code, 1);
        assert.deepEqual(
          run.messages.filter(message => message.kind === 'worker-error' || message.kind === 'worker-result'),
          [{ kind: 'worker-error', code: 'WORKER_MODEL_MISMATCH' }],
        );
        assert.equal(run.api.messages().length, 2);
      } else assert.equal(run.api.messages().length, 1);
      // The tool call the abort found running was interrupted, and the worker said so.
      if (end === 'an abort its owner asked for')
        assert.equal(run.messages.find(message => message.kind === 'worker-result')?.status, 'interrupted', JSON.stringify(run.messages));
    });

  const late = { name: 'mcp__factory__bash', input: { command: 'echo late' } };

  test(
    'a Builder on Claude Code stops at each handoff and takes the review results as the next turn of the same session',
    { timeout: remainingMs() },
    async t => {
      // What the API double and the guest had seen when each handoff arrived, and again just before its results were delivered.
      const suspended: { round: number; requests: number[]; calls: string[][] }[] = [];
      const run = await launch(
        t,
        [{ toolUses: [{ name: 'mcp__factory__handoff', input: {} }, late] }, { toolUse: { name: 'mcp__factory__handoff', input: {} } }, { text: 'done' }],
        {
          bootstrap: { handoff: { baseCommit, branch: 'factory/1-x', rounds: { first: 1, max: 3 } } },
          answer(message, child, live) {
            if (message.kind !== 'worker-handoff') return;
            const { round, closing } = message.event as { round: number; closing?: true };
            const seen = { round, requests: [live.api.messages().length], calls: [[...live.calls]] };
            suspended.push(seen);
            setTimeout(() => {
              seen.requests.push(live.api.messages().length);
              seen.calls.push([...live.calls]);
              // The results of the Pi's reviewers, as Control delivers them.
              const prompt = `FACTORY REVIEW RESULTS round ${round}: no findings.`;
              child.send({ kind: 'deliver', directive: { kind: 'review-results', round, prompt, ...(closing ? { end: true } : {}) } });
            }, 300);
          },
        },
      );
      assert.equal(run.output, '');
      assert.equal(run.code, 0);
      const result = run.messages.find(message => message.kind === 'worker-result');
      assert.ok(result, JSON.stringify(run.messages));
      assert.equal(result.status, 'completed');
      assert.deepEqual(result.sessionTools, ['ask_user', 'bash', 'edit', 'handoff', 'read', 'ticket_note', 'write']);

      // Two handoffs and the Host's closing capture after the final answer, each captured by the Host before its results.
      const events = run.messages.filter(message => message.kind === 'worker-handoff').map(message => message.event);
      assert.deepEqual(events, [
        { round: 1, status: 'captured', summary: summaryOf(1), declarations: { gates: [], treatments: [] } },
        { round: 2, status: 'captured', summary: summaryOf(2), declarations: { gates: [], treatments: [] } },
        { round: 3, status: 'captured', summary: summaryOf(3), closing: true },
      ]);
      // While suspended, the API double got no request and no tool ran: the call batched after the handoff was refused before the Sandbox.
      assert.deepEqual(suspended, [
        { round: 1, requests: [1, 1], calls: [['capture 1'], ['capture 1']] },
        {
          round: 2,
          requests: [2, 2],
          calls: [
            ['capture 1', 'capture 2'],
            ['capture 1', 'capture 2'],
          ],
        },
        {
          round: 3,
          requests: [3, 3],
          calls: [
            ['capture 1', 'capture 2', 'capture 3'],
            ['capture 1', 'capture 2', 'capture 3'],
          ],
        },
      ]);
      assert.deepEqual(run.disk.calls, ['capture 1', 'capture 2', 'capture 3']);

      // Each round's results are the next turn of the same session: the request carries every earlier turn.
      const bodies = run.api.messages().map(body => JSON.stringify(body.messages));
      assert.equal(bodies.length, 3);
      assert.match(bodies[1]!, /toolu_1_0.*Handoff accepted for capture round 1.*BUILDER_SUSPENDED_FOR_REVIEW.*FACTORY REVIEW RESULTS round 1/);
      assert.match(bodies[2]!, /FACTORY REVIEW RESULTS round 1.*toolu_2_0.*Handoff accepted for capture round 2.*FACTORY REVIEW RESULTS round 2/);
    },
  );

  const sha = (data: Buffer) => createHash('sha256').update(data).digest('hex');
  /** The launch the owner observes a session of: a Builder on Claude Code with the pack and an edit bound, as `launch` starts it. */
  const launched = {
    context: { role: 'builder' },
    profile: { harness: 'claude-code' as const, providerId: 'anthropic', modelId },
    skillPack: pack,
    editSourceMaxBytes: 8192,
  };
  const resultOf = (run: { messages: Record<string, unknown>[] }) => {
    const result = run.messages.find(message => message.kind === 'worker-result');
    assert.ok(result, JSON.stringify(run.messages));
    return result as Record<string, unknown> & { sessionFile: string; sessionTools: string[]; receipt: { id: string } };
  };

  // One Question's session serves every check of its continuation: the binary that wrote it is launched once.
  test(
    'a Question from a Builder on Claude Code is preserved, sent to Control and ends the activation; the owner observes its session and a new worker resumes a checked copy of it, never one altered, lost, unsafe, tampered or of another Harness',
    { timeout: remainingMs() },
    async t => {
      const installed = await installation(t);
      const { root } = installed;
      const first = await installed.worker('boot-a', 'aaaa');
      const question = { question: 'Which file name should the doc use?', context: 'The Ticket names no file.' };
      const asking = await launch(t, [{ toolUses: [{ name: 'mcp__factory__ask_user', input: question }, late] }], {
        directory: first.profile,
        answer(message, child) {
          if (message.kind !== 'worker-question') return;
          const { questionId } = message.question as { questionId: string };
          child.send({ kind: 'worker-question-ack', version: 1, context, questionId, status: 'recorded' });
        },
      });
      assert.equal(asking.output, '');
      assert.equal(asking.code, 0);
      const asked = asking.messages.find(message => message.kind === 'worker-question')?.question as Record<string, unknown> & { reference: { id: string } };
      assert.deepEqual([asked.question, asked.context], [question.question, question.context]);
      const questioned = resultOf(asking);
      assert.deepEqual(Object.keys(questioned).sort(), ['kind', 'question', 'receipt', 'sessionFile', 'sessionTools', 'status']);
      assert.equal(questioned.status, 'question');
      assert.deepEqual(questioned.question, { ...asked, acknowledged: true });
      // The complete request is preserved in the worker's Records.
      const evidence = JSON.parse(await readFile(join(asking.f.root, 'worker-records', context.workId, 'evidence', asked.reference.id, 'output'), 'utf8'));
      assert.deepEqual([evidence.event.kind, evidence.event.question], ['ask-user', question.question]);
      // After it, no request to the model and no tool: the call batched with it never reached the Sandbox.
      assert.equal(asking.api.messages().length, 1);
      assert.deepEqual(asking.disk.calls, []);

      const ref = await observePreservedSession(root, first.sessions, questioned.sessionFile, questioned.sessionTools, launched);
      assert.ok(ref);
      // Observed by identity, hash and size, with the Claude Code format and profile; its content is never interpreted.
      const original = await readFile(join(root, ref.ref));
      assert.deepEqual(ref, {
        ref: `r/boot-a/w-aaaa/profile/sessions/${ref.sessionId}.jsonl`,
        sessionId: ref.sessionId,
        sha256: sha(original),
        bytes: original.length,
        format: 'claude-code-native',
        profile: {
          harness: 'claude-code',
          sdkProfile: claudeCodeProfileId,
          providerId: 'anthropic',
          modelId,
          skillPack: pack,
          tools: ['ask_user', 'bash', 'edit', 'read', 'ticket_note', 'write'],
        },
      });
      const observe = (session: typeof ref, workers = claudeCodeConfiguration(root)) =>
        workers
          .observe({ workId: 'w', executionId: 'e', invocationId: 'i', session, next: { skillPack: pack, editSourceMaxBytes: 8192, handoff: false } })
          .then(result => result.session);
      assert.deepEqual(await observe(ref), { state: 'compatible', session: ref });

      // A Work that crosses to the Pi goes on in a substitute session; nothing is converted, and the Claude Code session stays as a record.
      const pi = createWorkers({
        root,
        knownSecrets: [],
        profile: {
          id: piProfileId,
          systemPrompt: 's',
          providerId: 'openai',
          modelId: 'm',
          apiKey: 'k',
          provider: { api: 'openai-completions', baseUrl: 'https://x.invalid', models: [] },
        } as never,
      });
      assert.deepEqual(await observe(ref, pi), {
        state: 'incompatible',
        code: 'SESSION_PROFILE_CHANGED',
        differences: ['harness', 'sdkProfile', 'providerId', 'modelId'],
      });
      assert.equal((await readFile(join(root, ref.ref))).length, ref.bytes);
      // A file outside the worker's own sessions directory is never one.
      assert.equal(
        await observePreservedSession(root, first.sessions, join(first.profile, 'claude-code-config', 'x.jsonl'), ref.profile.tools, launched),
        undefined,
      );

      // Before each new worker exists, the owner checks the session again and copies it into that worker's private directory.
      const second = await installed.worker('boot-b', 'bbbb');
      const copied = await copyPreservedSession(root, second.sessions, ref, ref.format);
      const third = await installed.worker('boot-b', 'cccc');
      const spoiled = await copyPreservedSession(root, third.sessions, ref, ref.format);
      await writeFile(spoiled.file, Buffer.concat([await readFile(spoiled.file), Buffer.from('{"type":"user"}\n')]));
      const answer = 'FACTORY ANSWER: use docs/smoke.md.';
      // The binary writes the continued session in place: when the worker reports it, the binary is gone and the file is final.
      let aliveAtResult: Promise<number[]> | undefined;
      const [run, tampered] = await Promise.all([
        launch(t, [{ text: 'done' }], {
          directory: second.profile,
          bootstrap: { prompt: answer, continuedSession: copied },
          answer: message => {
            if (message.kind === 'worker-result') aliveAtResult ??= claudeCodeProcesses(second.profile);
          },
        }),
        // A tampered copy: the worker refuses it before any request to the model.
        launch(t, [{ text: 'done' }], { directory: third.profile, bootstrap: { prompt: 'continue', continuedSession: spoiled } }),
      ]);
      const result = resultOf(run);
      assert.equal(result.status, 'completed');
      assert.deepEqual(await aliveAtResult, []);

      // The first request to the API double carries the earlier turns, then the answer.
      const [request] = run.api.messages();
      assert.match(JSON.stringify(request!.messages), /Which file name should the doc use\?.*FACTORY ANSWER: use docs\/smoke\.md\./);
      // The session goes on in the worker's copy; the original is never changed.
      assert.equal(result.sessionFile, copied.file);
      assert.deepEqual(await readFile(join(root, ref.ref)), original);
      const continued = await observePreservedSession(root, second.sessions, result.sessionFile, result.sessionTools, launched);
      assert.equal(continued?.sessionId, ref.sessionId);
      assert.notEqual(continued?.sha256, ref.sha256);
      const receipt = JSON.parse(await readFile(join(run.f.root, 'worker-records', context.workId, 'evidence', result.receipt.id, 'output'), 'utf8')).event;
      assert.deepEqual(receipt.session, { format: 'claude-code-native', mode: 'continue', sessionId: ref.sessionId, sha256: ref.sha256 });

      assert.deepEqual(
        tampered.messages.filter(message => message.kind === 'worker-error' || message.kind === 'worker-result'),
        [{ kind: 'worker-error', code: 'WORKER_PROCESS_FAILED' }],
      );
      // Refused at the check of the copy: the session's own directories were never made, and nothing reached the API double.
      await assert.rejects(access(join(third.profile, 'claude-code-config')));
      assert.equal(tampered.api.requests.length, 0);

      // Altered, then lost originals; and a runtime directory others can read is unsafe, never followed.
      const path = join(root, ref.ref);
      await writeFile(path, Buffer.concat([await readFile(path), Buffer.from('{"type":"user"}\n')]));
      assert.deepEqual(await observe(ref), { state: 'altered', code: 'SESSION_HASH_MISMATCH', differences: [] });
      await assert.rejects(copyPreservedSession(root, (await installed.worker('boot-c', 'dddd')).sessions, ref, ref.format), /WORKER_SESSION_UNAVAILABLE/);
      await unlink(path);
      assert.deepEqual(await observe(ref), { state: 'lost', code: 'SESSION_FILE_MISSING', differences: [] });
      await chmod(join(root, 'r', 'boot-a'), 0o755);
      assert.deepEqual(await observe(ref), { state: 'unavailable', code: 'SESSION_PATH_UNSAFE', differences: [] });
    },
  );

  test(
    'on the boot swap directive a Builder served the Ticket stops at a tool boundary with its session preserved, the owner observes it and the next worker resumes it',
    { timeout: remainingMs() },
    async t => {
      const installed = await installation(t);
      const first = await installed.worker('boot-a', 'aaaa');
      let delivered = false;
      // The Records capture of the Ticket the Host serves with `read_ticket` (read only when the session calls the tool).
      const ticket = { reference: { workId: context.workId, id: '00000000-0000-4000-8000-000000000789' }, bytes: 10 };
      const run = await launch(t, [{ toolUses: [{ name: 'mcp__factory__bash', input: { command: 'echo first' } }, late] }], {
        bootstrap: { ticket },
        directory: first.profile,
        // The swap arrives while the first call runs in the guest.
        async onBash(child) {
          if (delivered) return;
          delivered = true;
          child.send({ kind: 'deliver', directive: { kind: 'boot-swap' } });
          await new Promise(resolve => setTimeout(resolve, 300));
        },
      });
      assert.equal(run.output, '');
      assert.equal(run.code, 0);
      const result = resultOf(run);
      assert.equal(result.status, 'boot-swap');
      // The call in flight returned; the one batched after it never reached the guest, and no further request was made.
      assert.deepEqual(run.disk.calls, ['bash echo first']);
      assert.equal(run.api.messages().length, 1);

      assert.deepEqual(result.sessionTools, ['ask_user', 'bash', 'edit', 'read', 'read_ticket', 'ticket_note', 'write']);
      // #789: the owner withheld the session of every Builder served the Ticket, so the planned swap had no session to continue.
      const ref = await observePreservedSession(installed.root, first.sessions, result.sessionFile, result.sessionTools, { ...launched, ticket });
      assert.ok(ref, 'the owner observes the preserved session');
      assert.deepEqual(ref.profile.tools, result.sessionTools);
      const second = await installed.worker('boot-b', 'bbbb');
      const copied = await copyPreservedSession(installed.root, second.sessions, ref, ref.format);
      const notice = 'FACTORY NOTICE: the environment was replaced; continue.';
      const resumed = await launch(t, [{ text: 'done' }], { directory: second.profile, bootstrap: { prompt: notice, continuedSession: copied, ticket } });
      assert.equal(resultOf(resumed).status, 'completed');
      const [request] = resumed.api.messages();
      assert.match(JSON.stringify(request!.messages), /bash-ran.*NOT EXECUTED: the Factory is replacing this environment.*FACTORY NOTICE/);
    },
  );

  test(
    'a Builder session resumed by a new worker in other directories repeats the start of its last request up to its last cache point',
    { timeout: remainingMs() },
    async t => {
      const installed = await installation(t);
      const first = await installed.worker('boot-a', 'aaaa');
      const original = await launch(t, [{ toolUse: { name: 'mcp__factory__bash', input: { command: 'echo first' } } }, { text: 'done' }], {
        directory: first.profile,
      });
      assert.equal(original.code, 0);
      const ended = resultOf(original);
      assert.equal(ended.status, 'completed');
      const ref = await observePreservedSession(installed.root, first.sessions, ended.sessionFile, ended.sessionTools, launched);
      assert.ok(ref, 'the owner observes the preserved session');

      // Another worker: another profile, so another working directory, configuration and temporary directory.
      const second = await installed.worker('boot-b', 'bbbb');
      const copied = await copyPreservedSession(installed.root, second.sessions, ref, ref.format);
      const resumed = await launch(t, [{ text: 'done' }], {
        directory: second.profile,
        bootstrap: { prompt: 'FACTORY ANSWER: go on.', continuedSession: copied },
      });
      assert.equal(resultOf(resumed).status, 'completed');

      const [request] = resumed.api.messages();
      assertRepeatsCachedPrefix(request!, original.api.messages().at(-1)!);
      assert.match(JSON.stringify(request!.messages), /FACTORY ANSWER: go on\./);
    },
  );

  test(
    'a boot swap due before any call of a response refuses them all without effect and ends the turn as a boot swap',
    { timeout: remainingMs() },
    async t => {
      const run = await launch(t, [{ toolUses: [{ name: 'mcp__factory__bash', input: { command: 'echo first' } }, late] }], {
        answer(message, child) {
          if (message.kind === 'worker-started') child.send({ kind: 'deliver', directive: { kind: 'boot-swap' } });
        },
      });
      assert.equal(run.output, '');
      assert.equal(resultOf(run).status, 'boot-swap');
      assert.deepEqual(run.disk.calls, []);
      assert.equal(run.api.messages().length, 1);
    },
  );
});
