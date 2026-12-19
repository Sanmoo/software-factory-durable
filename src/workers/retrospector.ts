import { providerFailureClasses, type ProviderFailureClass } from './provider-failure.js';
import { randomUUID } from 'node:crypto';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { z } from 'zod';
import { triageAttemptPattern } from '../contracts/index.js';
import { connect, listen, protocolVersion, type Channel, type Envelope } from '../protocol/index.js';
import type { InvestigationAgent, InvestigationShell } from '../sandbox/index.js';
import { agentProfileDirectory, profileSessionsDirectory } from '../platform/host/index.js';
import { retrospectorSession } from './harness/index.js';
import type { WithoutDirectory, WorkerProfile } from './harness/types.js';
import { loadSkillPack, retrospectorActivationPrompt, skillPack, type RetrospectorActivation, type SkillPackId } from './skill-pack.js';
import type { RetrospectorHost } from './retrospector-tools.js';

export type { RetrospectorHost } from './retrospector-tools.js';

// The Host side of one Retrospector attempt and the agent process it talks to. The agent runs inside the attempt's Investigation
// Environment unit, outside the command confinement; the environment starts it, never the Control, so its bootstrap is a private file and
// its ONE conclusion travels over a private socket of the attempt. Nothing secret is on a command line, and there is no MCP.

const bootstrapSchema = z.object({
  version: z.literal(1),
  attempt: z.string().regex(triageAttemptPattern).max(64),
  endpoint: z.string().min(1),
  factoryRoot: z.string().min(1),
  prompt: z.string().min(1),
  profile: z.record(z.string(), z.unknown()),
});
const sessionResult = z.strictObject({
  status: z.enum(['completed', 'interrupted']),
  concluded: z.boolean(),
  sessionFile: z.string().nullable(),
  sessionTools: z.array(z.string()),
  toolCalls: z.record(z.string().max(128), z.number().int().nonnegative()),
  closedBy: z.enum(['requests', 'tools', 'provider']).nullable(),
  // `provider`: the class its provider's failure has, when known, and the reset of a used-up quota.
  harnessFailure: z.enum(providerFailureClasses).nullable().default(null),
  quotaResetsAt: z.iso.datetime().nullable().default(null),
});
const completionSchema = z.union([sessionResult, z.strictObject({ status: z.literal('failure'), code: z.string().regex(/^[A-Z][A-Z0-9_]{2,63}$/) })]);
const conclusionSchema = z.strictObject({ result: z.record(z.string(), z.json()), withheldSecrets: z.array(z.number().int().nonnegative()) });

/** How one attempt's session ended, as the agent reported it. `transcript`: the session file, relative to the installation root. */
export type RetrospectorCompletion =
  | {
      status: 'completed' | 'interrupted';
      concluded: boolean;
      transcript: string | null;
      sessionTools: string[];
      toolCalls: Record<string, number>;
      closedBy: 'requests' | 'tools' | 'provider' | null;
      /** `closedBy: 'provider'`: the class of its provider's failure, when the Pi's facts give one, and the reset of a used-up quota. */
      harnessFailure: ProviderFailureClass | null;
      quotaResetsAt: string | null;
    }
  | { status: 'failure'; code: string };
type ActivatedRetrospector = {
  completed: Promise<RetrospectorCompletion>;
  /** Closes the attempt's endpoint. A session still running loses its channel and ends without a result. */
  close(): Promise<void>;
};
export type RetrospectorConfiguration = {
  /** Installation root; the attempts live under `<root>/retro/a/<attempt>` (private). */
  root: string;
  /** The `retro` role's profile on its Harness. */
  profile: WithoutDirectory<WorkerProfile>;
  skillPack: SkillPackId;
  /** The agent start for a bootstrap file: the fixed Retrospector entrypoint in production. */
  agent(bootstrap: string): InvestigationAgent;
};

/** How long the agent of an attempt waits for the Control's bootstrap (the mounts of the attempt are prepared before it). */
const bootstrapWaitMs = 60_000;
const send = (channel: Channel, kind: string, payload: Envelope['payload'], reply_to: string | null = null) =>
  channel.send({ protocol_version: protocolVersion, controller_run_id: null, message_id: randomUUID(), reply_to, kind, payload });
