import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  bootEndText,
  bootLoopDecision,
  bootRotation,
  bootSchedule,
  cessationRecheckWait,
  bootLossCause,
  contactLostBlock,
  contactLostCode,
  contactLostImpediment,
  contactLoss,
  contactLossEnding,
  contactLossLimit,
  contactLossRun,
  contactLossWait,
  lossCause,
  noProgressBoots,
  noProgressCode,
  type BootClockEffects,
  type OriginRead,
  type SwapEffects,
  noProgressImpediment,
  rememberBoot,
  swapContinuationPrompt,
  swapNoticePrompt,
  type BootLedgerEntry,
} from '../../src/control/rules/boot-rotation.js';
import { wipPush } from '../../src/control/rules/builder-activation.js';
import { pushCommand } from '../../src/contracts/index.js';

// v2 ticket 09 (V2-10, V2-12, V2-13, V2-14): pure rules of the planned boot swap and of the limit against loops. The boot clock comes
// from the sandbox's boot duration only; "published" is the Work branch tip as Control itself read it on `origin`.
const a = 'a'.repeat(40),
  b = 'b'.repeat(40),
  c = 'c'.repeat(40);
const tip = (sha: string) => ({ state: 'present' as const, sha });
/** The push of work in progress the swap notice of an ordinary Execution receives, and the Publication push of a Publication Execution. */
const wip = wipPush({ branch: 'factory/3-note', head: a, remote: 'https://github.com/acme/project.git' });
const publicationOf = (expected: string | null) => ({ branch: 'factory/3-note', head: b, expected, remote: 'https://github.com/acme/project.git' });
const boot = (
  n: number,
  end: BootLedgerEntry['end'],
  from: BootLedgerEntry['startTip'],
  to: BootLedgerEntry['endTip'],
  begin: BootLedgerEntry['begin'] = 'start',
  cause?: string,
): BootLedgerEntry => ({
  boot: `boot-${n}`,
  executionId: `exec-${n}`,
  begin,
  end,
  startTip: from,
  endTip: to,
  at: `2026-11-21T10:0${n}:00.000Z`,
  ...(cause ? { cause } : {}),
});

test('the boot clock comes from the profile boot duration: the margin starts at max minus margin, the interruption at half the margin, and the boot ends at max', () => {
  assert.deepEqual(bootSchedule({ maxSeconds: 3600, rotationMarginSeconds: 600 }), { marginAtMs: 3000000, interruptAtMs: 3300000, endAtMs: 3600000 });
  assert.deepEqual(bootSchedule({ maxSeconds: 7200, rotationMarginSeconds: 900 }), { marginAtMs: 6300000, interruptAtMs: 6750000, endAtMs: 7200000 });
  // The profile defaults (7 h 50 min, 30 min margin): the call in flight is interrupted 15 min before the end.
  const defaults = bootSchedule({ maxSeconds: 28200, rotationMarginSeconds: 1800 });
  assert.deepEqual(defaults, { marginAtMs: 26400000, interruptAtMs: 27300000, endAtMs: 28200000 });
  assert.equal(defaults.endAtMs - defaults.interruptAtMs, 15 * 60 * 1000);
});

test('two consecutive boots ended by a swap or a loss with no new commit published during either block the third boot', () => {
  for (const ends of [
    ['planned-swap', 'planned-swap'],
    ['loss', 'loss'],
    ['planned-swap', 'loss'],
    ['loss', 'planned-swap'],
  ] as const) {
    const first = boot(1, ends[0], tip(a), tip(a));
    const second = boot(2, ends[1], tip(a), tip(a), 'planned-swap');
    assert.deepEqual(bootLoopDecision([first, second]), { outcome: 'blocked', code: noProgressCode, boots: [first, second], tip: a });
  }
  // A branch that never existed on origin is no publication either.
  const absentFirst = boot(1, 'loss', { state: 'absent' }, { state: 'absent' });
  const absentSecond = boot(2, 'loss', { state: 'absent' }, { state: 'absent' });
  assert.deepEqual(bootLoopDecision([absentFirst, absentSecond]), {
    outcome: 'blocked',
    code: noProgressCode,
    boots: [absentFirst, absentSecond],
    tip: null,
  });
});

test('a new commit published during either of the two boots lets the next boot start', () => {
  assert.deepEqual(bootLoopDecision([boot(1, 'planned-swap', tip(a), tip(b)), boot(2, 'planned-swap', tip(b), tip(b), 'planned-swap')]), {
    outcome: 'proceed',
  });
  assert.deepEqual(bootLoopDecision([boot(1, 'planned-swap', tip(a), tip(a)), boot(2, 'loss', tip(a), tip(b), 'planned-swap')]), { outcome: 'proceed' });
  assert.deepEqual(bootLoopDecision([boot(1, 'loss', { state: 'absent' }, { state: 'absent' }), boot(2, 'loss', { state: 'absent' }, tip(a))]), {
    outcome: 'proceed',
  });
  // Only the LAST two count: an older pair without progress is history once a boot published.
  assert.deepEqual(bootLoopDecision([boot(1, 'loss', tip(a), tip(a)), boot(2, 'loss', tip(a), tip(a)), boot(3, 'planned-swap', tip(a), tip(b))]), {
    outcome: 'proceed',
  });
});

test('one boot without progress is not a loop, and neither is none', () => {
  assert.deepEqual(bootLoopDecision([]), { outcome: 'proceed' });
  assert.deepEqual(bootLoopDecision([boot(1, 'planned-swap', tip(a), tip(a))]), { outcome: 'proceed' });
});

test('a boot ended by an ordinary return of control (external wait with the gate accepted, completion, failure) is not counted and breaks the sequence', () => {
  assert.deepEqual(bootLoopDecision([boot(1, 'end', tip(a), tip(a)), boot(2, 'end', tip(a), tip(a))]), { outcome: 'proceed' });
  assert.deepEqual(bootLoopDecision([boot(1, 'loss', tip(a), tip(a)), boot(2, 'end', tip(a), tip(a)), boot(3, 'loss', tip(a), tip(a))]), {
    outcome: 'proceed',
  });
});

test('an origin that could not be read proves nothing: the boot is not counted as one without progress', () => {
  const unknown = { state: 'unknown' as const, code: 'GITHUB_QUERY_FAILED' };
  assert.deepEqual(bootLoopDecision([boot(1, 'loss', tip(a), unknown), boot(2, 'loss', tip(a), tip(a))]), { outcome: 'proceed' });
  assert.deepEqual(bootLoopDecision([boot(1, 'loss', tip(a), tip(a)), boot(2, 'loss', unknown, tip(a))]), { outcome: 'proceed' });
});

test('the ledger keeps the boots of the Work in order, one entry per boot, bounded', () => {
  let ledger: BootLedgerEntry[] = [];
  for (let n = 1; n <= 20; n += 1) ledger = rememberBoot(ledger, boot(n, 'end', tip(a), tip(a)));
  assert.equal(ledger.length, 16);
  assert.equal(ledger.at(-1)!.boot, 'boot-20');
  // The same boot recorded again (a retried commit) replaces its entry.
  const again = rememberBoot(ledger, { ...boot(20, 'loss', tip(a), tip(c)) });
  assert.equal(again.length, 16);
  assert.deepEqual([again.at(-1)!.end, again.at(-1)!.endTip], ['loss', tip(c)]);
});

test('V2-14 reads the last two boots that are not Contact losses: a mixed sequence blocks, Contact losses alone do not, and a common end breaks', () => {
  const contact = (n: number, begin: BootLedgerEntry['begin'] = 'start') =>
    boot(n, 'loss', tip(a), tip(a), begin, 'GATE_OBSERVATION_UNAVAILABLE (PRESERVATION_OBSERVATION_FAILED)');
  // Contact losses alone never block with NO_PROGRESS_BETWEEN_BOOTS.
  assert.deepEqual(bootLoopDecision([contact(1), contact(2, 'planned-swap'), contact(3, 'planned-swap')]), { outcome: 'proceed' });
  // A long step, a Contact loss and another long step: the two boots without progress are still the pair.
  const mixed = [
    boot(1, 'loss', tip(a), tip(a), 'start', 'HEAD_NOT_PUBLISHED'),
    contact(2, 'planned-swap'),
    boot(3, 'loss', tip(a), tip(a), 'planned-swap', 'WORKSPACE_MODIFIED'),
  ];
  assert.deepEqual(bootLoopDecision(mixed), { outcome: 'blocked', code: noProgressCode, boots: [mixed[0], mixed[2]], tip: a });
  // One blocked boot and a Contact loss: only one boot without progress remains.
  assert.deepEqual(bootLoopDecision([boot(1, 'loss', tip(a), tip(a), 'start', 'HEAD_NOT_PUBLISHED'), contact(2, 'planned-swap')]), { outcome: 'proceed' });
  // Contact losses around a common end do not hide it: `end` still breaks the sequence.
  assert.deepEqual(
    bootLoopDecision([
      boot(1, 'loss', tip(a), tip(a), 'start', 'HEAD_NOT_PUBLISHED'),
      contact(2, 'planned-swap'),
      boot(3, 'end', tip(a), tip(a), 'planned-swap'),
    ]),
    { outcome: 'proceed' },
  );
  // The last two boots that are not Contact losses are the ones the block names.
  assert.deepEqual(
    noProgressBoots(mixed).map(item => item.boot),
    ['boot-1', 'boot-3'],
  );
});

