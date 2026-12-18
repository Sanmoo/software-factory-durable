import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { GhPort } from '../../src/platform/github/index.js';
import { launchToolNames, observePreservedSession, workerRuntimeDirectory, type HostSessionRef } from '../../src/platform/host/index.js';
import { createSandbox, type BootWorkerLauncher, type ReadResult, type SandboxAdapter, type ToolCall } from '../../src/sandbox/index.js';
import type { guestFake } from '../sandbox/lambda-guest-fake.js';
import { remoteUrl } from './composed-fixture.js';
import { builderGh } from './github-world-fixture.js';

// The worker side of a composed boot-life scenario (`daytona-boot-life-composed.test.ts`, `lizard-boot-life-composed.test.ts`): the
// scripted worker processes of the phases, the session a Builder leaves on the Host when it yields, and the publish of a commit to the Work
// branch from the guest. Everything else — Control, the account, the guest and the tool owner — is the scenario's.
export type Guests = ReturnType<typeof guestFake>;
export type Command = Guests['world']['commands'][string];
export type Launch = { phaseId: string; boot: string; prompt: string };
type Request = Parameters<BootWorkerLauncher>[0];
export type Turn = (input: {
  launch: Launch;
  request: Request;
  /** One bash call through the owner's tool endpoint; `handler` is what the command does in the guest. */
  bash: (command: string, handler: Command) => Promise<ReadResult>;
  signal: AbortSignal;
  /** Resolves when the Host delivers the `boot-swap` directive to this invocation. */
  swap: Promise<void>;
}) => Promise<{ status: 'success' } | { status: 'failure'; code: string } | { status: 'boot-swap'; session?: HostSessionRef }>;

/** The worker processes: each launch runs the turn of its phase with the tool endpoint the owner bound for it; a phase without one waits. */
export function bootLifeWorkers(root: string, guests: Guests, adapter: SandboxAdapter, turns: Record<string, Turn>) {
  const launched: Launch[] = [];
  const launcher: BootWorkerLauncher = async (request, endpoint, signal) => {
    const context = request.context;
    const launch = { phaseId: context.phaseId, boot: context.bootRef, prompt: request.prompt };
    launched.push(launch);
    const tools = createSandbox({ adapter, root, toolEndpoint: endpoint });
    let calls = 0;
    const bash = (command: string, handler: Command) => {
      guests.world.commands[command] = handler;
      return tools.executeTool(context, { callId: `call-${(calls += 1)}`, name: 'bash', command } as ToolCall, () => {}, new AbortController().signal);
    };
    let swapped!: () => void;
    const swap = new Promise<void>(resolve => {
      swapped = resolve;
    });
    const receipt = { workId: context.workId, id: randomUUID() };
    const waits: Turn = () =>
      new Promise(resolve => signal.addEventListener('abort', () => resolve({ status: 'failure', code: 'WORKER_INTERRUPTED' }), { once: true }));
    const completed = (turns[context.phaseId] ?? waits)({ launch, request, bash, signal, swap }).then(end => ({ ...end, receipt }));
    return {
      started: Promise.resolve({ receipt, invocation: { executionId: context.executionId, invocationId: context.invocationId } }),
      completed: completed as Awaited<ReturnType<BootWorkerLauncher>>['completed'],
      deliver: async directive => {
        if ((directive as { kind?: string }).kind !== 'boot-swap') return false;
        swapped();
        return true;
      },
    };
  };
  return { launcher, launched };
}

/**
 * The session a Builder invocation leaves on the Host when it yields, as the worker launch observes it: a session file in the private
 * directory of its worker in the boot's runtime tree, with the tool set of its launch.
 */
export async function preservedSession(root: string, request: Request) {
  const sessions = join(workerRuntimeDirectory(root, request.context.bootRef), 'w-scripted1', 'profile', 'sessions');
  await mkdir(sessions, { recursive: true, mode: 0o700 });
  const file = join(sessions, 'session.jsonl');
  await writeFile(file, `${JSON.stringify({ type: 'session', version: 3, id: 'scripted-1', timestamp: 't', cwd: '/workspace' })}\n`, { mode: 0o600 });
  return observePreservedSession(root, sessions, file, launchToolNames({ ...request, handoff: request.handoff !== undefined }), request);
}

/** What a push of the guest needs of the scenario's world: the GitHub side of it and the guests behind the adapter's endpoints. */
export type PublishWorld = { gh: GhPort; guests: Guests };

/** The push of `sha` to the Work branch `branch` with the token of the Builder's process: the branch is created on the GitHub world. */
export const publishTo =
  (world: PublishWorld, branch: string, sha: string): Command =>
  async (guest, run) => {
    guest.repository = { ...guest.repository!, commit: sha };
    world.guests.world.origins[remoteUrl]!.commits.push(sha);
    const status = await builderGh(world.gh, run.environment.GH_TOKEN ?? '', '/repos/acme/project/git/refs', { ref: `refs/heads/${branch}`, sha });
    return status === 201 ? 0 : 1;
  };

/** The command a builder runs in the guest checkout to publish its branch (the token travels in its process environment). */
export const workBranchPush = (branch: string) => `git -C /workspace/checkout push origin HEAD:refs/heads/${branch}`;
