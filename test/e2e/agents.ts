import { createHash, randomUUID } from 'node:crypto';
import type { ReviewOpinion } from '../../src/contracts/index.js';
import type { GhPort } from '../../src/platform/github/index.js';
import { createSandbox, type LambdaWorkerLauncher, type ReadResult, type ToolCall } from '../../src/sandbox/index.js';
import { gate, summary } from '../control/publication-doubles.js';
import { builderGh } from '../entrypoints/lambda-composed-fixture.js';
import type { FakeGuest, lambdaGuestFake } from '../sandbox/lambda-guest-fake.js';

// The agents of a scenario are narrated: every call the factory makes to an agent is held until a step says what the agent does.
// The only act no step narrates is the Builder ending its turn after reviews without findings (the Host's closing capture).

/** The commit of the proposal the narrated Builder delivers, and the page it holds. */
export const proposalHead = 'd'.repeat(40);
const page = '# Factory smoke\n\nValidation: test -f docs/FACTORY_SMOKE.md\n';

export type AgentName = 'o Builder' | 'o Revisor de Spec' | 'o Revisor de Standards';
type Launch = Parameters<LambdaWorkerLauncher>[0];
type Result = Awaited<ReturnType<LambdaWorkerLauncher>>;
type Completion = Awaited<Result['completed']>;
/** Lets the factory work until `probe` finds something, or fails with `missing`. */
type Until = <T>(missing: () => string, probe: () => T | undefined) => Promise<T>;

/** A call of the factory to an agent that waits for a step to narrate what the agent does. */
export interface HeldCall {
  agent: AgentName;
  phaseId: string;
  request: Launch;
  /** What the agent does, then how its call ends. */
  act(work: (tools: AgentTools) => Promise<Completion | 'waits'>): Promise<void>;
  /** Ends the call without an act, when the scenario is over. */
  abandon(): void;
}

interface AgentTools {
  call(tool: Record<string, unknown>): Promise<ReadResult>;
  /** A shell command of the agent in its guest, answered by `handler` there. */
  bash(command: string, handler: (guest: FakeGuest, environment: Record<string, string>) => number | Promise<number>): Promise<ReadResult>;
  receipt: { workId: string; id: string };
  /** The capture of a round: the guest holds the proposal, and the Builder waits for the directive the factory delivers after it. */
  capture(round: number, extra: object): Promise<Record<string, unknown>>;
}

const agentOf = (role: string): AgentName => (role === 'spec' ? 'o Revisor de Spec' : role === 'standards' ? 'o Revisor de Standards' : 'o Builder');
const sha = (text: string) => createHash('sha256').update(text).digest('hex');

