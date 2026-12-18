import {
  credentialFailureDetail,
  failureDetail,
  type ChannelReport,
  type CheckpointOutcome,
  type PreservationObservation,
  type ProposalIdentity,
  type RepositoryFetchCredentials,
} from '../../contracts/index.js';
import type { WorkerLaunch } from '../../platform/host/index.js';
import type { ArtifactSeed } from '../artifact-seeds.js';
import type { HostToolProbe } from '../host-tools.js';
import type { GuestTransport } from '../lambda/transport.js';
import { cleanupAuthorizationSchema } from '../cleanup-records.js';
import type { EvidenceExport } from '../evidence-export.js';
import type { BootRef, Observation as LifecycleObservation } from '../lifecycle.js';
import type { EnvironmentRef } from '../prepare.js';
import type { RemoveResult, ResourceRemoval } from '../remove.js';
import type { StartResult } from '../start.js';
import type { StopResult } from '../stop.js';
import { observeLambdaProposal, verifyLambdaPreservedSource } from '../lambda/artifacts.js';
import {
  currentBoot,
  listBoots,
  listBootEnvironments,
  observeBoot,
  openBootChannel,
  readBoot,
  readChannelReport,
  startBoot,
  stopBoot,
  type BootAdapter,
  type BootBeginReason,
  type BootDependencies,
  type BootCheckout,
  type BootObservation,
  type BootClock,
  type ObservationTimer,
} from './life.js';
import { runLambdaCheckpoint } from '../lambda/checkpoint.js';
import { bootOwnerEndpoint, removeBootEnvironment, serveChannelBootOwner, type BootWorkerLauncher } from './owner.js';
import { observeLambdaPreservation } from '../lambda/preservation.js';
import { serveBootTools, type BootEnvironmentEnd } from './tools.js';

/** What every adapter whose boots live here is composed with, beside its own service. */
type BootSandboxCommon = {
  root: string;
  repositoryFetch?: RepositoryFetchCredentials;
  remoteUrl?: (scope: { repository: string }) => string;
  artifactSeeds?: readonly ArtifactSeed[];
  /** Whether a host tool of the channel (`ssh`, `websocat`) can be run, for `validate`; the real PATH of the process by default. */
  hostTool?: HostToolProbe;
};
/** How the boots of one adapter are composed; each option carries the adapter's prefix (`lambdaTransport`, `daytonaBootClock`). */
type BootComposition = {
  /** The transport to the guest: SSH over WebSocket with the host's `ssh` and `websocat` by default. */
  transport: GuestTransport;
  /** The clock of the boot waits (tests move a fake one). */
  bootClock: BootClock;
  /** How the watch of a boot's environment waits between observations (tests move it by hand). */
  observationTimer: ObservationTimer;
  /**
   * THIS process is the one that launches the workers of the boots it starts (the controller owner): each started boot gets its boot
   * owner here (owner endpoint, tool bindings, worker processes), closed by `stop`. Absent: boots are started without one.
   */
  bootOwner: boolean;
  /** How a worker process is launched under a boot owner (the fixed worker executable by default; tests script it). */
  workerLauncher: BootWorkerLauncher;
};
/** The options of an adapter whose boots live here, under its prefix `P`, so one options object can compose several adapters. */
export type BootSandboxOptions<P extends string> = BootSandboxCommon & { [K in keyof BootComposition as `${P}${Capitalize<K>}`]?: BootComposition[K] };

/** What a boot sandbox observes of a boot: the condition and what the adapter's service said about it. */
type Observation = LifecycleObservation & { lifecycle?: BootObservation['lifecycle'] };

const neverHeld: ResourceRemoval[] = (['disk', 'workspace', 'artifacts', 'runtime'] as const).map(resource => ({ resource, status: 'absent' }));

/** The environments of an adapter where a boot may still run: a boot record that has not ended. */
export async function liveBootEnvironments(root: string, adapter: BootAdapter): Promise<EnvironmentRef[]> {
  const live: EnvironmentRef[] = [];
  for (const environment of await listBootEnvironments(root, adapter))
    if ((await listBoots(root, environment, adapter)).some(record => record.phase !== 'ended')) live.push(environment);
  return live;
}