test('the Contact loss run counts the trailing boots, gives waits of 5, 15 and 45 min, and blocks at the 4th', () => {
  const contact = (n: number, cause = 'GATE_OBSERVATION_UNAVAILABLE (PRESERVATION_OBSERVATION_FAILED)') =>
    boot(n, 'loss', tip(a), tip(a), n === 1 ? 'start' : 'planned-swap', cause);
  assert.deepEqual([0, 1, 2, 3, 4, 5].map(contactLossWait), [null, 300, 900, 2700, null, null]);
  const three = [boot(1, 'loss', tip(a), tip(a), 'start', 'HEAD_NOT_PUBLISHED'), contact(2), contact(3), contact(4)];
  assert.equal(contactLossRun(three), 3);
  assert.deepEqual(contactLostBlock(three), null);
  const four = [contact(1), contact(2, 'SANDBOX_CHANNEL_UNRECOVERABLE'), contact(3), contact(4)];
  assert.equal(contactLossRun(four), 4);
  assert.deepEqual(
    contactLostBlock(four)?.map(item => item.boot),
    ['boot-1', 'boot-2', 'boot-3', 'boot-4'],
  );
  // Any other end resets the run.
  assert.equal(contactLossRun([contact(1), contact(2), boot(3, 'end', tip(a), tip(a), 'planned-swap')]), 0);
  assert.equal(contactLossRun([contact(1), boot(2, 'loss', tip(a), tip(a), 'planned-swap', 'HEAD_NOT_PUBLISHED'), contact(3)]), 1);
});

test('the Contact loss of an ended boot counts the same whether the ledger already has the boot or it enters after the end', () => {
  const contactCause = 'GATE_OBSERVATION_UNAVAILABLE (PRESERVATION_OBSERVATION_FAILED)';
  const before = [boot(1, 'loss', tip(a), tip(a), 'start', 'SANDBOX_CHANNEL_UNRECOVERABLE')];
  assert.deepEqual(contactLossEnding(before, { boot: 'boot-2', endCode: 'WORKER_INTERRUPTED', checkCause: contactCause }), {
    run: 2,
    cause: contactCause,
  });
  assert.deepEqual(
    contactLossEnding([...before, boot(2, 'loss', tip(a), tip(a), 'planned-swap', contactCause)], {
      boot: 'boot-2',
      endCode: 'WORKER_INTERRUPTED',
      checkCause: contactCause,
    }),
    { run: 2, cause: contactCause },
  );
  // The unrecoverable channel is a Contact loss by itself, and a non-contact end of the ended boot is not one.
  assert.deepEqual(contactLossEnding([], { boot: 'boot-1', endCode: 'SANDBOX_CHANNEL_UNRECOVERABLE' }), {
    run: 1,
    cause: 'SANDBOX_CHANNEL_UNRECOVERABLE',
  });
  assert.equal(contactLossEnding(before, { boot: 'boot-2', endCode: 'WORKER_INTERRUPTED', checkCause: 'HEAD_NOT_PUBLISHED' }), null);
  // A boot the ledger recorded as an ordinary end is not a Contact loss, whatever the end code says.
  assert.equal(
    contactLossEnding([boot(1, 'end', tip(a), tip(a), 'start', 'SANDBOX_CHANNEL_UNRECOVERABLE')], { boot: 'boot-1', endCode: 'SANDBOX_CHANNEL_UNRECOVERABLE' }),
    null,
  );
});

test('the block of four Contact losses names the four boots, their causes and the resume command', () => {
  const boots = [
    boot(1, 'loss', tip(a), tip(a), 'start', 'GATE_OBSERVATION_UNAVAILABLE (PRESERVATION_OBSERVATION_FAILED)'),
    boot(2, 'loss', tip(a), tip(a), 'planned-swap', 'SANDBOX_CHANNEL_UNRECOVERABLE'),
    boot(3, 'loss', tip(a), tip(a), 'planned-swap', 'GATE_OBSERVATION_UNAVAILABLE (PRESERVATION_OBSERVATION_FAILED)'),
    boot(4, 'loss', tip(a), tip(a), 'planned-swap', 'SANDBOX_CHANNEL_UNRECOVERABLE'),
  ];
  const impediment = contactLostImpediment({ boots, workId: 'w-1' }, '2026-11-21T10:00:00.000Z');
  assert.deepEqual(
    [impediment.code, impediment.scope, impediment.since, impediment.owner, contactLostCode, contactLossLimit],
    ['SANDBOX_CONTACT_LOST', 'work', '2026-11-21T10:00:00.000Z', 'developer', 'SANDBOX_CONTACT_LOST', 4],
  );
  assert.match(impediment.nextStep, /^Contact lost \(perda de contato\)/);
  assert.ok(impediment.nextStep.includes('boot-1') && impediment.nextStep.includes('boot-4'), impediment.nextStep);
  assert.ok(impediment.nextStep.includes('boot-1 ended by a loss: GATE_OBSERVATION_UNAVAILABLE (PRESERVATION_OBSERVATION_FAILED)'), impediment.nextStep);
  assert.ok(impediment.nextStep.includes('boot-2 ended by a loss: SANDBOX_CHANNEL_UNRECOVERABLE'), impediment.nextStep);
  assert.ok(impediment.nextStep.includes('provider of the adapter') && impediment.nextStep.includes('logs'), impediment.nextStep);
  assert.ok(impediment.nextStep.includes('`factory resume w-1 --request-id <id>`'), impediment.nextStep);
  assert.ok(contactLostImpediment({ boots }, 't').nextStep.includes('factory resume <work> --request-id <id>'));
  assert.equal(bootLossCause({ endCode: 'SANDBOX_CHANNEL_UNRECOVERABLE', checkCause: 'GATE_OBSERVATION_UNAVAILABLE (X)' }), 'SANDBOX_CHANNEL_UNRECOVERABLE');
  assert.equal(bootLossCause({ endCode: 'WORKER_INTERRUPTED', checkCause: 'GATE_OBSERVATION_UNAVAILABLE (X)' }), 'GATE_OBSERVATION_UNAVAILABLE (X)');
  assert.equal(bootLossCause({ endCode: 'WORKER_INTERRUPTED' }), 'WORKER_INTERRUPTED');
});

test('the block names the diagnostic, the two boots and the commit that did not move', () => {
  const impediment = noProgressImpediment(
    { boots: [boot(1, 'loss', tip(a), tip(a)), boot(2, 'loss', tip(a), tip(a))], tip: a, branch: 'factory/3-note' },
    '2026-11-21T10:00:00.000Z',
  );
  assert.deepEqual([impediment.code, impediment.scope, impediment.since], ['NO_PROGRESS_BETWEEN_BOOTS', 'work', '2026-11-21T10:00:00.000Z']);
  assert.match(impediment.nextStep, /^No progress between boots \(sem progresso entre boots\)/);
  assert.ok(
    impediment.nextStep.includes('boot-1') &&
      impediment.nextStep.includes('boot-2') &&
      impediment.nextStep.includes(a) &&
      impediment.nextStep.includes('factory/3-note'),
  );
  assert.match(impediment.nextStep, /no third boot was started/);
});

test('a Contact loss is a loss whose recorded cause is an unavailable observation or an unrecoverable channel', () => {
  for (const cause of [
    'GATE_OBSERVATION_UNAVAILABLE (PRESERVATION_OBSERVATION_FAILED)',
    'GATE_OBSERVATION_UNAVAILABLE (ANOTHER_OBSERVATION)',
    'GATE_OBSERVATION_UNAVAILABLE',
    'SANDBOX_CHANNEL_UNRECOVERABLE',
  ])
    assert.equal(contactLoss(boot(1, 'loss', tip(a), tip(a), 'start', cause)), true, cause);
  for (const entry of [
    boot(1, 'loss', tip(a), tip(a)),
    boot(1, 'loss', tip(a), tip(a), 'start', 'HEAD_NOT_PUBLISHED'),
    boot(1, 'loss', tip(a), tip(a), 'start', 'WORKSPACE_MODIFIED'),
    boot(1, 'loss', tip(a), tip(a), 'start', 'SANDBOX_ENVIRONMENT_ENDED'),
    boot(1, 'loss', tip(a), tip(a), 'start', 'PRESERVATION_GATE_REFUSED'),
    boot(1, 'planned-swap', tip(a), tip(a), 'start', 'GATE_OBSERVATION_UNAVAILABLE (PRESERVATION_OBSERVATION_FAILED)'),
    boot(1, 'end', tip(a), tip(a), 'start', 'SANDBOX_CHANNEL_UNRECOVERABLE'),
  ])
    assert.equal(contactLoss(entry), false, JSON.stringify(entry));
});

