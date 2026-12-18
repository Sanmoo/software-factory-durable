import { createHash, randomUUID } from 'node:crypto';
import { reviewContextPath, type ReviewOpinion } from '../../src/contracts/index.js';
import { createSandbox, type BootWorkerLauncher, type ReadResult, type ToolCall } from '../../src/sandbox/index.js';
import type { GhPort } from '../../src/platform/github/index.js';
import { gate, summary } from '../control/publication-doubles.js';
import type { guestFake, FakeGuest } from '../sandbox/lambda-guest-fake.js';
import { builderGh } from './composed-fixture.js';

// The worker processes of the composed journeys (Lambda and Daytona), scripted through the same owner endpoint, tool endpoint and
// notifications a real worker uses: whatever the adapter, the guest of the boot is the in-process guest of `lambda-guest-fake.ts`.
export const first = 'c'.repeat(40),
  head = 'd'.repeat(40);
const sha = (text: string) => createHash('sha256').update(text).digest('hex');

/**
 * The scripted worker processes of the journey. Each one is what the boot owner launches for an invocation: it reports its start, uses
 * ONLY the tool endpoint the owner bound for it (so every effect goes owner -> channel -> guest as its role), notifies handoffs and ends.
 * The guest's shell commands are handlers on the fake guest, registered by exact text.
 */