/**
 * What the boot operations of a Sandbox port are composed with, whatever the adapter: where its records are, how it reaches the machine of
 * a boot (`boots`), how it starts a new one from its own configuration (`launch`: `null` when the configuration is not this adapter's),
 * whether THIS process hosts the boot owners and whether the guest pushes a loss marker when it ends.
 */
export type BootSandboxParts<A extends BootAdapter> = {
  root: string;
  adapter: A;
  repositoryFetch?: RepositoryFetchCredentials | undefined;
  remoteUrl?: ((scope: { repository: string }) => string) | undefined;
  artifactSeeds: readonly ArtifactSeed[];
  boots: () => BootDependencies;
  launch: (configuration: unknown, environment: EnvironmentRef) => Parameters<typeof startBoot>[1]['launch'] | null;
  bootOwner: boolean;
  workerLauncher?: BootWorkerLauncher | undefined;
  lossMarker: boolean;
};

/**
 * The operations of a Sandbox port on the boots of an adapter whose guest runs the Factory agent behind the SSH channel (the tool calls of
 * a worker are the port's, not the adapter's). The adapter adds its own Prepare, validation and usage.
 */
export function createBootSandbox<A extends BootAdapter>({
  root,
  adapter,
  repositoryFetch,
  remoteUrl,
  artifactSeeds,
  boots,
  launch,
  bootOwner,
  workerLauncher,
  lossMarker,
}: BootSandboxParts<A>) {
  // The boot owners THIS process serves (owner endpoint, tool bindings and workers of each active boot).
  const owners = new Map<
    string,
    { close(options?: { keepMarker?: boolean }): Promise<void>; ended: Promise<BootEnvironmentEnd>; interruptCalls(invocationId: string): number }
  >();
  /**
   * One fixed observation program over the channel of the environment's CURRENT boot: guest-attested. When it cannot read, `unavailable`
   * receives the cause as a `detail`: `NO_CURRENT_BOOT`, the code of a channel that did not open, or the cut message of what was thrown.
   */
  const onCurrentBoot = async <T>(
    environment: EnvironmentRef,
    unavailable: (detail: string) => T,
    read: (channel: Awaited<ReturnType<typeof openBootChannel>> & { status: 'open' }) => Promise<T>,
  ): Promise<T> => {
    try {
      const boot = await currentBoot(root, environment, adapter);
      if (!boot) return unavailable('NO_CURRENT_BOOT');
      const opened = await openBootChannel(boots(), { environment, boot });
      if (opened.status !== 'open') return unavailable(opened.code);
      try {
        return await read(opened);
      } finally {
        opened.channel.close();
      }
    } catch (error) {
      return unavailable(failureDetail(error instanceof Error ? error.message : String(error)));
    }
  };
  return {
    /** Where the workers of a boot connect (the boot owner's private endpoint), served by this process. */
    async workerOwnerEndpoint(context: WorkerLaunch['context']): Promise<string> {
      return bootOwnerEndpoint(root, context, adapter);
    },
    /** The boots recorded for an environment (identity, reasons, size, start and end) and one of them; read-only. */
    async boots({ environment }: { environment: EnvironmentRef }) {
      return listBoots(root, environment, adapter);
    },
    async bootRecord({ environment, boot }: { environment: EnvironmentRef; boot: BootRef }) {
      return readBoot(root, environment, boot, adapter);
    },
    /** The channel to an active boot, for trusted host composition only (tool calls bind a role on top of it). */
    async openChannel({ environment, boot }: { environment: EnvironmentRef; boot: BootRef }) {
      return openBootChannel(boots(), { environment, boot });
    },
    /**
     * The tool owner of an active boot, for the trusted host process that launches its
     * workers. `tools.bind` binds one invocation to its role on the boot and serves the unchanged worker tool endpoint; reviewers get
     * `read` and `bash` and run in the guest as the read-only `reviewer` user.
     */
    async serveTools({
      environment,
      boot,
      environmentEnded,
    }: {
      environment: EnvironmentRef;
      boot: BootRef;
      /** Told once when the service confirmed the end of the environment this owner watches. */ environmentEnded?: (observed: BootEnvironmentEnd) => void;
    }) {
      return serveBootTools(boots(), { environment, boot }, environmentEnded ? { environmentEnded } : {});
    },
    /**
     * Resolves when the adapter CONFIRMED, through the service, that the environment of this boot ended on its own;
     * `null` once `signal` aborts. Only the boot owner of this process watches, at the interval of the adapter's profile (never given to
     * the caller); a boot without an owner here never resolves.
     */
    awaitEnvironmentEnd({
      environment,
      boot,
      signal,
    }: {
      environment: EnvironmentRef;
      boot: BootRef;
      signal: AbortSignal;
    }): Promise<BootEnvironmentEnd | null> {
      const owner = owners.get(`${environment}/${boot}`);
      return new Promise(resolve => {
        if (signal.aborted) {
          resolve(null);
          return;
        }
        signal.addEventListener('abort', () => resolve(null), { once: true });
        void owner?.ended.then(resolve);
      });
    },
    /**
     * Half the rotation margin of this boot is left and the call of `invocationId` has not returned: the boot
     * owner of this process interrupts it (connection closed, process group ended; the call answers "indeterminate" and the invocation
     * goes on). `unavailable` for a boot without an owner here, which is every boot of an adapter that declares no boot duration.
     */
    async interruptCalls({
      environment,
      boot,
      invocationId,
    }: {
      environment: EnvironmentRef;
      boot: BootRef;
      invocationId: string;
    }): Promise<{ status: 'interrupted'; calls: number } | { status: 'unavailable'; code: string }> {
      const owner = owners.get(`${environment}/${boot}`);
      return owner ? { status: 'interrupted', calls: owner.interruptCalls(invocationId) } : { status: 'unavailable', code: 'BOOT_OWNER_NOT_HERE' };
    },
    /**
     * What a dropped tool channel left unconfirmed on one boot, read from the boot's host record by any process:
     * the calls that started and whose result never arrived, and whether reconnection reached its limit. Empty for a boot without such
     * a record.
     */
    async channelReport({ environment, boot }: { environment: EnvironmentRef; boot: BootRef }): Promise<ChannelReport> {
      return readChannelReport(root, environment, boot, adapter);
    },
    /** Host-side identity of the handed-off proposal of `round` (confined reads; no host git, no guest command). */
    async observeProposal({ environment, round }: { environment: EnvironmentRef; round: number }) {
      if (!/^env-[a-f0-9]{64}$/.test(environment)) return { status: 'refused' as const, code: 'ENVIRONMENT_REF_INVALID' };
      // Without a host workspace the identity is computed IN the guest by a fixed host-run program.
      return onCurrentBoot<ProposalIdentity>(
        environment,
        detail => ({ status: 'unavailable', code: 'PROPOSAL_IDENTITY_UNAVAILABLE', detail }),
        opened => observeLambdaProposal(opened.channel, round),
      );
    },
    /**
     * What the preservation gate observes IN the guest of a boot, by a fixed host-run program: tracked
     * changes, untracked files that are not ignored, stash, HEAD, and the Work branch tip `ls-remote` returns for the repository URL the
     * HOST names. `ls-remote` uses the host's one-fetch reduced credential (Contents:read), delivered as process environment of that
     * one `git` and revoked right after. Guest-attested: the caller confirms the tip with its own read of `origin`.
     */
    async preservationGate({
      environment,
      boot,
      repository,
      installationId,
      branch,
      workflowsBase,
    }: {
      environment: EnvironmentRef;
      boot: BootRef;
      repository: string;
      installationId: number;
      branch: string;
      /** Ticket #1155: the Execution's base commit, when the repository does not let the Factory change workflows (`PreservationRequest`). */
      workflowsBase?: string | undefined;
    }): Promise<PreservationObservation> {
      if (!/^env-[a-f0-9]{64}$/.test(environment)) return { status: 'unavailable', code: 'ENVIRONMENT_REF_INVALID' };
      if (!repositoryFetch) return { status: 'unavailable', code: 'CHECKOUT_NOT_COMPOSED' };
      let credential: { readonly token: string };
      try {
        credential = await repositoryFetch.fetch({ repository, installationId, workflows: false });
      } catch (error) {
        return { status: 'unavailable', code: 'CHECKOUT_CREDENTIAL_UNAVAILABLE', detail: credentialFailureDetail(error) };
      }
      try {
        const opened = await openBootChannel(boots(), { environment, boot });
        if (opened.status !== 'open') return { status: 'unavailable', code: 'PRESERVATION_CHANNEL_UNAVAILABLE' };
        try {
          return await observeLambdaPreservation(opened.channel, {
            remote: (remoteUrl ?? ((scope: { repository: string }) => `https://github.com/${scope.repository}.git`))({ repository }),
            branch,
            token: credential.token,
            workflowsBase,
          });
        } finally {
          opened.channel.close();
        }
      } catch {
        return { status: 'unavailable', code: 'PRESERVATION_OBSERVATION_FAILED' };
      } finally {
        await repositoryFetch.revoke(credential).catch(() => {
          // The fetch credential only reads the repository and expires on its own; the observation is answered either way.
        });
      }
    },
    /**
     * The Factory's own checkpoint IN the guest of `boot`, by a fixed host-run program: what the Builder left uncommitted is committed
     * under the Factory's identity and published to the Work branch, unless it holds a secret. The credential is the Builder's grant that
     * Control hands over; it reaches that one command through the process environment and is kept nowhere.
     */
    async checkpoint({
      environment,
      boot,
      repository,
      branch,
      lease,
      published,
      credential,
    }: {
      environment: EnvironmentRef;
      boot: BootRef;
      repository: string;
      branch: string;
      lease: string | null;
      published: string | null;
      credential: { readonly token: string };
    }): Promise<CheckpointOutcome> {
      if (!/^env-[a-f0-9]{64}$/.test(environment)) return { status: 'unavailable', code: 'ENVIRONMENT_REF_INVALID' };
      const remote = (remoteUrl ?? ((scope: { repository: string }) => `https://github.com/${scope.repository}.git`))({ repository });
      const request = { remote, branch, lease, published, token: credential.token };
      try {
        const opened = await openBootChannel(boots(), { environment, boot });
        if (opened.status !== 'open') return { status: 'unavailable', code: 'CHECKPOINT_CHANNEL_UNAVAILABLE' };
        try {
          return await runLambdaCheckpoint(opened.channel, request);
        } finally {
          opened.channel.close();
        }
      } catch {
        return { status: 'unavailable', code: 'CHECKPOINT_FAILED' };
      }
    },
    /**
     * Host confirmation of a preserved-source authorization: the referenced file must exist under
     * /artifacts/<kind>/<version>/ AND be listed in that version's sources.json. Control never trusts a path prefix.
     */
    async verifyPreservedSource({ environment, reference }: { environment: EnvironmentRef; reference: string }) {
      if (!/^env-[a-f0-9]{64}$/.test(environment)) return { status: 'invalid' as const, code: 'ENVIRONMENT_REF_INVALID' };
      // The two facts, read over the channel while the boot lives.
      return onCurrentBoot<{ status: 'verified' | 'invalid'; code: string; detail?: string }>(
        environment,
        detail => ({ status: 'invalid', code: 'PRESERVED_SOURCE_UNAVAILABLE', detail }),
        opened => verifyLambdaPreservedSource(opened.channel, reference),
      );
    },
    /** Copy the own environment's review/spec/instructions evidence into a caller-owned private directory before removal. */
    async exportEvidence(_input: { environment: EnvironmentRef; destination: string }): Promise<EvidenceExport> {
      // An environment's evidence was collected before each boot stopped; nothing is left to export.
      return { status: 'absent' };
    },
    async remove({ environment, cleanup }: { environment: EnvironmentRef; cleanup: unknown }): Promise<RemoveResult> {
      // The Limpeza goes to every adapter; one that never held the Work's environment has nothing of it to remove.
      if (cleanupAuthorizationSchema.safeParse(cleanup).success && !(await listBootEnvironments(root, adapter)).includes(environment))
        return { status: 'success', resources: neverHeld };
      for (const [key, owner] of owners)
        if (key.startsWith(`${environment}/`)) {
          owners.delete(key);
          await owner.close().catch(() => {
            // The stop below collects the environment over its own connection whatever the owner's close answered.
          });
        }
      try {
        return await removeBootEnvironment(boots(), { environment, cleanup });
      } catch {
        return { status: 'indeterminate', code: 'REMOVE_UNAVAILABLE', resources: [] };
      }
    },
    async stop({ environment, boot, reason }: { environment: EnvironmentRef; boot: BootRef; reason: string }): Promise<StopResult> {
      // A boot is ended by the adapter's service and confirmed by it; no disk is kept.
      // The boot owner of this process ends first (bindings, workers, channel); the stop then collects over its own connection.
      const owner = owners.get(`${environment}/${boot}`);
      owners.delete(`${environment}/${boot}`);
      // A boot ended as a loss keeps its loss marker holder for the terminate hook.
      await owner?.close({ keepMarker: reason === 'loss' }).catch(() => {
        // The stop below collects the boot over its own connection whatever the owner's close answered.
      });
      try {
        return await stopBoot(boots(), { environment, boot, reason });
      } catch {
        return { status: 'indeterminate', code: 'STOP_UNAVAILABLE', cessationConfirmed: false };
      }
    },
    /** `pass`: the dispatch pass that reserved this boot (correlation only). */
    /** `checkout`/`reason`: the starting commit is cloned from `origin` INSIDE the guest with the given in-memory credential, and the
     * boot is recorded as a first start or a planned swap. */
    async start({
      environment,
      configuration,
      checkout,
      reason,
    }: {
      environment: EnvironmentRef;
      configuration: unknown;
      pass?: string;
      checkout?: Omit<BootCheckout, 'credential'> & { credential?: BootCheckout['credential']; installationId?: number };
      reason?: BootBeginReason;
    }): Promise<StartResult> {
      const launching = launch(configuration, environment);
      if (!launching) return { status: 'failure', code: 'SANDBOX_CONFIGURATION_INVALID' };
      // Without a credential given, the clone uses the host's one-fetch reduced credential (Contents:read), delivered
      // as process environment of that one `git` in the guest and revoked right after (one attempt), never kept anywhere.
      let fetched: { readonly token: string } | null = null;
      if (checkout && !checkout.credential) {
        if (!repositoryFetch || checkout.installationId === undefined) return { status: 'failure', code: 'CHECKOUT_NOT_COMPOSED' };
        try {
          fetched = await repositoryFetch.fetch({ repository: checkout.repository, installationId: checkout.installationId, workflows: false });
        } catch (error) {
          return { status: 'failure', code: 'CHECKOUT_CREDENTIAL_UNAVAILABLE', detail: credentialFailureDetail(error) };
        }
      }
      let started: Awaited<ReturnType<typeof startBoot>>;
      try {
        const credential = checkout?.credential ?? fetched;
        started = await startBoot(boots(), {
          environment,
          launch: launching,
          seeds: artifactSeeds,
          ...(checkout && credential
            ? {
                checkout: {
                  repository: checkout.repository,
                  commit: checkout.commit,
                  ...(checkout.branch === undefined ? {} : { branch: checkout.branch }),
                  credential,
                },
              }
            : {}),
          ...(reason ? { reason } : {}),
          remoteUrl: remoteUrl ?? (scope => `https://github.com/${scope.repository}.git`),
        });
      } catch {
        return { status: 'indeterminate', code: 'START_UNAVAILABLE' };
      } finally {
        if (fetched)
          await repositoryFetch!.revoke(fetched).catch(() => {
            // The fetch credential only reads the repository and expires on its own; the start is answered either way.
          });
      }
      if (started.status !== 'success' || !bootOwner) return started;
      // The boot is usable only with its owner: the endpoint the workers of this boot connect to, served by this process.
      const owner = await serveChannelBootOwner(
        {
          ...boots(),
          ...(workerLauncher ? { launcher: workerLauncher } : {}),
          lossMarker,
          remoteUrl: remoteUrl ?? (scope => `https://github.com/${scope.repository}.git`),
        },
        { environment, boot: started.boot },
      ).catch(() => ({ status: 'unavailable' as const, code: 'BOOT_OWNER_UNAVAILABLE' }));
      if (owner.status !== 'serving') {
        const stopped = await stopBoot(boots(), { environment, boot: started.boot, reason: 'end' }).catch(() => null);
        return stopped?.cessationConfirmed
          ? { status: 'failure', code: owner.code, boot: started.boot }
          : { status: 'indeterminate', code: 'CESSATION_NOT_CONFIRMED', boot: started.boot, detail: owner.code };
      }
      owners.set(`${environment}/${started.boot}`, owner);
      return started;
    },
    async observe({ environment, boot }: { environment: EnvironmentRef; boot?: BootRef }): Promise<Observation> {
      // The condition of a boot is the adapter's service's own answer, read by any process from the boot's record.
      try {
        return await observeBoot(boots(), { environment, ...(boot === undefined ? {} : { boot }) });
      } catch {
        return { condition: 'indeterminate', cessationConfirmed: false, consumption: 'unavailable' };
      }
    },
  };
}