test('the cause of a loss is the refusal of the gate with the observation code, or the code the boot ends with', () => {
  assert.equal(
    lossCause({
      refusal: { code: 'GATE_OBSERVATION_UNAVAILABLE', observation: 'PRESERVATION_OBSERVATION_FAILED' },
      code: 'WORKER_INTERRUPTED',
    }),
    'GATE_OBSERVATION_UNAVAILABLE (PRESERVATION_OBSERVATION_FAILED)',
  );
  assert.equal(lossCause({ refusal: { code: 'HEAD_NOT_PUBLISHED' }, code: 'WORKER_INTERRUPTED' }), 'HEAD_NOT_PUBLISHED');
  assert.equal(lossCause({ refusal: null, code: 'SANDBOX_CHANNEL_UNRECOVERABLE' }), 'SANDBOX_CHANNEL_UNRECOVERABLE');
  assert.equal(lossCause({ code: 'SANDBOX_ENVIRONMENT_ENDED' }), 'SANDBOX_ENVIRONMENT_ENDED');
});

test('the two last boots are named by how each ended and its recorded cause, or cause not recorded', () => {
  assert.equal(
    bootEndText(boot(1, 'loss', tip(a), tip(a), 'start', 'GATE_OBSERVATION_UNAVAILABLE (PRESERVATION_OBSERVATION_FAILED)')),
    'boot-1 ended by a loss: GATE_OBSERVATION_UNAVAILABLE (PRESERVATION_OBSERVATION_FAILED)',
  );
  assert.equal(bootEndText(boot(2, 'loss', tip(a), tip(a))), 'boot-2 ended by a loss (cause not recorded)');
  assert.equal(bootEndText(boot(3, 'planned-swap', tip(a), tip(a), 'planned-swap')), 'boot-3 ended by a planned swap (cause not recorded)');
});

test('the swap notice asks the SAME session for the work in progress, names the one push and the time left, and forbids everything else', () => {
  const prompt = swapNoticePrompt({
    branch: 'factory/3-note',
    push: wip,
    secondsLeft: 540,
    interrupted: false,
    pullRequest: false,
  });
  assert.match(prompt, /^Factory notice \(planned boot swap\)/);
  assert.ok(prompt.includes('about 540 seconds'));
  assert.ok(prompt.includes('git -C /workspace/checkout push https://github.com/acme/project.git HEAD:refs/heads/factory/3-note'));
  assert.match(prompt, /same session/i);
  assert.match(prompt, /does not authorize committing secrets/);
  assert.match(prompt, /No pull request is needed/);
  assert.doesNotMatch(prompt, /was interrupted/);
});

test('a call the sandbox interrupted at half the margin is told to the session, with the shorter time left', () => {
  const prompt = swapNoticePrompt({ branch: 'factory/3-note', push: wip, secondsLeft: 280, interrupted: true, pullRequest: true });
  assert.match(prompt, /The call that was running was interrupted/);
  assert.ok(prompt.includes('about 280 seconds'));
  assert.match(prompt, /Do not open, close or edit pull requests/);
});

test('a boot recorded again replaces its entry in a ledger that is not full, and a first boot starts the ledger', () => {
  assert.deepEqual(rememberBoot(null, boot(1, 'loss', tip(a), tip(a))), [boot(1, 'loss', tip(a), tip(a))]);
  assert.deepEqual(rememberBoot([boot(1, 'loss', tip(a), tip(a)), boot(2, 'end', tip(a), tip(b))], boot(1, 'end', tip(a), tip(c))), [
    boot(2, 'end', tip(a), tip(b)),
    boot(1, 'end', tip(a), tip(c)),
  ]);
});

test('boots whose origin could never be read are not boots without progress', () => {
  const unknown = { state: 'unknown' as const, code: 'GITHUB_QUERY_FAILED' };
  assert.deepEqual(bootLoopDecision([boot(1, 'loss', unknown, unknown), boot(2, 'loss', unknown, unknown)]), { outcome: 'proceed' });
});

test('the block says exactly what happened and how the Work tries again', () => {
  const entries = [boot(1, 'loss', tip(a), tip(a), 'start', 'HEAD_NOT_PUBLISHED'), boot(2, 'planned-swap', tip(a), tip(a), 'planned-swap')] as const;
  const text = (tipSha: string | null, workId?: string) =>
    noProgressImpediment({ boots: entries, tip: tipSha, branch: 'factory/3-note', ...(workId ? { workId } : {}) }, 't').nextStep;
  const tail = (work: string) =>
    'The last two boots: boot-1 ended by a loss: HEAD_NOT_PUBLISHED; boot-2 ended by a planned swap (cause not recorded). ' +
    'The usual cause is a single step longer than one boot. Inspect the Work (`factory show`, `factory logs`), change what makes the step indivisible or the boot duration of the ' +
    `sandbox profile, then let the Work try again with \`factory resume ${work} --request-id <id>\` (it returns as one operational recovery and the sequence of ` +
    'boots is counted from zero), or cancel it.';
  const head =
    'No progress between boots (sem progresso entre boots): the last two boots of this Work (boot-1, boot-2) each ended by a planned swap or a loss without any new commit published on factory/3-note';
  assert.equal(text(null), `${head} (the branch does not exist on origin), so no third boot was started. ${tail('<work>')}`);
  assert.equal(text(a, 'w-1'), `${head} (still at ${a}), so no third boot was started. ${tail('w-1')}`);
});

test('the block omits the usual cause of a single long step when either boot is a Contact loss, and names every cause or its absence', () => {
  const contact = noProgressImpediment(
    {
      boots: [
        boot(1, 'loss', tip(a), tip(a), 'start', 'GATE_OBSERVATION_UNAVAILABLE (PRESERVATION_OBSERVATION_FAILED)'),
        boot(2, 'loss', tip(a), tip(a), 'start', 'SANDBOX_CHANNEL_UNRECOVERABLE'),
      ],
      tip: a,
      branch: 'factory/3-note',
    },
    't',
  ).nextStep;
  assert.ok(
    contact.includes('boot-1 ended by a loss: GATE_OBSERVATION_UNAVAILABLE (PRESERVATION_OBSERVATION_FAILED)') &&
      contact.includes('boot-2 ended by a loss: SANDBOX_CHANNEL_UNRECOVERABLE'),
    contact,
  );
  assert.doesNotMatch(contact, /The usual cause is a single step longer than one boot/);
  // An old entry has no cause: the block says so and never invents one.
  const old = noProgressImpediment(
    { boots: [boot(1, 'loss', tip(a), tip(a)), boot(2, 'loss', tip(a), tip(a), 'start', 'SANDBOX_CHANNEL_UNRECOVERABLE')], tip: a, branch: 'factory/3-note' },
    't',
  ).nextStep;
  assert.ok(old.includes('boot-1 ended by a loss (cause not recorded)'), old);
  assert.doesNotMatch(old, /The usual cause is a single step longer than one boot/);
});

test('the swap notice is exactly this text', () => {
  const lines = (interrupted: boolean) => [
    'Factory notice (planned boot swap): this environment reached its rotation margin and will be REPLACED by a new one. You continue afterwards, in this same session, ' +
      'in the new environment. This environment keeps NO disk: whatever is not on the Work branch factory/3-note on origin when it ends is lost.',
    ...(interrupted
      ? [
          'The call that was running was interrupted by the Factory because it did not return in time: its effects may have happened in part. ' +
            'Inspect the state before committing; do not repeat it here.',
        ]
      : []),
    'You have about 12 seconds. Publish your work in progress NOW, in /workspace/checkout, and end your turn; the Factory checks by itself. ' +
      'It accepts only: no uncommitted change, no untracked file that is not ignored, no stash, and HEAD equal to the tip of the Work branch on origin.',
    '- Commit what belongs to the work as work in progress (a WIP commit is fine), delete or ignore what is disposable, and apply or drop every stash.',
    `- Then publish with exactly this command, ALONE as its own bash call (any other push is refused): ${pushCommand(wip)}`,
    '- If origin moved (the push is rejected as non-fast-forward), fetch and integrate the remote tip first, then push again with the same command.',
    '- If nothing is pending and HEAD is already the tip on origin, just end your turn.',
    '- Do not open, close or edit pull requests here.',
    'This procedure does not authorize committing secrets, credentials or data that must not be versioned. If the work cannot be published safely, do not commit it: ' +
      'say what blocks it as your final message and end your turn.',
    'Do not continue the implementation, do not start long commands, do not ask questions and do not hand off for review in this activation. ' +
      'Ignored files, installed packages, caches and Docker data will not exist in the new environment.',
  ];
  for (const interrupted of [false, true])
    assert.equal(swapNoticePrompt({ branch: 'factory/3-note', push: wip, secondsLeft: 12.9, interrupted, pullRequest: true }), lines(interrupted).join('\n'));
});