export function scriptedWorkers(input: { root: string; gh: GhPort; guests: ReturnType<typeof guestFake> }) {
  const launched: { role: string; phaseId: string; prompt: string; pushPolicy: unknown; handoff: boolean; boot: string }[] = [];
  const effects: { kind: string; detail?: unknown }[] = [];
  const commands = input.guests.world.commands;
  const launcher: BootWorkerLauncher = async (request, endpoint, signal, _secrets, _relay, onHandoff = () => {}) => {
    const context = request.context;
    launched.push({
      role: context.role,
      phaseId: context.phaseId,
      prompt: request.prompt,
      pushPolicy: request.pushPolicy ?? null,
      handoff: request.handoff !== undefined,
      boot: context.bootRef,
    });
    const receipt = { workId: context.workId, id: randomUUID() };
    const tools = createSandbox({ adapter: 'lambda', root: input.root, toolEndpoint: endpoint });
    let calls = 0;
    const call = (tool: Record<string, unknown>): Promise<ReadResult> =>
      tools.executeTool(context, { callId: `call-${(calls += 1)}`, ...tool } as ToolCall, () => {}, signal);
    const bash = async (command: string, handler: (guest: FakeGuest, environment: Record<string, string>) => number | Promise<number>) => {
      commands[command] = (guest, run) => handler(guest, run.environment);
      const result = await call({ name: 'bash', command });
      effects.push({ kind: `bash:${context.role}:${command.split(' ').slice(0, 3).join(' ')}`, detail: result.status });
      return result;
    };
    const read = async (path: string) => {
      const capture = await call({ name: 'read', operation: 'capture', path });
      effects.push({ kind: `read:${context.role}`, detail: capture.status === 'success' ? path : capture.code });
      return capture.status === 'success';
    };
    const started = Promise.resolve({ receipt, invocation: { executionId: context.executionId, invocationId: context.invocationId } });
    if (context.role !== 'builder') {
      const review = request.review!;
      const completed = (async () => {
        // A reviewer reads the proposal with its own read-only binding (the `reviewer` user of the guest); it also has the Bash, as that same user.
        const readable = await read('/workspace/checkout/docs/FACTORY_SMOKE.md');
        const listed = await call({ name: 'bash', command: 'git status' });
        effects.push({ kind: `reviewer-bash:${context.role}`, detail: listed.status === 'failure' ? listed.code : listed.status });
        // Round 1: Spec finds the page lacks its Validation line; round 2 (the fix) is clean for both.
        const findings =
          context.role === 'spec' && review.round === 1 && readable
            ? [
                {
                  id: 'S1',
                  basis: 'requirement' as const,
                  reference: '/artifacts/spec/v1/ticket.json#body',
                  location: { path: '/workspace/checkout/docs/FACTORY_SMOKE.md' },
                  summary: 'The page does not state its validation.',
                },
              ]
            : [];
        const opinion: ReviewOpinion = {
          version: 1,
          role: context.role as 'spec',
          round: review.round,
          attempt: 1,
          invocationId: context.invocationId,
          reference: { workId: context.workId, id: randomUUID() },
          session: { file: `/run/w-${context.role}/s.jsonl`, mode: 'new', from: null, code: null },
          model: { providerId: 'openai', modelId: 'gpt-6-luna' },
          profile: { id: 'p', modelBudget: 'reviewer-v1' },
          input: { handoffIndexSha256: review.handoffIndexSha256, required: [...review.required], missing: [...review.missing] },
          conclusion: findings.length ? 'findings' : 'clean',
          code: null,
          coverage: { scope: 'broad', justification: 'all', examined: [] },
          findings,
          limitations: [],
          hostChecks: { reads: 1, failedReads: [], requiredNotFullyRead: [], downgraded: [] },
          finalMessageSha256: null,
          recordedAt: new Date().toISOString(),
        };
        return { status: 'success' as const, receipt, opinion: opinion as unknown as Record<string, never> };
      })();
      return { started, completed, deliver: async () => false };
    }
    if (context.phaseId === 'builder-publication') {
      // The publish-only Builder runs the ONE leased push of its instruction and then `gh pr create`, each as its own command; the
      // token is the one of its process environment in the guest (never an argument, never a guest file).
      const branch = /your branch (\S+);/.exec(request.prompt)![1]!;
      const verified = /verified commit ([0-9a-f]{40})/.exec(request.prompt)![1]!;
      const push = /^(git -C \/workspace\/checkout push --force-with-lease=\S+ \S+ \S+)$/m.exec(request.prompt)![1]!;
      const body = [
        // The marker the instruction gives, with the head the body describes.
        /^(<!-- software-factory:work:[0-9a-f-]{36} head:[0-9a-f]{40} -->)$/m.exec(request.prompt)![1]!,
        '## Summary',
        'Adds the smoke page. Closes #3',
        '## Validation',
        'Gate t1 passed.',
        '## Risk',
        'Low.',
      ].join('\n');
      const completed = (async () => {
        await bash(push, async (guest, environment) => {
          effects.push({
            kind: 'push',
            detail: {
              head: guest.repository?.commit,
              status: await builderGh(input.gh, environment.GH_TOKEN ?? '', '/repos/acme/project/git/refs', {
                ref: `refs/heads/${branch}`,
                sha: verified,
              }),
            },
          });
          return 0;
        });
        await bash(
          `gh pr create --repo acme/project --draft --base main --head ${branch} --title "Factory smoke" --body-file /artifacts/publication/pr-body.md`,
          async (guest, environment) => {
            // The publication leaves a scratch file in the checkout (untracked, not ignored): the preservation gate must see it.
            guest.worktree.untracked = 1;
            effects.push({
              kind: 'pr',
              detail: await builderGh(input.gh, environment.GH_TOKEN ?? '', '/repos/acme/project/pulls', {
                title: 'Factory smoke',
                head: branch,
                base: 'main',
                body,
                draft: true,
              }),
            });
            return 0;
          },
        );
        return { status: 'success' as const, receipt };
      })();
      return { started, completed, deliver: async () => false };
    }
    if (context.phaseId === 'builder-preservation') {
      // The Builder the preservation gate returned a refusal to: it removes the leftover and ends its turn.
      const completed = (async () => {
        await bash('rm -f /workspace/checkout/pr-body.tmp', guest => {
          guest.worktree.untracked = 0;
          return 0;
        });
        return { status: 'success' as const, receipt };
      })();
      return { started, completed, deliver: async () => false };
    }
    // The implementation Builder: implements, hands off (round 1), treats Spec's finding with a fix (round 2), then the closing capture.
    const branch = /branch=(\S+)/.exec(request.prompt)![1]!;
    const firstRound = request.handoff?.rounds?.first ?? 1;
    let delivered: ((directive: Record<string, unknown>) => void) | undefined;
    const directive = () =>
      new Promise<Record<string, unknown>>(resolve => {
        delivered = resolve;
      });
    /** The Host's handoff capture, as a Builder-bound command in the guest: it writes the round index and reports its summary. */
    const capture = async (round: number, commit: string, page: string, extra: object) => {
      let indexSha256 = '';
      await bash(`factory-handoff-capture ${round}`, guest => {
        guest.repository = { ...guest.repository!, commit };
        guest.files.set('/workspace/checkout/docs/FACTORY_SMOKE.md', page);
        guest.files.set('/artifacts/spec/v1/sources.json', JSON.stringify({ sources: [{ copy: './ticket.json' }] }));
        guest.files.set('/artifacts/spec/v1/ticket.json', '{"body":"Add docs/FACTORY_SMOKE.md"}');
        const index = JSON.stringify({
          round,
          head: commit,
          branch,
          counts: { entries: 1 },
          entries: [{ path: 'docs/FACTORY_SMOKE.md', present: true, kind: 'file', sha256: sha(page) }],
        });
        guest.files.set(`/artifacts/review/r${round}/index.json`, index);
        indexSha256 = sha(index);
        return 0;
      });
      const wait = directive();
      onHandoff({
        round,
        status: 'captured',
        summary: { ...summary(round, commit, branch, true), indexSha256, base: request.handoff!.baseCommit, mergeBase: request.handoff!.baseCommit },
        ...extra,
      });
      return wait;
    };
    const completed = (async () => {
      const one = await capture(firstRound, first, '# Factory smoke\n', { declarations: { treatments: [], gates: [gate('passed')] } });
      if (!one.end) {
        const two = await capture(firstRound + 1, head, '# Factory smoke\n\nValidation: test -f docs/FACTORY_SMOKE.md\n', {
          declarations: {
            gates: [gate('passed')],
            treatments: [
              {
                round: firstRound,
                role: 'spec',
                findingId: 'S1',
                outcome: 'fixed',
                justification: 'Added the validation line.',
                evidence: null,
                authorization: null,
              },
            ],
          },
        });
        if (!two.end) await capture(firstRound + 2, head, '# Factory smoke\n\nValidation: test -f docs/FACTORY_SMOKE.md\n', { closing: true });
      }
      return { status: 'success' as const, receipt };
    })();
    return {
      started,
      completed,
      // The Builder host writes the review context of each attempt; the guest file itself is not part of these journeys.
      writeReviewContext: async input => ({
        status: 'written' as const,
        path: reviewContextPath(input.round, input.attempt),
        sha256: sha(input.content),
      }),
      deliver: async next => {
        const resolve = delivered;
        delivered = undefined;
        resolve?.(next);
        return resolve !== undefined;
      },
    };
  };
  return { launcher, launched, effects };
}