const privateDirectory = async (path: string) => {
  await mkdir(path, { recursive: true, mode: 0o700 });
  await chmod(path, 0o700);
};
export const retrospectorAttemptDirectory = (root: string, attempt: string) => join(root, 'retro', 'a', attempt);

/**
 * Host facade of the Retrospector role, in two steps because the activation names the mounts the environment gives the attempt: `start`
 * names the agent and `activate` writes the prompt once the index and the clone are mounted. It grants nothing: the Control validates the
 * result.
 */
export function createRetrospector(configuration: RetrospectorConfiguration) {
  const checked = (attempt: string) => {
    if (!triageAttemptPattern.test(attempt) || attempt.length > 64) throw new Error('RETROSPECTOR_ATTEMPT_INVALID');
    return retrospectorAttemptDirectory(configuration.root, attempt);
  };
  return {
    async start(request: { attempt: string }) {
      const directory = checked(request.attempt);
      const pack = await loadSkillPack(skillPack(configuration.skillPack).directory, configuration.skillPack);
      for (const path of [
        join(configuration.root, 'retro'),
        join(configuration.root, 'retro', 'a'),
        directory,
        profileSessionsDirectory(agentProfileDirectory(directory)),
      ])
        await privateDirectory(path);
      return {
        agent: configuration.agent(join(directory, 'bootstrap.json')),
        skillPack: { id: pack.id, version: pack.version, manifestSha256: pack.manifestSha256 },
      };
    },
    async activate(request: { attempt: string; activation: RetrospectorActivation; host: RetrospectorHost }): Promise<ActivatedRetrospector> {
      const directory = checked(request.attempt);
      const pack = await loadSkillPack(skillPack(configuration.skillPack).directory, configuration.skillPack);
      const prompt = await retrospectorActivationPrompt(pack, request.activation);
      const profile = agentProfileDirectory(directory);
      const endpoint = join(directory, 't.sock');
      let settle!: (completion: RetrospectorCompletion) => void;
      const completed = new Promise<RetrospectorCompletion>(resolve => (settle = resolve));
      const completionOf = (reported: z.infer<typeof completionSchema>): RetrospectorCompletion => {
        if (reported.status === 'failure') return reported;
        const { sessionFile, ...result } = reported;
        return { ...result, transcript: sessionFile?.startsWith(`${directory}/`) ? relative(configuration.root, sessionFile) : null };
      };
      const answer = async (envelope: Envelope, channel: Channel) => {
        if (envelope.kind === 'retrospector-conclude') {
          const conclusion = conclusionSchema.safeParse(envelope.payload);
          const reply = conclusion.success
            ? await request.host.conclude(conclusion.data)
            : {
                status: 'refused' as const,
                errors: [{ code: 'RETRO_RESULT_INVALID', message: 'The result must be an object with `works` and `candidates`.' }],
                terminal: false,
              };
          await send(channel, 'retrospector-result', reply, envelope.message_id);
        } else if (envelope.kind === 'retrospector-completed') {
          const parsed = completionSchema.safeParse(envelope.payload);
          settle(completionOf(parsed.success ? parsed.data : { status: 'failure', code: 'RETROSPECTOR_COMPLETION_INVALID' }));
          await send(channel, 'retrospector-result', {}, envelope.message_id);
        } else throw new Error('RETROSPECTOR_FRAME_UNEXPECTED');
      };
      const server = await listen(
        endpoint,
        { message: (envelope, channel) => answer(envelope, channel), closed: () => settle({ status: 'failure', code: 'RETROSPECTOR_CHANNEL_CLOSED' }) },
        { kind: 'worker-tool', binding: { attempt: request.attempt } },
      );
      const bootstrap = join(directory, 'bootstrap.json');
      await writeFile(
        bootstrap,
        JSON.stringify({
          version: 1,
          attempt: request.attempt,
          endpoint,
          factoryRoot: configuration.root,
          prompt,
          profile: { ...configuration.profile, directory: profile },
        }),
        { mode: 0o600, flag: 'wx' },
      );
      return {
        completed,
        async close() {
          await server.close().catch(() => {
            // The channel is closing whatever the server answers; the attempt ends as closed below.
          });
          settle({ status: 'failure', code: 'RETROSPECTOR_CHANNEL_CLOSED' });
        },
      };
    },
  };
}