test('the swap notice of a Publication Execution asks for the verified head with the Publication push and its lease, never a commit', () => {
  const publication = publicationOf(c);
  const prompt = (interrupted: boolean) =>
    swapNoticePrompt({ branch: 'factory/3-note', push: publication, secondsLeft: 12.9, interrupted, pullRequest: false });
  assert.equal(
    prompt(false),
    [
      'Factory notice (planned boot swap): this environment reached its rotation margin and will be REPLACED by a new one. You continue afterwards, in this same session, ' +
        'in the new environment. This environment keeps NO disk: whatever is not on the Work branch factory/3-note on origin when it ends is lost.',
      'You have about 12 seconds. Put the verified commit on origin NOW, in /workspace/checkout, and end your turn; the Factory checks by itself. ' +
        'It accepts only: no uncommitted change, no untracked file that is not ignored, no stash, and HEAD equal to the tip of the Work branch on origin.',
      `- This Execution only publishes the verified commit ${b}: do not commit, amend, rebase or reset anything, and keep HEAD at ${b}. ` +
        'Restore every modified file, remove every untracked file that is not ignored and drop every stash.',
      `- If the Work branch on origin is not at ${b} yet, publish it with exactly this command, ALONE as its own bash call (any other push is refused): ${pushCommand(publication)}`,
      `- That push replaces the Work branch only while origin is still at ${c}, the tip the Factory recorded for this publication. ` +
        'If it is rejected, never fetch to retry with another lease: end your turn; the Factory decides.',
      '- Do not open, close or edit pull requests here.',
      '- If nothing is pending and HEAD is already the tip on origin, just end your turn.',
      'Do not continue the implementation, do not start long commands, do not ask questions and do not hand off for review in this activation. ' +
        'Ignored files, installed packages, caches and Docker data will not exist in the new environment.',
    ].join('\n'),
  );
  assert.match(prompt(true), /Inspect the state before publishing; do not repeat it here\./);
  assert.match(
    swapNoticePrompt({
      branch: 'factory/3-note',
      push: { ...publication, expected: null },
      secondsLeft: 12,
      interrupted: false,
      pullRequest: false,
    }),
    /replaces the Work branch only while the Work branch does not exist on origin,/,
  );
});

test('the continuation after a swap is exactly this text, and names an interrupted call', () => {
  const base = [
    'continue',
    'Factory continuation of the SAME session after a planned boot swap: your work in progress was published and confirmed, the earlier environment ended and you are now in the ' +
      'new one described by the notice above. Continue the work where you left it; rebuild what you need (dependencies, caches, containers).',
  ];
  assert.equal(swapContinuationPrompt({ interrupted: false }), base.join('\n'));
  assert.equal(
    swapContinuationPrompt({ interrupted: true }),
    [...base, 'A call was interrupted before the swap: inspect the current state before repeating it, and prefer a form of it that fits in one boot.'].join(
      '\n',
    ),
  );
});

// The clock of the boots of one Execution and its planned swap, through `bootRotation` over doubles of every effect. The log keeps every
// call in order; the fake monotonic clock advances by what each wait asks for.
type Session = NonNullable<Parameters<SwapEffects['gate']>[1]['session']>;
type Handle = Awaited<ReturnType<SwapEffects['activateSuccessor']>>;
type Completion = Awaited<Handle['completed']>;
type Grant = NonNullable<ReturnType<SwapEffects['credential']>>;
const ref = <T>(value: string) => value as unknown as T;
const sessionOf = (name: string, profile = 'working'): Session => ({ ref: name, profile }) as unknown as Session;
const grant = { metadata: {}, delivery: { token: 't' } } as unknown as Grant;
const at = '2026-12-09T10:00:00.000Z';
const confirmed = { status: 'success', cessationConfirmed: true, termination: 'unconfirmed', guestFinalization: 'observed' } as const;
const tipText = (tip: BootLedgerEntry['startTip']) => (tip.state === 'present' ? tip.sha.slice(0, 1) : tip.state === 'unknown' ? tip.code : 'absent');
const flush = () => new Promise(resolve => setImmediate(resolve));

type RotationWorld = {
  noBoot?: true;
  delivery?: { status: 'delivered' } | { status: 'failure'; code: string } | Error;
  /** Undefined: the sandbox cannot interrupt a call. */
  interrupt?: { status: 'interrupted'; calls: number } | { status: 'unavailable'; code: string } | Error;
  stops?: (typeof confirmed | { status: 'indeterminate'; code: string; cessationConfirmed: false } | Error)[];
  tip?: OriginRead | Error;
  ledger?: ReturnType<typeof bootLoopDecision> | 'stale';
  /** Waits that never end on their own (they end with their signal). */
  holdClock?: true;
  /** How far each wait of the boot clock advances the clock, in order (`hold`: it ends with its signal); then each wait is exact. */
  wakes?: (number | 'hold')[];
};

function rotationOver(world: RotationWorld = {}) {
  const log: string[] = [];
  const state: { now: number; own: ReturnType<BootClockEffects['own']>; hold: boolean; waits: number[]; nextSteps: string[] } = {
    now: 0,
    own: world.noBoot ? null : { environment: ref<never>('env-1'), boot: ref<never>('boot-1') },
    hold: world.holdClock ?? false,
    waits: [],
    nextSteps: [],
  };
  const wakes = [...(world.wakes ?? [])];
  const scope = new AbortController();
  const effects: BootClockEffects = {
    monotonic: () => state.now,
    sleep: (ms, signal) =>
      new Promise((resolve, reject) => {
        state.waits.push(ms);
        const wake = wakes.shift() ?? (state.hold ? 'hold' : ms);
        if (wake === 'hold') return signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
        state.now += wake;
        resolve();
      }),
    own: () => state.own,
    deliver: async (worker, directive) => {
      log.push(`deliver ${worker} ${directive.kind}`);
      if (world.delivery instanceof Error) throw world.delivery;
      return world.delivery ?? { status: 'delivered' };
    },
    interruptCalls: input => {
      if (world.interrupt === undefined) return undefined;
      log.push(`interrupt ${input.boot as unknown as string} ${input.invocationId}`);
      return world.interrupt instanceof Error ? Promise.reject(world.interrupt) : Promise.resolve(world.interrupt);
    },
    channelReport: async () => {
      log.push('channel report');
    },
    stop: async input => {
      log.push(`stop ${input.boot as unknown as string} ${input.reason}`);
      const next = world.stops?.shift() ?? confirmed;
      if (next instanceof Error) throw next;
      return next;
    },
    durationReached: () => log.push('duration reached'),
    readTip: async () => {
      log.push('read tip');
      if (world.tip instanceof Error) throw world.tip;
      return world.tip ?? { kind: 'observed', branch: { state: 'present', sha: c }, comparison: null };
    },
    endSwap: async outcome => {
      await new Promise(resolve => setImmediate(resolve));
      log.push(`end swap ${outcome.status} ${outcome.code}`);
    },
    recordBootEnd: async entry => {
      await new Promise(resolve => setImmediate(resolve));
      log.push(
        `ledger ${entry.boot} ${entry.executionId} ${entry.begin}->${entry.end} ${tipText(entry.startTip)}..${tipText(entry.endTip)} ${entry.at}${entry.cause ? `:${entry.cause}` : ''}`,
      );
      return world.ledger ?? { outcome: 'proceed' };
    },
    at: () => at,
    observe: (event, reasons = []) => log.push(`observe ${event} ${reasons.join(',')}`.trim()),
  };
  const rotation = bootRotation({
    schedule: bootSchedule({ maxSeconds: 100, rotationMarginSeconds: 20 }),
    executionId: 'exec-1',
    branch: 'factory/work-1',
    checkoutPath: '/workspace/checkout',
    scope: scope.signal,
    effects,
  });
  return { rotation, log, state, scope };
}

type SwapWorld = {
  begun?: 'begun' | 'stale';
  credentials?: (Grant | undefined)[];
  noticeRecord?: 'recorded' | 'stale';
  notice?: Completion | Error;
  gate?: 'accepted' | 'lost' | 'stale';
  /** What the gate leaves as the session that returned control. */
  gated?: Session | null;
  preserved?: { commit: string; branch: string } | null;
  origin?: OriginRead;
  starts?: Awaited<ReturnType<SwapEffects['start']>>[];
  startWait?: 'recorded' | 'stale';
  completed?: 'completed' | 'stale';
  continuation?: 'recorded' | 'stale';
  interrupted?: boolean;
  successorStart?: Error;
  /** Runs when the notice is activated. */
  onNotice?: () => void;
};