export function narratedAgents(input: { root: string; gh: GhPort; guests: ReturnType<typeof lambdaGuestFake> }) {
  const held: HeldCall[] = [];
  /** An act that failed after its step returned (the Builder's end of turn): the scenario fails at its end. */
  const failures: unknown[] = [];
  const launcher: LambdaWorkerLauncher = async (request, endpoint, signal, _secrets, _relay, onHandoff = () => {}) => {
    const context = request.context;
    const receipt = { workId: context.workId, id: randomUUID() };
    const sandbox = createSandbox({ root: input.root, toolEndpoint: endpoint });
    let calls = 0;
    const call = (tool: Record<string, unknown>) => sandbox.executeTool(context, { callId: `call-${(calls += 1)}`, ...tool } as ToolCall, () => {}, signal);
    let delivered: ((directive: Record<string, unknown>) => void) | undefined;
    const tools: AgentTools = {
      call,
      receipt,
      bash: (command, handler) => {
        input.guests.world.commands[command] = (guest, run) => handler(guest, run.environment);
        return call({ name: 'bash', command });
      },
      async capture(round, extra) {
        const branch = /branch=(\S+)/.exec(request.prompt)![1]!;
        let indexSha256 = '';
        await tools.bash(`factory-handoff-capture ${round}`, guest => {
          guest.repository = { ...guest.repository!, commit: proposalHead };
          guest.files.set('/workspace/checkout/docs/FACTORY_SMOKE.md', page);
          guest.files.set('/artifacts/spec/v1/sources.json', JSON.stringify({ sources: [{ copy: './ticket.json' }] }));
          guest.files.set('/artifacts/spec/v1/ticket.json', '{"body":"Add docs/FACTORY_SMOKE.md"}');
          const index = JSON.stringify({
            round,
            head: proposalHead,
            branch,
            counts: { entries: 1 },
            entries: [{ path: 'docs/FACTORY_SMOKE.md', present: true, kind: 'file', sha256: sha(page) }],
          });
          guest.files.set(`/artifacts/review/r${round}/index.json`, index);
          indexSha256 = sha(index);
          return 0;
        });
        const directive = new Promise<Record<string, unknown>>(resolve => {
          delivered = resolve;
        });
        const handoff = request.handoff!;
        onHandoff({
          round,
          status: 'captured',
          summary: { ...summary(round, proposalHead, branch, true), indexSha256, base: handoff.baseCommit, mergeBase: handoff.baseCommit },
          ...extra,
        });
        return directive;
      },
    };
    let finish!: (value: Completion) => void;
    const completed = new Promise<Completion>(resolve => {
      finish = resolve;
    });
    const hold = (): HeldCall => {
      const entry: HeldCall = {
        agent: agentOf(context.role),
        phaseId: context.phaseId,
        request,
        async act(work) {
          if (held.includes(entry)) held.splice(held.indexOf(entry), 1);
          const outcome = await work(tools);
          if (outcome !== 'waits') finish(outcome);
        },
        abandon: () => finish({ status: 'success', receipt }),
      };
      held.push(entry);
      return entry;
    };
    hold();
    return {
      started: Promise.resolve({ receipt, invocation: { executionId: context.executionId, invocationId: context.invocationId } }),
      completed,
      deliver: async next => {
        const resolve = delivered;
        delivered = undefined;
        resolve?.(next);
        return resolve !== undefined;
      },
    };
  };

  /** The held call of `agent`, or why the factory did not call it at this point; the factory works between attempts (`until`). */
  const take = (until: Until, agent: AgentName): Promise<HeldCall> =>
    until(
      () => `a fábrica não chamou ${agent} neste ponto${held.length ? `; chamadas à espera: ${held.map(entry => entry.agent).join(', ')}` : ''}`,
      () => held.find(entry => entry.agent === agent),
    );

  /** The Builder's turn after the directive of its last capture: it ends after reviews without findings; after a finding, a step narrates it. */
  const afterReviews = (tools: AgentTools, call: HeldCall, directive: Promise<Record<string, unknown>>, round: number) => {
    const found = (next: Record<string, unknown>) => Object.values((next.findings ?? {}) as Record<string, unknown[]>).some(ids => ids.length > 0);
    directive
      .then(async next => {
        if (!next.end && found(next)) return void held.push(call);
        if (!next.end) await tools.capture(round + 1, { closing: true });
        await call.act(async () => ({ status: 'success', receipt: tools.receipt }));
      })
      .catch(error => failures.push(error));
  };

  return {
    launcher,
    /** The agents whose calls still wait for a step. */
    waiting: () => held.map(entry => entry.agent),
    failures: () => [...failures],
    abandonAll: () => held.splice(0).forEach(entry => entry.abandon()),

    /** The Builder hands its proposal to review: the capture of a round, with its gate passed. */
    async builderProposes(until: Until) {
      const call = await take(until, 'o Builder');
      await call.act(async tools => {
        const round = call.request.handoff?.rounds?.first ?? 1;
        afterReviews(tools, call, tools.capture(round, { declarations: { treatments: [], gates: [gate('passed')] } }), round);
        return 'waits';
      });
    },

    /** Both reviewers answer the round without findings; the step fails when either was not called. */
    async reviewersFindNothing(until: Until) {
      const calls = [await take(until, 'o Revisor de Spec'), await take(until, 'o Revisor de Standards')];
      for (const call of calls)
        await call.act(async tools => {
          const review = call.request.review!;
          // A reviewer reads the proposal with its own read-only binding before it answers.
          await tools.call({ name: 'read', operation: 'capture', path: '/workspace/checkout/docs/FACTORY_SMOKE.md' });
          const context = call.request.context;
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
            conclusion: 'clean',
            code: null,
            coverage: { scope: 'broad', justification: 'all', examined: [] },
            findings: [],
            limitations: [],
            hostChecks: { reads: 1, failedReads: [], requiredNotFullyRead: [], downgraded: [] },
            finalMessageSha256: null,
            recordedAt: new Date().toISOString(),
          };
          return { status: 'success', receipt: tools.receipt, opinion: opinion as unknown as Record<string, never> };
        });
    },

    /** The publish-only Builder pushes the verified commit to its branch and opens a draft PR, with the token of its process. */
    async builderPublishesDraft(until: Until) {
      const call = await take(until, 'o Builder');
      if (call.phaseId !== 'builder-publication') throw new Error(`o Builder foi chamado para ${call.phaseId}, não para publicar`);
      await call.act(async tools => {
        const prompt = call.request.prompt;
        const workId = /Work ([0-9a-f-]{36})/.exec(prompt)![1]!;
        const branch = /your branch (\S+);/.exec(prompt)![1]!;
        const verified = /verified commit ([0-9a-f]{40})/.exec(prompt)![1]!;
        const push = /^(git -C \/workspace\/checkout push --force-with-lease=\S+ \S+ \S+)$/m.exec(prompt)![1]!;
        const body = [
          `<!-- software-factory:work:${workId} -->`,
          '## Summary',
          'Adds the smoke page. Closes #3',
          '## Validation',
          'Gate t1 passed.',
          '## Risk',
          'Low.',
        ].join('\n');
        await tools.bash(push, async (_guest, environment) => {
          await builderGh(input.gh, environment.GH_TOKEN ?? '', '/repos/acme/project/git/refs', { ref: `refs/heads/${branch}`, sha: verified });
          return 0;
        });
        await tools.bash(
          `gh pr create --repo acme/project --draft --base main --head ${branch} --title "Factory smoke" --body-file /artifacts/publication/pr-body.md`,
          async (_guest, environment) => {
            await builderGh(input.gh, environment.GH_TOKEN ?? '', '/repos/acme/project/pulls', {
              title: 'Factory smoke',
              head: branch,
              base: 'main',
              body,
              draft: true,
            });
            return 0;
          },
        );
        return { status: 'success', receipt: tools.receipt };
      });
    },
  };
}