/** The bootstrap as soon as the Control writes it, or the end of the wait (a fixed bound) with the signal aborted first. */
async function readUntil(path: string, signal: AbortSignal): Promise<string> {
  const until = Date.now() + bootstrapWaitMs;
  for (;;) {
    const text = await readFile(path, 'utf8').catch(() => null);
    if (text !== null) return text;
    if (signal.aborted || Date.now() > until) throw new Error('RETROSPECTOR_BOOTSTRAP_MISSING');
    await new Promise(resolve => setTimeout(resolve, 50).unref?.());
  }
}

/** One request to the Control over the attempt's channel; the channel serves one call at a time (the session's tools are sequential). */
function asker(channel: Channel) {
  const replies = channel.messages[Symbol.asyncIterator]();
  return async (kind: string, payload: Envelope['payload']) => {
    const message_id = randomUUID();
    await channel.send({ protocol_version: protocolVersion, controller_run_id: null, message_id, reply_to: null, kind, payload });
    const reply = await replies.next();
    if (reply.done || reply.value.kind !== 'retrospector-result' || reply.value.reply_to !== message_id) throw new Error('RETROSPECTOR_CHANNEL_CLOSED');
    return reply.value.payload;
  };
}

/**
 * The agent of one attempt: reads its private bootstrap, runs ONE Retrospector session with the given shell and reports how it ended. The
 * process inside the unit holds the shell (the port only gives it there), which is why it is an argument and not something built here.
 */
export async function runRetrospectorAgent(
  bootstrapPath: string,
  options: { shell(attempt: string, factoryRoot: string): Promise<InvestigationShell>; signal: AbortSignal },
) {
  // The environment starts this process BEFORE the Control writes the bootstrap: the mounts the activation names must exist first. A
  // bootstrap that never comes ends the process as a failure, never as a session without an activation.
  const bootstrap = bootstrapSchema.parse(JSON.parse(await readUntil(bootstrapPath, options.signal)));
  const channel = await connect(bootstrap.endpoint, { kind: 'worker-tool', binding: { attempt: bootstrap.attempt } });
  const lifetime = new AbortController();
  const signal = AbortSignal.any([options.signal, lifetime.signal]);
  const ask = asker(channel);
  const host: RetrospectorHost = {
    conclude: async conclusion =>
      (await ask('retrospector-conclude', {
        result: z.record(z.string(), z.json()).parse(conclusion.result),
        withheldSecrets: conclusion.withheldSecrets,
      })) as Awaited<ReturnType<RetrospectorHost['conclude']>>,
  };
  try {
    let completion: z.infer<typeof completionSchema>;
    try {
      const profile = bootstrap.profile as unknown as WorkerProfile;
      const shell = await options.shell(bootstrap.attempt, bootstrap.factoryRoot);
      // The session of the profile's Harness; the Claude Code one never loads the Pi SDK.
      completion = await retrospectorSession({ prompt: bootstrap.prompt, shell, host, signal, profile, factoryRoot: bootstrap.factoryRoot });
    } catch (error) {
      // Allowlisted codes only: never an exception text, provider output or a path.
      const named = error instanceof Error ? error.message : (error as { code?: unknown } | null)?.code;
      const code = typeof named === 'string' && /^[A-Z][A-Z0-9_]{2,63}$/.test(named) ? named : 'RETROSPECTOR_SESSION_FAILED';
      completion = { status: 'failure', code };
    }
    await ask('retrospector-completed', completion).catch(() => {
      // A completion that cannot be sent leaves the host with a closed channel, which it records as RETROSPECTOR_CHANNEL_CLOSED.
    });
  } finally {
    lifetime.abort();
    channel.close();
  }
}