function swapOver(over: ReturnType<typeof rotationOver>, world: SwapWorld = {}) {
  const { log, state } = over;
  let ids = 0;
  const prompts: string[] = [];
  const handle = (worker: string, completed: Completion | Error, started?: Error): Handle =>
    ({
      worker,
      started: started ? Promise.reject(started) : Promise.resolve({}),
      completed: completed instanceof Error ? Promise.reject(completed) : Promise.resolve(completed),
      close: () => log.push(`close ${worker}`),
    }) as unknown as Handle;
  const fx: SwapEffects = {
    beginSwap: async input => (log.push(`begin swap ${input.fromBoot} ${input.yieldedInvocationId} ${input.interrupted}`), world.begun ?? 'begun'),
    invocationId: () => 'inv-1',
    setInvocation: id => log.push(`invocation ${id}`),
    newId: () => `id-${++ids}`,
    activity: async event => {
      log.push(`activity ${event}`);
    },
    credential: () => (world.credentials?.length ? world.credentials.shift() : grant),
    pullRequest: async () => (log.push('read pull request'), false),
    recordNotice: async notice => (
      log.push(`notice ${notice.invocationId} ${notice.status ?? 'launched'} ${notice.code ?? ''}`.trim()),
      world.noticeRecord ?? 'recorded'
    ),
    checkStop: () => log.push('check stop'),
    interrupted: () => world.interrupted ?? false,
    activateNotice: async input => {
      log.push(`activate notice ${input.boot as unknown as string} ${input.invocationId} ${(input.session as unknown as { ref: string }).ref}`);
      // Written for the push the notice of an ordinary Execution receives.
      prompts.push(input.prompt(wipPush({ branch: 'factory/work-1', head: a, remote: 'https://github.com/o/r.git' })));
      world.onNotice?.();
      if (world.notice instanceof Error) throw world.notice;
      return handle('notice-worker', world.notice ?? ({ status: 'success', session: sessionOf('after-notice', 'notice') } as Completion));
    },
    activateSuccessor: async input => {
      log.push(
        `activate successor ${input.boot as unknown as string} ${input.invocationId} ${(input.session as unknown as { ref: string }).ref} ${input.first}`,
      );
      prompts.push(input.prompt);
      return handle('successor', { status: 'success' } as Completion, world.successorStart);
    },
    attach: async worker => {
      log.push(`attach ${worker}`);
    },
    wait: promise => promise,
    renewWhile: promise => (log.push('renew'), promise),
    gate: async (occasion, returned) => {
      log.push(`gate ${occasion} ${(returned.session as unknown as { ref: string } | null)?.ref ?? 'none'}`);
      if (world.gated !== undefined) returned.session = world.gated;
      return world.gate ?? 'accepted';
    },
    endAsLoss: async code => {
      log.push(`end as loss ${code}`);
    },
    preservation: async () =>
      (world.preserved === undefined ? { commit: a, branch: 'factory/work-1' } : world.preserved) as Awaited<ReturnType<SwapEffects['preservation']>>,
    unwatch: () => log.push('unwatch'),
    hold: async (code, nextStep, detail) => {
      state.nextSteps.push(nextStep);
      log.push(`hold ${code} ${detail ?? ''}`.trim());
    },
    settleHeld: async basis => {
      log.push(`settle held ${basis}`);
    },
    stopTimeout: () => log.push('stop timeout'),
    recordEnd: async (code, session) => log.push(`end ${code} ${(session as unknown as { ref: string } | null)?.ref ?? 'none'}`),
    withdraw: async () => {
      log.push('withdraw');
    },
    release: async () => log.push('release'),
    start: async commit => {
      log.push(`start ${commit.slice(0, 1)} at ${state.now}`);
      return world.starts?.shift() ?? { status: 'success', boot: ref<never>('boot-2') };
    },
    recordStartWait: async input => (log.push(`start wait ${input.code} ${input.attempt} ${input.waitSeconds}`), world.startWait ?? 'recorded'),
    capacitySleep: async ms => {
      log.push(`capacity sleep ${ms}`);
    },
    booted: boot => {
      log.push(`booted ${boot as unknown as string}`);
      state.own = { environment: ref<never>('env-1'), boot };
    },
    readFrom: async commit => (log.push(`read origin from ${commit.slice(0, 1)}`), world.origin ?? { kind: 'observed', branch: tip(a), comparison: null }),
    completeSwap: async input => (log.push(`complete swap ${input.fromBoot}->${input.toBoot} ${input.commit.slice(0, 1)}`), world.completed ?? 'completed'),
    rounds: async () => ({ first: 3, findings: [] }),
    recordContinuation: async input => (
      log.push(`continuation ${input.boot} ${input.invocationId} ${input.bootNotice ? `notice ${JSON.stringify(input.bootNotice)}` : 'no notice'}`),
      world.continuation ?? 'recorded'
    ),
  };
  return { fx, prompts };
}
const yielded = { session: sessionOf('working') };

test('the swap becomes due at the margin, the call in flight is interrupted with half the margin left, and the boot ends at its maximum duration', async () => {
  const { rotation, log } = rotationOver({ interrupt: { status: 'interrupted', calls: 2 } });
  rotation.starting(tip(a), a);
  rotation.working({ worker: 'w1', invocationId: 'inv-1' });
  rotation.arm();
  await flush();
  assert.deepEqual(log, [
    'deliver w1 boot-swap',
    'observe boot-swap-requested delivered',
    'interrupt boot-1 inv-1',
    'observe boot-swap-call-interrupted 2',
    'duration reached',
  ]);
});

test('a yield that was not delivered is asked again with half the margin left, and an interruption that cut nothing is not told to the session', async () => {
  for (const interrupt of [{ status: 'interrupted' as const, calls: 0 }, { status: 'unavailable' as const, code: 'NOT_RUNNING' }, new Error('down')]) {
    const over = rotationOver({ delivery: { status: 'failure', code: 'WORKER_NOT_STARTED' }, interrupt });
    over.rotation.working({ worker: 'w1', invocationId: 'inv-1' });
    over.rotation.arm();
    await flush();
    const reported = interrupt instanceof Error ? 'INTERRUPTION_FAILED' : interrupt.status === 'interrupted' ? '0' : interrupt.code;
    assert.deepEqual(over.log, [
      'deliver w1 boot-swap',
      'observe boot-swap-requested WORKER_NOT_STARTED',
      'deliver w1 boot-swap',
      'observe boot-swap-requested WORKER_NOT_STARTED',
      'interrupt boot-1 inv-1',
      `observe boot-swap-call-interrupted ${reported}`,
      'duration reached',
    ]);
    const { fx } = swapOver(over, { begun: 'stale' });
    await over.rotation.swap(yielded, fx);
    assert.equal(over.log.at(-2), 'begin swap boot-1 inv-1 false');
  }
});

test('a delivery that throws counts as unconfirmed, and nothing is interrupted without a working session or a sandbox that can', async () => {
  const thrown = rotationOver({ delivery: new Error('channel down') });
  thrown.rotation.working({ worker: 'w1', invocationId: 'inv-1' });
  thrown.rotation.arm();
  await flush();
  assert.deepEqual(thrown.log.slice(0, 2), ['deliver w1 boot-swap', 'observe boot-swap-requested DELIVERY_UNCONFIRMED']);
  assert.equal(thrown.log.at(-1), 'duration reached');
  const idle = rotationOver({ interrupt: { status: 'interrupted', calls: 1 } });
  idle.rotation.arm();
  await flush();
  assert.deepEqual(idle.log, ['duration reached']);
  const unable = rotationOver();
  unable.rotation.working({ worker: 'w1', invocationId: 'inv-1' });
  unable.rotation.arm();
  await flush();
  assert.deepEqual(unable.log, ['deliver w1 boot-swap', 'observe boot-swap-requested delivered', 'duration reached']);
  const bootless = rotationOver({ noBoot: true, interrupt: { status: 'interrupted', calls: 1 } });
  bootless.rotation.working({ worker: 'w1', invocationId: 'inv-1' });
  bootless.rotation.arm();
  await flush();
  assert.deepEqual(bootless.log, ['deliver w1 boot-swap', 'observe boot-swap-requested delivered', 'duration reached']);
});

test('a working session that starts after the swap became due is asked at once; none is asked before the margin or once it ended', async () => {
  const over = rotationOver({ holdClock: true });
  over.rotation.working({ worker: 'w1', invocationId: 'inv-1' });
  over.rotation.arm();
  await flush();
  assert.deepEqual(over.log, []);
  const due = rotationOver();
  due.rotation.arm();
  await flush();
  due.rotation.working({ worker: 'w2', invocationId: 'inv-2' });
  await flush();
  due.rotation.working(null);
  await flush();
  assert.deepEqual(due.log, ['duration reached', 'deliver w2 boot-swap', 'observe boot-swap-requested delivered']);
  // Already asked: the same working session is not asked twice.
  const asked = rotationOver({ holdClock: true });
  asked.rotation.working({ worker: 'w1', invocationId: 'inv-1' });
  asked.rotation.arm();
  await flush();
  asked.rotation.disarm();
  asked.rotation.working(null);
  await flush();
  assert.deepEqual(asked.log, []);
});

test('the boot clock stops with its boot, with a new arming and with the scope of the Execution', async () => {
  for (const end of ['disarm', 'stop', 'scope', 'rearm'] as const) {
    const over = rotationOver();
    over.rotation.working({ worker: 'w1', invocationId: 'inv-1' });
    over.rotation.arm();
    if (end === 'disarm') over.rotation.disarm();
    if (end === 'stop') await over.rotation.stop('ended');
    if (end === 'scope') over.scope.abort();
    if (end === 'rearm') over.rotation.arm();
    await flush();
    assert.equal(over.log.filter(line => line === 'duration reached').length, end === 'rearm' ? 1 : 0, end);
  }
});

test('each wait of the boot clock is what is left of the boot, from the moment its start was requested', async () => {
  const over = rotationOver();
  over.state.now = 5_000;
  over.rotation.starting(tip(a), a);
  over.state.now = 7_000;
  over.rotation.arm();
  await flush();
  assert.equal(over.state.now, 105_000);
  assert.deepEqual(over.state.waits, [78_000, 10_000, 10_000]);
  assert.deepEqual(over.log, ['duration reached']);
  // A wait that ends early is followed by one for what is left.
  const early = rotationOver({ wakes: [40_000] });
  early.state.now = 5_000;
  early.rotation.starting(tip(a), a);
  early.state.now = 7_000;
  early.rotation.arm();
  await flush();
  assert.deepEqual(early.state.waits, [78_000, 38_000, 10_000, 10_000]);
});

