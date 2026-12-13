import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { untilHolds } from '../runner/budget.js';
import { openControl } from '../../src/control/index.js';
import type { Control, ListView, WorkView } from '../../src/control/types.js';
import { githubDoubles, manualClock, remoteIssue, scope, type Remote } from './doubles.js';
import { recoveryDoubles, updateHost, workerWritesSettled } from './recovery-doubles.js';

// The Nota do Builder through a REAL Control + Pi Durable/SQLite + REAL Records, with the file-backed host double: the first owner stops with
// its boot's cessation unconfirmed, so the next boot reconciles the interruption and ends the Execution as a loss. Doubled: Sandbox host,
// Builder, credentials, GitHub. Not evidence of a VM, worker, model or GitHub.
const ticket = 3;

async function harness(t: { after(fn: () => Promise<void>): void }) {
  const dir = await mkdtemp(join(tmpdir(), 'factory-builder-note-flow-'));
  const world: Remote = { pulls: {}, issues: [remoteIssue(ticket)] };
  const github = githubDoubles(world);
  let current:
    | {
        control: Control;
        stop: AbortController;
        running: Promise<{ kind: string }>;
        time: ReturnType<typeof manualClock>;
        doubles: ReturnType<typeof recoveryDoubles>;
      }
    | undefined;
  async function start(scripts: Parameters<typeof recoveryDoubles>[1]) {
    const doubles = recoveryDoubles(dir, scripts, { world });
    const time = manualClock();
    const control = await openControl({
      storagePath: join(dir, 'control.sqlite'),
      runtimeInventory: 'empty',
      execution: doubles.ports,
      access: {
        tracker: github.tracker,
        repository: github.repository,
        repositories: [scope],
        sources: [{ tracker: 'github', repository: scope.repository, discover: true }],
      },
      polling: { intervalSeconds: 60, clock: time.clock },
    });
    const stop = new AbortController();
    current = { control, stop, running: control.run(stop.signal), time, doubles };
    await time.sleeping();
    return current;
  }
  async function halt() {
    if (current && !current.stop.signal.aborted) {
      current.stop.abort();
      return current.running;
    }
    return null;
  }
  t.after(async () => {
    await halt();
    await workerWritesSettled(dir);
    await rm(dir, { recursive: true, force: true });
  });
  const work = async () => ((await current!.control.inspect({ kind: 'list' })) as ListView).works.find(item => item.ticket.number === ticket) as WorkView;
  const until = (predicate: () => Promise<boolean> | boolean, label: string) =>
    untilHolds(
      label,
      async () => {
        if (await predicate()) return true;
        if (current!.time.isSleeping()) current!.time.advance();
        return false;
      },
      5,
    );
  /** The first owner runs until the note is preserved, then stops with the boot's cessation unconfirmed; the next one reconciles it. */
  async function interrupted(scripts: Parameters<typeof recoveryDoubles>[1], ready: () => boolean) {
    await start(scripts);
    await until(async () => (await work())?.execution?.state === 'started' && ready(), 'cut reached');
    const boot = (await work()).execution!.dispatch.boot!;
    updateHost(dir, state => {
      state.stuck.push(boot);
    });
    assert.deepEqual(await halt(), { kind: 'uncertain' });
    updateHost(dir, state => {
      state.stuck = [];
    });
    await start([]);
    return await work();
  }
  const notesOnTicket = () => (world.comments?.[ticket] ?? []).filter(comment => comment.body.startsWith('<!-- software-factory:builder-note:'));
  return { start, halt, work, until, interrupted, current: () => current!, notesOnTicket };
}

test('an Execution the Recovery settles as a loss records and publishes the Nota do Builder it preserved, once', async t => {
  const h = await harness(t);
  const text = 'Causa: o cache não era invalidado na escrita.';
  const work = await h.interrupted([{ kind: 'note-preserved', text }], () => h.current().doubles.calls('note-preserved').length === 1);
  assert.deepEqual(
    (work.builderNotes ?? []).map(note => note.text),
    [text],
    'the reconciliation of the interruption records the note the Builder preserved',
  );
  await h.until(() => h.notesOnTicket().length === 1, 'the Nota do Builder on the Ticket');
  const [published] = h.notesOnTicket().map(comment => comment.body);
  assert.match(published!, /^<!-- software-factory:builder-note:[0-9a-f-]+ -->\n\*\*Nota do Builder, gerada por IA\*\* — Work `[^`]+`, Execution `[^`]+`,/);
  assert.ok(published!.endsWith(`\n\n${text}`), 'the comment carries the note as the Builder wrote it');
  // A later pass of the same conversation reads the published copy back: the same note never comes out twice.
  await h.until(() => h.current().doubles.calls('observe-builder-notes').length > 0, 'the notes facet consulted');
  assert.equal(h.notesOnTicket().length, 1);
});
