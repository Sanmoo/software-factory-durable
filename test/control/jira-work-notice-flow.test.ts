import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { untilHolds } from '../runner/budget.js';
import { openControl } from '../../src/control/index.js';
import type { Control, ListView, WorkView } from '../../src/control/types.js';
import { declaredEnvironment, declaredEnvironmentSha256, githubDoubles, manualClock, scope, type Remote } from './doubles.js';
import { card, jiraDoubles, jiraSource, type JiraRemote } from './jira-doubles.js';
import { recoveryDoubles, workerWritesSettled } from './recovery-doubles.js';

// Flow level: real Control (poller, conversation seam with the Jira adapter, dispatcher, Pi Durable + SQLite) over the GitHub and Jira doubles and the
// file-backed Sandbox host double. A Jira Work that waits for a native act or for the operator is told so on its origin Card. Not evidence
// of a real Jira site or of a VM.
type Refusal = { status: 'failure'; code: string };

async function harness(t: { after(fn: () => Promise<void>): void }, remote: Remote, jira: JiraRemote, refusals: Refusal[] = []) {
  const dir = await mkdtemp(join(tmpdir(), 'factory-jira-notice-'));
  const github = githubDoubles(remote);
  const doubles = jiraDoubles(jira);
  const execution = recoveryDoubles(dir, [], { world: remote, startRefusal: () => refusals.shift() });
  let current!: { control: Control; stop: AbortController; running: Promise<unknown>; time: ReturnType<typeof manualClock> };
  async function open() {
    const time = manualClock();
    const control = await openControl({
      storagePath: join(dir, 'control.sqlite'),
      runtimeInventory: 'empty',
      execution: execution.ports,
      access: {
        tracker: github.tracker,
        repository: github.repository,
        repositories: [scope],
        sources: [jiraSource()],
        trackers: { jira: doubles.tracker },
      },
      polling: { intervalSeconds: 60, clock: time.clock },
    });
    const stop = new AbortController();
    current = { control, stop, running: control.run(stop.signal), time };
    await time.sleeping();
  }
  await open();
  // `after` hooks run in the order they were added: the directory goes only once the controller writing in it has stopped.
  t.after(async () => {
    current.stop.abort();
    await current.running;
    await workerWritesSettled(dir);
    await rm(dir, { recursive: true, force: true });
  });
  const work = async () => ((await current.control.inspect({ kind: 'list' })) as ListView).works[0] as WorkView;
  const cycle = async () => {
    current.time.advance();
    await current.time.sleeping();
  };
  const until = (predicate: () => Promise<boolean>, label: string) =>
    untilHolds(
      label,
      async () => {
        if (await predicate()) return true;
        if (current.time.isSleeping()) current.time.advance();
        return false;
      },
      5,
    );
  const notices = () => (doubles.comments['81017'] ?? []).map(item => item.text ?? '').filter(text => text.startsWith('[Software Factory · Aviso '));
  return {
    work,
    cycle,
    until,
    notices,
    posts: () => doubles.calls.filter(call => call.method === 'publishComment'),
    async restart() {
      current.stop.abort();
      await current.running;
      await open();
    },
  };
}
const published = (work: WorkView, code: string) => work.notices?.some(item => item.code === code && item.publication.state === 'published') ?? false;
const noFactoryCommand = /\bfactory (new|resume|cancel)\b|\/factory/;

test('a Jira Work without its environment declaration gets one Notice on its Card, reconciled after an unknown outcome and never repeated', async t => {
  const remote: Remote = { pulls: {}, issues: [], environment: { kind: 'missing', commit: 'b'.repeat(40) } };
  const h = await harness(t, remote, { cards: [card('81017', 'PAG-42')], postOutcomes: ['lost-created'] });
  await h.until(async () => published(await h.work(), 'ENVIRONMENT_NOT_DECLARED'), 'the Notice is reconciled after the unknown outcome');
  const [notice, ...more] = h.notices();
  assert.deepEqual(more, []);
  assert.match(notice!, /^\[Software Factory · Aviso A-1\]\n/);
  assert.match(notice!, /has no `\.factory\/Dockerfile` on `main`/);
  assert.match(notice!, /Who resolves it: you, on GitHub\./);
  assert.doesNotMatch(notice!, noFactoryCommand, 'only an act on GitHub is named');

  // The next cycles and a restart of the controller derive the same Impediment and publish nothing more.
  await h.cycle();
  await h.restart();
  await h.cycle();
  assert.equal(h.notices().length, 1);
  assert.equal(h.posts().length, 1, 'the unknown outcome is reconciled, never posted again');

  // The declaration is committed: the Impediment leaves, nothing is published for it and the Work starts.
  remote.environment = { kind: 'declared', commit: 'c'.repeat(40), sha256: declaredEnvironmentSha256, declaration: declaredEnvironment };
  await h.until(async () => (await h.work()).execution !== null, 'the Work starts');
  await h.cycle();
  assert.equal(h.notices().length, 1);
});

test('a refused start of a Jira Work is noticed on its Card as the operator’s, with removing the label from the Card as the way out', async t => {
  const h = await harness(t, { pulls: {}, issues: [] }, { cards: [card('81017', 'PAG-42')] }, [
    { status: 'failure', code: 'ENVIRONMENT_CONFIGURATION_MISMATCH' },
  ]);
  await h.until(async () => published(await h.work(), 'RECOVERY_BLOCKED'), 'the operator’s Notice is published');
  const [notice] = h.notices();
  assert.match(notice!, /its start was refused with `START_ENVIRONMENT_CONFIGURATION_MISMATCH`/);
  assert.match(notice!, /Who resolves it: the operator of the Software Factory installation\./);
  assert.match(notice!, /Removing the label `factory-ready` from this Card cancels the Work\.$/);
  assert.doesNotMatch(notice!, noFactoryCommand);
});

test('a Jira Work’s Notice whose Impediment leaves before Jira accepts it is withdrawn and never sent again', async t => {
  const remote: Remote = { pulls: {}, issues: [], environment: { kind: 'missing', commit: 'b'.repeat(40) } };
  const h = await harness(t, remote, { cards: [card('81017', 'PAG-42')], commentOutcomes: ['refused', 'refused'] });
  await h.until(async () => h.posts().length === 2 && (await h.work()).notices?.[0]?.publication.state === 'failed', 'refused twice, waiting');
  remote.environment = { kind: 'declared', commit: 'c'.repeat(40), sha256: declaredEnvironmentSha256, declaration: declaredEnvironment };
  await h.until(async () => (await h.work()).notices?.[0]?.publication.state === 'withdrawn', 'withdrawn once its Impediment left');
  await h.cycle();
  assert.equal(h.posts().length, 2, 'never sent after its reason left');
  assert.deepEqual(h.notices(), []);
});