test('a new arming starts the next boot clean: the swap is not due, no yield is pending and no call is interrupted', async () => {
  const over = rotationOver({ interrupt: { status: 'interrupted', calls: 1 } });
  over.rotation.working({ worker: 'w1', invocationId: 'inv-1' });
  over.rotation.arm();
  await flush();
  // Armed again for the same working session: it is asked again at the new margin.
  over.rotation.starting(tip(a), a);
  over.rotation.arm();
  await flush();
  assert.equal(over.log.filter(line => line === 'deliver w1 boot-swap').length, 2);
  over.state.hold = true;
  over.rotation.starting(tip(a), a);
  over.rotation.arm();
  over.rotation.working({ worker: 'w2', invocationId: 'inv-2' });
  await flush();
  assert.ok(!over.log.includes('deliver w2 boot-swap'));
  const { fx } = swapOver(over, { begun: 'stale' });
  await over.rotation.swap(yielded, fx);
  assert.equal(over.log.at(-2), 'begin swap boot-1 inv-1 false');
});

test('a clock stopped before half the margin interrupts nothing and does not end the boot', async () => {
  const over = rotationOver({ interrupt: { status: 'interrupted', calls: 1 }, wakes: [80_000, 'hold'] });
  over.rotation.working({ worker: 'w1', invocationId: 'inv-1' });
  over.rotation.arm();
  await flush();
  over.rotation.disarm();
  await flush();
  assert.deepEqual(over.log, ['deliver w1 boot-swap', 'observe boot-swap-requested delivered']);
});

test('a boot that ceased in a swap is the new boot once it started; none ceased before', async () => {
  const over = rotationOver({ holdClock: true });
  assert.equal(over.rotation.ceased, false);
  assert.equal(over.rotation.startCommit, null);
});

test('stopping the own boot reads the channel report first, and a stop that fails is indeterminate; without a boot nothing is stopped', async () => {
  const over = rotationOver({ stops: [new Error('down')] });
  assert.deepEqual(await over.rotation.stop('builder execution ended'), { status: 'indeterminate', cessationConfirmed: false, code: 'STOP_UNAVAILABLE' });
  assert.deepEqual(over.log, ['channel report', 'stop boot-1 builder execution ended']);
  assert.deepEqual(await rotationOver().rotation.stop('x'), confirmed);
  const bootless = rotationOver({ noBoot: true });
  assert.equal(await bootless.rotation.stop('x'), undefined);
  assert.deepEqual(bootless.log, []);
});

test('an ordinary end of the boot enters the ledger without reading origin; a lost one reads the tip and ends an open swap as lost', async () => {
  const ordinary = rotationOver();
  ordinary.rotation.starting(tip(a), a);
  await ordinary.rotation.noteEnd('end');
  assert.deepEqual(ordinary.log, [`ledger boot-1 exec-1 start->end a..ORIGIN_NOT_READ ${at}`]);
  const lost = rotationOver();
  await lost.rotation.noteEnd('loss');
  assert.deepEqual(lost.log, [
    'read tip',
    'end swap lost SANDBOX_ENVIRONMENT_ENDED',
    `ledger boot-1 exec-1 start->loss ORIGIN_NOT_READ..c ${at}:SANDBOX_ENVIRONMENT_ENDED`,
  ]);
  const coded = rotationOver({ tip: { kind: 'unavailable', code: 'ORIGIN_NOT_READ_X' } });
  await coded.rotation.noteEnd('loss', {
    code: 'PRESERVATION_GATE_REFUSED',
    refusal: { code: 'GATE_OBSERVATION_UNAVAILABLE', observation: 'PRESERVATION_OBSERVATION_FAILED' },
  });
  assert.deepEqual(coded.log.slice(1), [
    'end swap lost PRESERVATION_GATE_REFUSED',
    `ledger boot-1 exec-1 start->loss ORIGIN_NOT_READ..ORIGIN_NOT_READ_X ${at}:GATE_OBSERVATION_UNAVAILABLE (PRESERVATION_OBSERVATION_FAILED)`,
  ]);
  const failed = rotationOver({ tip: new Error('down') });
  await failed.rotation.noteEnd('loss');
  assert.equal(failed.log.at(-1), `ledger boot-1 exec-1 start->loss ORIGIN_NOT_READ..ORIGIN_READ_FAILED ${at}:SANDBOX_ENVIRONMENT_ENDED`);
  const bootless = rotationOver({ noBoot: true });
  await bootless.rotation.noteEnd('loss');
  assert.deepEqual(bootless.log, []);
});

test('the planned swap that is due: notice, gate, confirmed cessation, ledger, new boot at the tip, and the same session continues; the timeout keeps running', async () => {
  const over = rotationOver({ interrupt: { status: 'interrupted', calls: 1 }, holdClock: true });
  over.state.now = 10_000;
  over.rotation.starting(tip(b), b);
  const { fx, prompts } = swapOver(over);
  over.state.now = 30_000;
  const result = await over.rotation.swap(yielded, fx);
  assert.equal(result.kind, 'continued');
  assert.equal(result.kind === 'continued' && result.firstRound, 3);
  assert.equal(result.kind === 'continued' && result.handle.worker, 'successor');
  assert.deepEqual(over.log, [
    'begin swap boot-1 inv-1 false',
    'activity boot-swap-due',
    'observe boot-swap-due',
    'read pull request',
    'notice id-1 launched',
    'check stop',
    'activate notice boot-1 id-1 working',
    'attach notice-worker',
    'activity boot-swap-notice-started',
    'renew',
    'notice id-1 completed',
    'close notice-worker',
    'gate planned-swap after-notice',
    'unwatch',
    'channel report',
    'renew',
    'stop boot-1 planned-swap',
    `ledger boot-1 exec-1 start->planned-swap b..a ${at}`,
    'read origin from a',
    'check stop',
    'start a at 30000',
    'renew',
    'booted boot-2',
    'complete swap boot-1->boot-2 a',
    `continuation boot-2 id-2 notice ${JSON.stringify({ boot: 'boot-2', previousBoot: 'boot-1', startCommit: a, confirmed: a, commits: 0, restored: [], lost: false })}`,
    'invocation id-2',
    'check stop',
    'activate successor boot-2 id-2 after-notice 3',
    'attach successor',
    'activity boot-swap-continued',
    'observe boot-swapped boot-2',
  ]);
  assert.ok(!over.log.includes('stop timeout'));
  assert.match(prompts[0]!, /You have about 80 seconds/);
  // The new boot's clock is armed from the request of its start.
  assert.deepEqual(over.state.waits, [80_000]);
  assert.doesNotMatch(prompts[0]!, /interrupted by the Factory/);
  // The fixed new-boot notice first (the boot changed), then the continuation of the same session.
  assert.ok(prompts[1]!.startsWith('Factory notice (new boot)'));
  assert.ok(prompts[1]!.includes(`Starting commit: ${a} (the tip of factory/work-1 on origin, checked out in /workspace/checkout)`));
  assert.ok(prompts[1]!.endsWith(`\n\n${swapContinuationPrompt({ interrupted: false })}`));
  // The new boot is the Execution's own: its start, commit and the boot clock are the new boot's.
  assert.equal(over.rotation.ceased, false);
  assert.equal(over.rotation.startCommit, a);
  await over.rotation.noteEnd('end');
  assert.equal(over.log.at(-1), `ledger boot-2 exec-1 planned-swap->end a..ORIGIN_NOT_READ ${at}`);
});

test('the notice tells an interrupted call, and the continuation without a new-boot notice when the boot is the same', async () => {
  const over = rotationOver({ interrupt: { status: 'interrupted', calls: 1 } });
  over.rotation.working({ worker: 'w1', invocationId: 'inv-1' });
  over.rotation.arm();
  await flush();
  over.log.length = 0;
  const { fx, prompts } = swapOver(over, { starts: [{ status: 'success', boot: ref<never>('boot-1') }] });
  await over.rotation.swap(yielded, fx);
  assert.equal(over.log[0], 'begin swap boot-1 inv-1 true');
  assert.equal(over.log[2], 'observe boot-swap-due CALL_INTERRUPTED');
  assert.match(prompts[0]!, /interrupted by the Factory/);
  assert.match(prompts[0]!, /You have about 0 seconds/);
  assert.ok(over.log.includes('continuation boot-1 id-2 no notice'));
  // The new boot's clock runs too: the call of the session still working there is interrupted again.
  await flush();
  assert.equal(over.log.filter(line => line.startsWith('interrupt ')).length, 1);
  assert.match(prompts[1]!, /^continue\n/);
  assert.match(prompts[1]!, /A call was interrupted before the swap/);
});

test('the swap is abandoned when the swap record or the continuation went stale: the new boot is stopped', async () => {
  for (const world of [{ completed: 'stale' as const }, { continuation: 'stale' as const }]) {
    const over = rotationOver({ holdClock: true });
    const { fx } = swapOver(over, world);
    assert.deepEqual(await over.rotation.swap(yielded, fx), { kind: 'return' });
    assert.deepEqual(over.log.slice(-3), ['observe stale', 'channel report', 'stop boot-2 boot swap abandoned']);
    assert.ok(!over.log.some(line => line.startsWith('activate successor')));
  }
});

