import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { PushPolicy } from '../../src/contracts/index.js';
import {
  builderActivationPolicies,
  publicationPush,
  wipPush,
  type BuilderActivationKind,
  type BuilderPrompt,
  type PushFamily,
} from '../../src/control/rules/builder-activation.js';
import { swapContinuationPrompt, swapNoticePrompt } from '../../src/control/rules/boot-rotation.js';
import { descriptionCorrectionPrompt } from '../../src/control/rules/description-gate.js';
import { correctionPushPolicy } from '../../src/control/rules/preservation.js';
import { gateCorrectionPrompt } from '../../src/control/rules/preservation-gate.js';
import { publicationPrompt } from '../../src/control/rules/publication.js';
import { substitutePackage } from '../../src/control/rules/substitute.js';
import { pushDenied } from '../../src/workers/index.js';

// Every activation of the Builder an Execution launches gets a prompt and a push (`PushPolicy`), and the Builder Host refuses any push but
// that one. For each kind of the table, in an ordinary Execution and in a Publication Execution, and for each lease the family of its push
// admits, the prompt the conductor uses for that kind, written for that push, names only commands the Host accepts, and asks to commit work in
// progress exactly when the push is the push of work in progress.
const branch = 'factory/3-note',
  base = 'main',
  head = 'a'.repeat(40),
  read = 'b'.repeat(40),
  human = 'c'.repeat(40),
  remote = 'https://github.com/acme/project.git',
  checkout = '/workspace/checkout',
  workId = '6f2c1a52-0d6b-4a54-8a35-3d1f0f0c9a10',
  ticket = { number: 3, url: 'https://github.com/acme/project/issues/3' },
  skillDirectory = '/artifacts/factory/skill-pack/factory-skills-v6';

/** The pushes of a family, one per lease it admits: none, the tip the Factory read and, for a correction, a human tip. */
const pushesOf: Record<PushFamily, PushPolicy[]> = {
  wip: [wipPush({ branch, head, remote })],
  correction: [null, { sha: read, human: false }, { sha: human, human: true }].map(lease => correctionPushPolicy({ branch, head, remote, lease })),
  publication: [{ state: 'absent' as const }, { state: 'present' as const, sha: read }].map(expectedRemote =>
    publicationPush({ branch, head, expectedRemote }, { remote, visualEvidenceWork: null }),
  ),
};

/** The substitute session after a loss: the working activation of an ordinary Execution whose prompt names a push. */
const substitute: BuilderPrompt = push =>
  substitutePackage({
    workId,
    executionId: 'execution-2',
    ticketUrl: ticket.url,
    repository: 'acme/project',
    base,
    branch,
    checkout,
    remote,
    push,
    skillDirectory,
    loss: {
      at: '2026-11-21T10:00:02.000Z',
      executionId: 'execution-1',
      boot: 'boot-1',
      environment: 'env-1',
      reason: null,
      terminatedAt: null,
      confirmed: { commit: read, source: 'origin-read', branch, origin: { state: 'present', sha: read } },
      consumption: { executionMs: 61000 },
      session: { invocationId: 'builder-execution-1', disposition: 'conserved-as-evidence' },
      marker: { ref: `refs/factory/lost/${workId}/boot-1`, state: 'absent', observedAt: '2026-11-21T10:00:01.000Z' },
    },
    startCommit: read,
    boots: [],
    effects: [],
    consumption: { executions: 2, executionMs: null, boots: null, recoveries: null },
    versions: null,
    artifactsLost: false,
    reviews: true,
    lostCommits: { state: 'read', commits: [], omitted: 0 },
  });
/** The publication request: the working activation of a Publication Execution and the publication in the boot that verified the content. */
const publication: BuilderPrompt = push =>
  publicationPrompt({
    reason: 'PUBLISH_ONLY_SESSION',
    executionId: 'execution-2',
    previousExecutionId: 'execution-1',
    skillDirectory,
    repository: 'acme/project',
    base,
    branch,
    head,
    marker: `<!-- factory:work ${workId} -->`,
    ticket,
    workId,
    checkout,
    expectedRemote: push.expected === null ? { state: 'absent' } : { state: 'present', sha: push.expected },
    pullRequest: null,
    remote,
    verified: { reviewedRound: 1, gates: [], requiredChecks: [] },
    push,
  });