test('the rechecks of an unconfirmed cessation wait longer each time and stop at the service deadline of the boot, its maximum duration plus the delete slack', () => {
  const schedule = bootSchedule({ maxSeconds: 100, rotationMarginSeconds: 20 });
  // The deadline is 100 s + 300 s after the start of the boot.
  assert.deepEqual(
    [0, 1, 2, 3, 4, 9].map(attempt => cessationRecheckWait(attempt, 0, schedule)),
    [15000, 30000, 60000, 120000, 300000, 300000],
  );
  // A wait that would cross the deadline ends at it; at or past the deadline nothing is checked any more.
  assert.equal(cessationRecheckWait(4, 225000, schedule), 175000);
  assert.equal(cessationRecheckWait(0, 399999, schedule), 1);
  assert.equal(cessationRecheckWait(0, 400000, schedule), null);
  assert.equal(cessationRecheckWait(0, 500000, schedule), null);
});

const unconfirmed = (code: string) => ({ status: 'indeterminate' as const, code, cessationConfirmed: false as const });
/** What the hold tells the Operator: the rechecks until the service deadline, then the next controller boot; no ticket. */
const assertHeldNextStep = (nextSteps: string[]) => {
  assert.equal(nextSteps.length, 1);
  assert.match(nextSteps[0]!, /no new boot was started \(never two boots of one Work at once\)/);
  assert.match(nextSteps[0]!, /checks the cessation again until the service deadline of that boot/);
  assert.match(nextSteps[0]!, /a substitute resumes the work from origin through the queue/);
  assert.match(nextSteps[0]!, /until the next controller boot reconciles the hold/);
  assert.doesNotMatch(nextSteps[0]!, /ticket/);
};

test('the end of the boot without confirmed cessation holds the Execution and checks it again until a later stop confirms it: the hold settles, no ledger and no new boot', async () => {
  const over = rotationOver({ stops: [unconfirmed('CESSATION_NOT_CONFIRMED'), unconfirmed('CESSATION_NOT_CONFIRMED'), new Error('down')] });
  const { fx } = swapOver(over);
  assert.deepEqual(await over.rotation.swap(yielded, fx), { kind: 'return' });
  assert.deepEqual(over.log.slice(over.log.indexOf('stop boot-1 planned-swap') - 2), [
    'channel report',
    'renew',
    'stop boot-1 planned-swap',
    // The swap's end keeps what the stop answered.
    'end swap held BOOT_SWAP_CESSATION_UNCONFIRMED:CESSATION_NOT_CONFIRMED',
    'hold BOOT_SWAP_CESSATION_UNCONFIRMED',
    // Held: the Execution timeout no longer runs, and each recheck asks the end again, without the Builder's grant.
    'stop timeout',
    'stop boot-1 planned-swap',
    'observe boot-swap-cessation-recheck CESSATION_NOT_CONFIRMED',
    'stop boot-1 planned-swap',
    'observe boot-swap-cessation-recheck STOP_UNAVAILABLE',
    'stop boot-1 planned-swap',
    'observe boot-swap-cessation-recheck confirmed',
    'settle held planned-swap-ceased-late',
  ]);
  assert.deepEqual(over.state.waits, [15000, 30000, 60000]);
  assertHeldNextStep(over.state.nextSteps);
  assert.ok(!over.log.some(line => line.startsWith('ledger') || line.startsWith('start ')), 'no ledger entry and no new boot');
  assert.equal(over.rotation.ceased, true);
});

const never = () => Array.from({ length: 12 }, () => unconfirmed('CESSATION_NOT_CONFIRMED'));

test('a cessation never confirmed is checked until the service deadline of the boot and the hold stays', async () => {
  const over = rotationOver({ stops: never() });
  assert.deepEqual(await over.rotation.swap(yielded, swapOver(over).fx), { kind: 'return' });
  // From the start of the boot (0) to its deadline (400 s): the last wait ends at the deadline, and nothing is checked after it.
  assert.deepEqual(over.state.waits, [15000, 30000, 60000, 120000, 175000]);
  assert.equal(over.state.now, 400000);
  assert.equal(over.log.filter(line => line === 'stop boot-1 planned-swap').length, 6);
  assert.ok(!over.log.some(line => line.startsWith('settle held')));
  assert.equal(over.rotation.ceased, false);
});

test('the owner stop or the interruption of the Execution ends the rechecks at once and leaves the hold for the next controller boot', async () => {
  const stopped = rotationOver({ stops: never(), wakes: ['hold'] });
  const swapped = stopped.rotation.swap(yielded, swapOver(stopped).fx);
  for (let turn = 0; turn < 50 && !stopped.state.waits.length; turn += 1) await flush();
  assert.equal(stopped.state.waits.length, 1, 'the first recheck is waiting');
  stopped.scope.abort();
  assert.deepEqual(await swapped, { kind: 'return' });
  assert.equal(stopped.log.filter(line => line === 'stop boot-1 planned-swap').length, 1);
  assert.ok(!stopped.log.some(line => line.startsWith('settle held')));
});

test('the end of the boot with confirmed cessation that the ledger blocks ends the Execution without a boot', async () => {
  const boot0 = boot(0, 'loss', tip(a), tip(a));
  const boot1 = boot(1, 'loss', tip(a), tip(a));
  const blocked = rotationOver({ ledger: { outcome: 'blocked', code: noProgressCode, boots: [boot0, boot1], tip: a } });
  const blockedFx = swapOver(blocked).fx;
  assert.deepEqual(await blocked.rotation.swap(yielded, blockedFx), { kind: 'return' });
  assert.deepEqual(blocked.log.slice(-7), [
    `ledger boot-1 exec-1 start->planned-swap ORIGIN_NOT_READ..a ${at}`,
    'stop timeout',
    `end swap blocked ${noProgressCode}`,
    `end ${noProgressCode} after-notice`,
    'withdraw',
    'release',
    `observe boot-swap-blocked ${noProgressCode}`,
  ]);
  assert.equal(blocked.rotation.ceased, true);
  // A stale ledger does not block.
  const stale = rotationOver({ ledger: 'stale' });
  assert.equal((await stale.rotation.swap(yielded, swapOver(stale).fx)).kind, 'continued');
});

test('without the preserved session nothing is noticed and nothing continues: the Execution ends without a boot', async () => {
  const over = rotationOver();
  const { fx } = swapOver(over);
  await over.rotation.swap({}, fx);
  assert.ok(!over.log.some(line => line.startsWith('activate notice')));
  assert.ok(over.log.includes('gate planned-swap none'));
  assert.deepEqual(over.log.slice(-4), [
    'end BOOT_SWAP_SESSION_NOT_PRESERVED none',
    'withdraw',
    'release',
    'observe boot-swap-failed BOOT_SWAP_SESSION_NOT_PRESERVED',
  ]);
  // #789: why the owner did not observe the session the work yielded is in the end of the swap, not only that it was not preserved.
  const refused = rotationOver();
  await refused.rotation.swap({ sessionRefusal: 'SESSION_TOOLS_CONTRADICT_LAUNCH' }, swapOver(refused).fx);
  assert.deepEqual(refused.log.slice(-6), [
    'stop timeout',
    'end swap failed BOOT_SWAP_SESSION_NOT_PRESERVED:SESSION_TOOLS_CONTRADICT_LAUNCH',
    'end BOOT_SWAP_SESSION_NOT_PRESERVED none',
    'withdraw',
    'release',
    'observe boot-swap-failed BOOT_SWAP_SESSION_NOT_PRESERVED:SESSION_TOOLS_CONTRADICT_LAUNCH',
  ]);
  // The session the gate left is the one that continues.
  const gated = rotationOver({ holdClock: true });
  await gated.rotation.swap({}, swapOver(gated, { gated: sessionOf('gate-session') }).fx);
  assert.ok(gated.log.includes('activate successor boot-2 id-1 gate-session 3'));
});

test('the gate decides before any stop: lost ends the boot as a loss, stale or unrecorded leaves the swap held', async () => {
  const cases = [
    { world: { gate: 'lost' as const }, last: 'end as loss PRESERVATION_GATE_REFUSED' },
    { world: { gate: 'stale' as const }, last: 'end swap held STALE' },
    { world: { preserved: null }, last: 'end swap held PRESERVATION_NOT_RECORDED' },
  ];
  for (const { world, last } of cases) {
    const over = rotationOver();
    assert.deepEqual(await over.rotation.swap(yielded, swapOver(over, world).fx), { kind: 'return' });
    assert.equal(over.log.at(-1), last);
    assert.ok(!over.log.some(line => line.startsWith('stop ')));
  }
});

test('a swap record that went stale ends the swap before anything else', async () => {
  const over = rotationOver();
  assert.deepEqual(await over.rotation.swap(yielded, swapOver(over, { begun: 'stale' }).fx), { kind: 'return' });
  assert.deepEqual(over.log, ['begin swap boot-1 inv-1 false', 'observe stale']);
});

test('the notice is not launched without a credential or over a stale record, and a failed launch is recorded unless the Execution ends', async () => {
  const withdrawn = rotationOver();
  await withdrawn.rotation.swap(yielded, swapOver(withdrawn, { credentials: [undefined] }).fx);
  assert.ok(withdrawn.log.includes('notice id-1 not-started CREDENTIALS_WITHDRAWN'));
  assert.ok(withdrawn.log.includes('gate planned-swap working'));
  assert.ok(!withdrawn.log.some(line => line.startsWith('activate notice')));
  const stale = rotationOver();
  assert.deepEqual(await stale.rotation.swap(yielded, swapOver(stale, { noticeRecord: 'stale' }).fx), { kind: 'return' });
  assert.deepEqual(stale.log.slice(-2), ['notice id-1 launched', 'observe stale']);
  for (const [error, code] of [
    [new Error('WORKER_LAUNCH_INVALID'), 'WORKER_LAUNCH_INVALID'],
    [new Error('not a code'), 'SWAP_NOTICE_ACTIVATION_FAILED'],
    [new Error('failed: WORKER_LAUNCH_INVALID'), 'SWAP_NOTICE_ACTIVATION_FAILED'],
    [new Error('WORKER_LAUNCH_INVALID at launch'), 'SWAP_NOTICE_ACTIVATION_FAILED'],
  ] as const) {
    const failed = rotationOver();
    await failed.rotation.swap(yielded, swapOver(failed, { notice: error }).fx);
    assert.ok(failed.log.includes(`notice id-1 not-started ${code}`));
    assert.ok(failed.log.includes('gate planned-swap working'));
  }
  const ending = rotationOver();
  const thrown = new Error('WORKER_LAUNCH_INVALID');
  await assert.rejects(ending.rotation.swap(yielded, swapOver(ending, { notice: thrown, onNotice: () => ending.scope.abort() }).fx), thrown);
});

test('what the notice ended with is recorded, and only a notice that did not fail continues the session', async () => {
  const cases: [Completion, string, string][] = [
    [{ status: 'question', session: sessionOf('asked', 'notice') } as unknown as Completion, 'notice id-1 question', 'gate planned-swap asked'],
    [{ status: 'failure', code: 'BUDGET', session: sessionOf('failed') } as unknown as Completion, 'notice id-1 failure BUDGET', 'gate planned-swap working'],
    [{ status: 'boot-swap', session: sessionOf('yielded') } as unknown as Completion, 'notice id-1 failure SWAP_NOTICE_YIELDED', 'gate planned-swap yielded'],
    [{ status: 'success' } as unknown as Completion, 'notice id-1 completed', 'gate planned-swap working'],
  ];
  for (const [notice, recorded, gate] of cases) {
    const over = rotationOver();
    let gated: unknown;
    const { fx } = swapOver(over, { notice });
    const gateOf = fx.gate;
    fx.gate = async (occasion, returned) => ((gated = returned.session), gateOf(occasion, returned));
    await over.rotation.swap(yielded, fx);
    assert.ok(over.log.includes(recorded), recorded);
    assert.ok(over.log.includes(gate), gate);
    // The continued session keeps the profile of the session that does the work.
    if (gate !== 'gate planned-swap working') assert.equal((gated as { profile: string }).profile, 'working');
  }
});

test('an origin that does not continue the confirmed commit ends the Execution without a new boot', async () => {
  const cases: [OriginRead, string][] = [
    [{ kind: 'unavailable', code: 'ORIGIN_NOT_READ_RATE' }, 'BOOT_SWAP_ORIGIN_NOT_CONTINUOUS:ORIGIN_NOT_READ_RATE'],
    [{ kind: 'observed', branch: { state: 'absent' }, comparison: null }, 'BOOT_SWAP_ORIGIN_NOT_CONTINUOUS:ORIGIN_BRANCH_ABSENT'],
    [{ kind: 'observed', branch: tip(b), comparison: null }, 'BOOT_SWAP_ORIGIN_NOT_CONTINUOUS:ORIGIN_COMPARISON_NOT_READ'],
  ];
  for (const [origin, detail] of cases) {
    const over = rotationOver();
    await over.rotation.swap(yielded, swapOver(over, { origin }).fx);
    assert.deepEqual(over.log.slice(-6), [
      'stop timeout',
      `end swap failed ${detail}`,
      'end BOOT_SWAP_ORIGIN_NOT_CONTINUOUS after-notice',
      'withdraw',
      'release',
      `observe boot-swap-failed ${detail}`,
    ]);
    assert.ok(!over.log.some(line => line.startsWith('start ')));
  }
  const wrongBranch = rotationOver();
  await wrongBranch.rotation.swap(yielded, swapOver(wrongBranch, { preserved: { commit: a, branch: 'other' } }).fx);
  assert.ok(wrongBranch.log.includes('end swap failed BOOT_SWAP_ORIGIN_NOT_CONTINUOUS:PRESERVED_BRANCH_CHANGED'));
});

test('a refusal for capacity waits and starts again; a definitive refusal ends the Execution and an indeterminate start holds it', async () => {
  const capacity = rotationOver({ holdClock: true });
  const quota = { status: 'failure' as const, code: 'INSUFFICIENT_MEMORY_FOR_BOOT' };
  const retried = swapOver(capacity, { starts: [quota, quota] });
  await capacity.rotation.swap(yielded, retried.fx);
  const waits = capacity.log.filter(line => line.startsWith('start') || line.startsWith('capacity') || line.startsWith('observe boot-swap-capacity'));
  assert.deepEqual(waits, [
    'start a at 0',
    'start wait START_INSUFFICIENT_MEMORY_FOR_BOOT 0 15',
    'observe boot-swap-capacity-wait START_INSUFFICIENT_MEMORY_FOR_BOOT,15',
    'capacity sleep 15000',
    'start a at 0',
    'start wait START_INSUFFICIENT_MEMORY_FOR_BOOT 1 60',
    'observe boot-swap-capacity-wait START_INSUFFICIENT_MEMORY_FOR_BOOT,60',
    'capacity sleep 60000',
    'start a at 0',
  ]);
  const stale = rotationOver();
  assert.deepEqual(await stale.rotation.swap(yielded, swapOver(stale, { starts: [quota], startWait: 'stale' }).fx), { kind: 'return' });
  assert.equal(stale.log.at(-1), 'observe stale');
  const refused = rotationOver();
  await refused.rotation.swap(yielded, swapOver(refused, { starts: [{ status: 'failure', code: 'IMAGE_MISSING' }] }).fx);
  assert.equal(refused.log.at(-1), 'observe boot-swap-failed BOOT_SWAP_START_REFUSED:IMAGE_MISSING');
  assert.ok(refused.log.includes('end BOOT_SWAP_START_REFUSED after-notice'));
  const unknown = rotationOver();
  await unknown.rotation.swap(yielded, swapOver(unknown, { starts: [{ status: 'indeterminate', code: 'TIMEOUT', detail: 'no answer' } as never] }).fx);
  assert.deepEqual(unknown.log.slice(-2), ['end swap held BOOT_SWAP_START_TIMEOUT', 'hold BOOT_SWAP_START_TIMEOUT no answer']);
  assert.deepEqual(unknown.state.nextSteps, [
    'The boot that replaces the swapped one did not become operational and its state is not known; no automatic retry. Observe/stop the environment explicitly.',
  ]);
  assert.equal(unknown.rotation.ceased, true);
});

test('a start refused for capacity records the detail it gave', async () => {
  const over = rotationOver();
  const detail: string[] = [];
  const { fx } = swapOver(over, { starts: [{ status: 'failure', code: 'INSUFFICIENT_MEMORY_FOR_BOOT', detail: 'quota' } as never] });
  const record = fx.recordStartWait;
  fx.recordStartWait = input => (detail.push(String(input.detail)), record(input));
  await over.rotation.swap(yielded, fx);
  const none = rotationOver();
  const noneFx = swapOver(none, { starts: [{ status: 'failure', code: 'INSUFFICIENT_MEMORY_FOR_BOOT' }] }).fx;
  const recordNone = noneFx.recordStartWait;
  noneFx.recordStartWait = input => (detail.push(String(input.detail)), recordNone(input));
  await none.rotation.swap(yielded, noneFx);
  assert.deepEqual(detail, ['quota', 'null']);
});

test('the continuation fails as the Execution: interrupted, withdrawn, or a successor that did not start (it is closed)', async () => {
  const interrupted = rotationOver();
  await assert.rejects(interrupted.rotation.swap(yielded, swapOver(interrupted, { interrupted: true }).fx), /EXECUTION_TIMEOUT/);
  const withdrawn = rotationOver();
  await assert.rejects(withdrawn.rotation.swap(yielded, swapOver(withdrawn, { credentials: [grant, undefined] }).fx), /CREDENTIALS_WITHDRAWN/);
  const notStarted = rotationOver({ holdClock: true });
  const failure = new Error('WORKER_NOT_STARTED');
  await assert.rejects(notStarted.rotation.swap(yielded, swapOver(notStarted, { successorStart: failure }).fx), failure);
  assert.equal(notStarted.log.at(-1), 'close successor');
});

test('the new-boot notice of the continuation says what was restored and that earlier artifacts were lost', async () => {
  const over = rotationOver({ holdClock: true });
  const started = { status: 'success' as const, boot: ref<never>('boot-2'), artifacts: { restored: ['spec/v1'], from: null, lost: [ref<never>('boot-0')] } };
  const { fx, prompts } = swapOver(over, { starts: [started] });
  await over.rotation.swap(yielded, fx);
  assert.ok(
    over.log.includes(
      `continuation boot-2 id-2 notice ${JSON.stringify({ boot: 'boot-2', previousBoot: 'boot-1', startCommit: a, confirmed: a, commits: 0, restored: ['spec/v1'], lost: true })}`,
    ),
  );
  assert.match(prompts[1]!, /spec\/v1/);
});