const swapNotice: BuilderPrompt = push => swapNoticePrompt({ branch, push, secondsLeft: 60, interrupted: false, pullRequest: false });
const preservationCorrection: BuilderPrompt = push =>
  gateCorrectionPrompt({
    occasion: 'question',
    workflows: { permitted: true, since: null },
    refusal: { code: 'HEAD_NOT_PUBLISHED', detail: `HEAD ${head} is not the tip of the Work branch on origin (${read})` },
    attempt: 1,
    branch,
    base,
    remote,
    push,
    pullRequest: false,
  });
const swapSuccessor: BuilderPrompt = () => swapContinuationPrompt({ interrupted: false });
const descriptionCorrection: BuilderPrompt = () =>
  descriptionCorrectionPrompt({
    attempt: 1,
    reasons: ['TICKET_LINK_MISSING'],
    pullRequest: { number: 4, url: 'https://github.com/acme/project/pull/4' },
    facts: { workId, repository: 'acme/project', base, branch, head, marker: `<!-- factory:work ${workId} -->`, ticket, skillDirectory, checkout },
  });

/**
 * The table: the prompt the conductor uses for each kind, in an ordinary Execution or a Publication one, and whether it names a push. The
 * successor of a planned swap continues the session after its notice published the work, and a correction of the description only rewrites
 * it: neither names a push.
 */
const prompts: Record<BuilderActivationKind, { prompt: (publication: boolean) => BuilderPrompt; names: boolean }> = {
  working: { prompt: inPublication => (inPublication ? publication : substitute), names: true },
  swapSuccessor: { prompt: () => swapSuccessor, names: false },
  swapNotice: { prompt: () => swapNotice, names: true },
  bootPublication: { prompt: () => publication, names: true },
  preservationCorrection: { prompt: () => preservationCorrection, names: true },
  descriptionCorrection: { prompt: () => descriptionCorrection, names: false },
};

/** Every mention of a push in a prompt, and every whole push command it names (a command ending a sentence loses the full stop). */
const pushMention = /\bgit(?: -C \S+)? push\b/g;
const wholePush = /(?:git -C \S+ merge-base --is-ancestor [0-9a-f]{40} HEAD && )?git -C \S+ push (?:--force-with-lease=\S+ )?\S+ \S+:refs\/heads\/[^\s`]+/g;
function commandsOf(prompt: string, cell: string): string[] {
  const commands = [...prompt.matchAll(wholePush)].map(match => match[0].replace(/\.$/, ''));
  assert.equal(commands.length, prompt.match(pushMention)?.length ?? 0, `${cell}: every push the prompt mentions is a whole command`);
  return commands;
}
/** The text that asks the Builder to commit its work in progress. */
const asksCommit = /Commit what belongs to the work as work in progress|commit it and push it/;

for (const [kind, row] of Object.entries(prompts) as [BuilderActivationKind, (typeof prompts)[BuilderActivationKind]][]) {
  test(`the ${kind} prompt, in an ordinary and a Publication Execution, is written for the push the table gives it, under every lease of its family`, () => {
    for (const inPublication of [false, true]) {
      const activation =
        kind === 'working'
          ? { kind, publication: inPublication, phase: { reconciliation: false, resumeReason: null, recovery: false, continuation: false } }
          : { kind, publication: inPublication };
      const family = builderActivationPolicies(activation).push;
      for (const push of pushesOf[family]) {
        const cell = `${kind}, ${inPublication ? 'Publication' : 'ordinary'} Execution, ${family} push leased on ${push.expected ?? 'nothing'}`;
        const prompt = row.prompt(inPublication)(push);
        const commands = commandsOf(prompt, cell);
        if (!row.names) {
          assert.deepEqual(commands, [], `${cell}: the prompt names no push`);
          continue;
        }
        assert.ok(commands.length > 0, `${cell}: the prompt names its push`);
        for (const command of commands) assert.equal(pushDenied(command, push), null, `${cell}: the Builder Host accepts ${command}`);
        assert.equal(asksCommit.test(prompt), push.wip === true, `${cell}: it asks to commit work in progress only under the push of work in progress`);
      }
    }
  });
}
