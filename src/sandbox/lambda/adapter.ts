import type {
  BootUsageReport,
  ChannelReport,
  CheckpointOutcome,
  Diagnostic,
  EnvironmentBuildReport,
  PreservationObservation,
  ProposalIdentity,
  RepositoryFetchCredentials,
} from '../../contracts/index.js';
import type { WorkerLaunch } from '../../platform/host/index.js';
import type { ArtifactSeed } from '../artifact-seeds.js';
import { cleanupAuthorizationSchema } from '../cleanup-records.js';
import { selectSandboxAdapter } from '../configuration.js';
import type { EvidenceExport } from '../evidence-export.js';
import type { BootRef, Observation as LifecycleObservation } from '../lifecycle.js';
import type { EnvironmentRef, EnvironmentRequest, PrepareResult } from '../prepare.js';
import type { RemoveResult, ResourceRemoval } from '../remove.js';
import type { StartResult } from '../start.js';
import type { StopResult } from '../stop.js';
import { observeLambdaProposal, verifyLambdaPreservedSource } from './artifacts.js';
import {
  currentLambdaBoot,
  defaultLambdaBootClock,
  listLambdaBoots,
  listLambdaEnvironments,
  observeLambdaBoot,
  openLambdaBootChannel,
  readLambdaBoot,
  readLambdaChannelReport,
  startLambdaBoot,
  stopLambdaBoot,
  type BootAdapter,
  type BootBeginReason,
  type LambdaBootClock,
  type LambdaBootDependencies,
  type LambdaCheckout,
  type LambdaObservation,
  type LambdaObservationTimer,
} from './boot.js';
import { runLambdaCheckpoint } from './checkpoint.js';
import { createLambdaCliService } from './cli-service.js';
import type { GuestAgentSource } from './guest-image.js';
import { createHostToolProbe, type HostToolProbe } from './host-tools.js';
import { cleanupInstallationImages, type ImageCleanupResult } from './image-cleanup.js';
import { prepareLambdaImage, type LambdaImageWait } from './image.js';
import { lambdaLaunch, lambdaMachine } from './machine.js';
import { lambdaOwnerEndpoint, removeLambdaEnvironment, serveLambdaOwner, type LambdaWorkerLauncher } from './owner.js';
import { observeLambdaPreservation } from './preservation.js';
import { reconcileLambdaInstallation, type LambdaRuntimeReconciliation } from './reconciliation.js';
import type { LambdaServiceFactory } from './service.js';
import { createSshTransport, lambdaIngress } from './ssh-transport.js';
import { serveLambdaTools, type LambdaEnvironmentEnd } from './tools.js';
import type { GuestTransport } from './transport.js';
import { lambdaEnvironmentUsage, lambdaImageBuilds } from './usage.js';
import { validateLambdaInstallation } from './validate.js';

/** What the Lambda adapter is composed with; `lambdaService`: how it reaches the AWS account, the `aws` CLI with the configured profile name by default. */
export type LambdaSandboxOptions = {
  root: string;
  repositoryFetch?: RepositoryFetchCredentials;
  remoteUrl?: (scope: { repository: string }) => string;
  artifactSeeds?: readonly ArtifactSeed[];
  lambdaService?: LambdaServiceFactory;
  /** Whether a host tool of the Lambda channel (`ssh`, `websocat`) can be run, for `validate`; the real PATH of the process by default. */ lambdaHostTool?: HostToolProbe;
  /** v2 ticket 03: how Prepare waits for a MicroVM image build (tests inject a fake clock). */ lambdaImageWait?: LambdaImageWait;
  /** The Factory agent a new MicroVM image is built with: the running release's by default; tests give stand-in bytes. */
  lambdaAgent?: GuestAgentSource;
  /** v2 ticket 04: the transport to the guest (SSH over WebSocket with the host's `ssh` and `websocat` by default) and the clock of the boot waits. */
  lambdaTransport?: GuestTransport;
  lambdaBootClock?: LambdaBootClock;
  /** v2 ticket 10: how the watch of a Lambda boot's environment waits between observations (tests move it by hand). */
  lambdaObservationTimer?: LambdaObservationTimer;
  /** v2 ticket 06: THIS process is the one that launches the workers of the boots it starts (the controller owner): each started Lambda boot
   * gets its boot owner here (owner endpoint, tool bindings, worker processes), closed by `stop`. Absent: boots are started without one. */
  lambdaBootOwner?: boolean;
  /** v2 ticket 06: how a worker process is launched under a Lambda boot owner (the fixed worker executable by default; tests script it). */
  lambdaWorkerLauncher?: LambdaWorkerLauncher;
};

/** What the Lambda adapter observes of a boot: the condition and what the service said about it. */
type Observation = LifecycleObservation & { lifecycle?: LambdaObservation['lifecycle'] };

const neverHeld: ResourceRemoval[] = (['disk', 'workspace', 'artifacts', 'runtime'] as const).map(resource => ({ resource, status: 'absent' }));

/** The environments of an adapter where a boot may still run: a boot record that has not ended. */
export async function liveLambdaEnvironments(root: string, adapter: BootAdapter = 'lambda'): Promise<EnvironmentRef[]> {
  const live: EnvironmentRef[] = [];
  for (const environment of await listLambdaEnvironments(root, adapter))
    if ((await listLambdaBoots(root, environment, adapter)).some(record => record.phase !== 'ended')) live.push(environment);
  return live;
}

/**
 * v2 ticket 15 (V2-33): the Operator's explicit cleanup of MicroVM images. Without `confirm` it only plans (reads); an image in use is
 * never deleted, and naming one is refused (`IMAGE_IN_USE`). `null`: the installation's adapter has no MicroVM images.
 */
export async function cleanupLambdaImages({
  root,
  configuration,
  lambdaService = createLambdaCliService,
  image,
  confirm,
}: {
  root: string;
  configuration: unknown;
  lambdaService?: LambdaServiceFactory;
  image?: string | undefined;
  confirm: boolean;
}): Promise<ImageCleanupResult | null> {
  const selection = selectSandboxAdapter(configuration);
  if (selection.status !== 'selected' || selection.adapter !== 'lambda') return null;
  const profile = selection.configuration;
  return cleanupInstallationImages({ root, service: lambdaService({ awsProfile: profile.awsProfile, region: profile.region }), profile, image, confirm });
}

/**
 * v2 ticket 15 (V2-33): the adapter's part of the controller start, for the process that has just taken exclusive ownership of the
 * installation and has started no boot yet. Under the Lambda adapter it inventories the account by the installation tag, ends the
 * MicroVMs no boot record holds and lists the ones a record still holds for Control to settle. Another adapter has no account:
 * `not-applicable`. `unavailable` means the inventory is UNKNOWN (never empty).
 */
export async function reconcileLambdaRuntime({
  root,
  configuration,
  lambdaService = createLambdaCliService,
  lambdaBootClock = defaultLambdaBootClock,
}: {
  root: string;
  configuration: unknown;
  lambdaService?: LambdaServiceFactory;
  lambdaBootClock?: LambdaBootClock;
}): Promise<LambdaRuntimeReconciliation | { status: 'not-applicable' }> {
  const selection = selectSandboxAdapter(configuration);
  if (selection.status !== 'selected' || selection.adapter !== 'lambda') return { status: 'not-applicable' };
  try {
    return await reconcileLambdaInstallation({ root, service: lambdaService, clock: lambdaBootClock }, selection.configuration);
  } catch {
    return { status: 'unavailable', code: 'MICROVM_INVENTORY_UNAVAILABLE', detail: 'the inventory could not be completed or recorded' };
  }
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
  boots: () => LambdaBootDependencies;
  launch: (configuration: unknown, environment: EnvironmentRef) => Parameters<typeof startLambdaBoot>[1]['launch'] | null;
  bootOwner: boolean;
  workerLauncher?: LambdaWorkerLauncher | undefined;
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
  boots: lambdaBoots,
  launch,
  bootOwner: lambdaBootOwner,
  workerLauncher: lambdaWorkerLauncher,
  lossMarker,
}: BootSandboxParts<A>) {
  // v2 ticket 06: the boot owners THIS process serves (owner endpoint, tool bindings and workers of each active Lambda boot).
  const lambdaOwners = new Map<
    string,
    { close(options?: { keepMarker?: boolean }): Promise<void>; ended: Promise<LambdaEnvironmentEnd>; interruptCalls(invocationId: string): number }
  >();
  /** One fixed observation program over the channel of the environment's CURRENT boot (decisions 1A and 2b-A): guest-attested. */
  const onCurrentBoot = async <T>(
    environment: EnvironmentRef,
    unavailable: T,
    read: (channel: Awaited<ReturnType<typeof openLambdaBootChannel>> & { status: 'open' }) => Promise<T>,
  ): Promise<T> => {
    try {
      const boot = await currentLambdaBoot(root, environment, adapter);
      const opened = boot ? await openLambdaBootChannel(lambdaBoots(), { environment, boot }) : null;
      if (!opened || opened.status !== 'open') return unavailable;
      try {
        return await read(opened);
      } finally {
        opened.channel.close();
      }
    } catch {
      return unavailable;
    }
  };
  return {
    /** Where the workers of a boot connect (the boot owner's private endpoint), served by this process. */
    async workerOwnerEndpoint(context: WorkerLaunch['context']): Promise<string> {
      return lambdaOwnerEndpoint(root, context, adapter);
    },
    /** v2 ticket 04: the boots recorded for a Lambda environment (identity, reasons, size, start and end) and one of them; read-only. */
    async boots({ environment }: { environment: EnvironmentRef }) {
      return listLambdaBoots(root, environment, adapter);
    },
    async bootRecord({ environment, boot }: { environment: EnvironmentRef; boot: BootRef }) {
      return readLambdaBoot(root, environment, boot, adapter);
    },
    /** v2 ticket 04: the channel to an active Lambda boot, for trusted host composition only (tool calls bind a role on top of it, ticket 05). */
    async openChannel({ environment, boot }: { environment: EnvironmentRef; boot: BootRef }) {
      return openLambdaBootChannel(lambdaBoots(), { environment, boot });
    },
    /**
     * v2 ticket 05 (V2-02 Executar ferramenta): the tool owner of an active Lambda boot, for the trusted host process that launches its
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
      /** v2 ticket 10 (V2-15): told once when the service confirmed the end of the environment this owner watches. */ environmentEnded?: (
        observed: LambdaEnvironmentEnd,
      ) => void;
    }) {
      return serveLambdaTools(lambdaBoots(), { environment, boot }, environmentEnded ? { environmentEnded } : {});
    },
    /**
     * v2 ticket 10 (V2-15): resolves when the adapter CONFIRMED, through the service, that the environment of this boot ended on its own;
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
    }): Promise<LambdaEnvironmentEnd | null> {
      const owner = lambdaOwners.get(`${environment}/${boot}`);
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
     * v2 ticket 09 (V2-13): half the rotation margin of this boot is left and the call of `invocationId` has not returned: the boot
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
      const owner = lambdaOwners.get(`${environment}/${boot}`);
      return owner ? { status: 'interrupted', calls: owner.interruptCalls(invocationId) } : { status: 'unavailable', code: 'BOOT_OWNER_NOT_HERE' };
    },
    /**
     * v2 ticket 11 (V2-21): what a dropped tool channel left unconfirmed on one boot, read from the boot's host record by any process:
     * the calls that started and whose result never arrived, and whether reconnection reached its limit. Empty for a boot without such
     * a record.
     */
    async channelReport({ environment, boot }: { environment: EnvironmentRef; boot: BootRef }): Promise<ChannelReport> {
      return readLambdaChannelReport(root, environment, boot, adapter);
    },
    /** Host-side identity of the handed-off proposal of `round` (confined reads; no host git, no guest command). */
    async observeProposal({ environment, round }: { environment: EnvironmentRef; round: number }) {
      if (!/^env-[a-f0-9]{64}$/.test(environment)) return { status: 'refused' as const, code: 'ENVIRONMENT_REF_INVALID' };
      // v2 ticket 06 (decision 1A): without a host workspace the identity is computed IN the guest by a fixed host-run program.
      return onCurrentBoot<ProposalIdentity>(environment, { status: 'unavailable', code: 'PROPOSAL_IDENTITY_UNAVAILABLE' }, opened =>
        observeLambdaProposal(opened.channel, round),
      );
    },
    /**
     * What the preservation gate observes IN the guest of a Lambda boot, by a fixed host-run program: tracked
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
    }: {
      environment: EnvironmentRef;
      boot: BootRef;
      repository: string;
      installationId: number;
      branch: string;
    }): Promise<PreservationObservation> {
      if (!/^env-[a-f0-9]{64}$/.test(environment)) return { status: 'unavailable', code: 'ENVIRONMENT_REF_INVALID' };
      if (!repositoryFetch) return { status: 'unavailable', code: 'CHECKOUT_NOT_COMPOSED' };
      let credential: { readonly token: string };
      try {
        credential = await repositoryFetch.fetch({ repository, installationId, workflows: false });
      } catch {
        return { status: 'unavailable', code: 'CHECKOUT_CREDENTIAL_UNAVAILABLE' };
      }
      try {
        const opened = await openLambdaBootChannel(lambdaBoots(), { environment, boot });
        if (opened.status !== 'open') return { status: 'unavailable', code: 'PRESERVATION_CHANNEL_UNAVAILABLE' };
        try {
          return await observeLambdaPreservation(opened.channel, {
            remote: (remoteUrl ?? ((scope: { repository: string }) => `https://github.com/${scope.repository}.git`))({ repository }),
            branch,
            token: credential.token,
          });
        } finally {
          opened.channel.close();
        }
      } catch {
        return { status: 'unavailable', code: 'PRESERVATION_OBSERVATION_FAILED' };
      } finally {
        await repositoryFetch.revoke(credential).catch(() => {});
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
        const opened = await openLambdaBootChannel(lambdaBoots(), { environment, boot });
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
      return onCurrentBoot<{ status: 'verified' | 'invalid'; code: string }>(environment, { status: 'invalid', code: 'PRESERVED_SOURCE_UNAVAILABLE' }, opened =>
        verifyLambdaPreservedSource(opened.channel, reference),
      );
    },
    /** Ticket 17: copy the own environment's review/spec/instructions evidence into a caller-owned private directory before removal. */
    async exportEvidence(_input: { environment: EnvironmentRef; destination: string }): Promise<EvidenceExport> {
      // v2 ticket 06 (decision 2c): a Lambda environment's evidence was collected before each boot stopped; nothing is left to export.
      return { status: 'absent' };
    },
    async remove({ environment, cleanup }: { environment: EnvironmentRef; cleanup: unknown }): Promise<RemoveResult> {
      // The Limpeza goes to every adapter; one that never held the Work's environment has nothing of it to remove.
      if (cleanupAuthorizationSchema.safeParse(cleanup).success && !(await listLambdaEnvironments(root, adapter)).includes(environment))
        return { status: 'success', resources: neverHeld };
      for (const [key, owner] of lambdaOwners)
        if (key.startsWith(`${environment}/`)) {
          lambdaOwners.delete(key);
          await owner.close().catch(() => {});
        }
      try {
        return await removeLambdaEnvironment(lambdaBoots(), { environment, cleanup });
      } catch {
        return { status: 'indeterminate', code: 'REMOVE_UNAVAILABLE', resources: [] };
      }
    },
    async stop({ environment, boot, reason }: { environment: EnvironmentRef; boot: BootRef; reason: string }): Promise<StopResult> {
      // v2 ticket 04 (V2-02 Parar): a Lambda boot is ended by the service and confirmed by it; no disk is kept.
      // v2 ticket 06: the boot owner of this process ends first (bindings, workers, channel); the stop then collects over its own connection.
      const owner = lambdaOwners.get(`${environment}/${boot}`);
      lambdaOwners.delete(`${environment}/${boot}`);
      // v2 ticket 13 (Operator decision 7): a boot ended as a loss keeps its loss marker holder for the terminate hook.
      await owner?.close({ keepMarker: reason === 'loss' }).catch(() => {});
      try {
        return await stopLambdaBoot(lambdaBoots(), { environment, boot, reason });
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
      checkout?: Omit<LambdaCheckout, 'credential'> & { credential?: LambdaCheckout['credential']; installationId?: number };
      reason?: BootBeginReason;
    }): Promise<StartResult> {
      const launching = launch(configuration, environment);
      if (!launching) return { status: 'failure', code: 'SANDBOX_CONFIGURATION_INVALID' };
      // v2 ticket 06 (V2-24): without a credential given, the clone uses the host's one-fetch reduced credential (Contents:read), delivered
      // as process environment of that one `git` in the guest and revoked right after (one attempt), never kept anywhere.
      let fetched: { readonly token: string } | null = null;
      if (checkout && !checkout.credential) {
        if (!repositoryFetch || checkout.installationId === undefined) return { status: 'failure', code: 'CHECKOUT_NOT_COMPOSED' };
        try {
          fetched = await repositoryFetch.fetch({ repository: checkout.repository, installationId: checkout.installationId, workflows: false });
        } catch {
          return { status: 'failure', code: 'CHECKOUT_CREDENTIAL_UNAVAILABLE' };
        }
      }
      let started: Awaited<ReturnType<typeof startLambdaBoot>>;
      try {
        const credential = checkout?.credential ?? fetched;
        started = await startLambdaBoot(lambdaBoots(), {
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
        if (fetched) await repositoryFetch!.revoke(fetched).catch(() => {});
      }
      if (started.status !== 'success' || !lambdaBootOwner) return started;
      // The boot is usable only with its owner: the endpoint the workers of this boot connect to, served by this process.
      const owner = await serveLambdaOwner(
        {
          ...lambdaBoots(),
          ...(lambdaWorkerLauncher ? { launcher: lambdaWorkerLauncher } : {}),
          lossMarker,
          remoteUrl: remoteUrl ?? (scope => `https://github.com/${scope.repository}.git`),
        },
        { environment, boot: started.boot },
      ).catch(() => ({ status: 'unavailable' as const, code: 'BOOT_OWNER_UNAVAILABLE' }));
      if (owner.status !== 'serving') {
        const stopped = await stopLambdaBoot(lambdaBoots(), { environment, boot: started.boot, reason: 'end' }).catch(() => null);
        return stopped?.cessationConfirmed
          ? { status: 'failure', code: owner.code, boot: started.boot }
          : { status: 'indeterminate', code: 'CESSATION_NOT_CONFIRMED', boot: started.boot, detail: owner.code };
      }
      lambdaOwners.set(`${environment}/${started.boot}`, owner);
      return started;
    },
    async observe({ environment, boot }: { environment: EnvironmentRef; boot?: BootRef }): Promise<Observation> {
      // v2 ticket 04 (V2-02 Observar): the condition of a Lambda boot is the service's own answer, read by any process from the boot's record.
      try {
        return await observeLambdaBoot(lambdaBoots(), { environment, ...(boot === undefined ? {} : { boot }) });
      } catch {
        return { condition: 'indeterminate', cessationConfirmed: false, consumption: 'unavailable' };
      }
    },
  };
}

/** The operations of a Sandbox port on the Lambda adapter's environments (the tool calls of a worker are the port's, not the adapter's). */
export function createLambdaSandbox({
  root,
  repositoryFetch,
  remoteUrl,
  artifactSeeds = [],
  lambdaService = createLambdaCliService,
  lambdaHostTool = createHostToolProbe(),
  lambdaImageWait,
  lambdaAgent,
  lambdaTransport,
  lambdaBootClock = defaultLambdaBootClock,
  lambdaObservationTimer,
  lambdaBootOwner = false,
  lambdaWorkerLauncher,
}: LambdaSandboxOptions) {
  let sshTransport: GuestTransport | undefined;
  const lambdaBoots = (): LambdaBootDependencies => ({
    root,
    adapter: 'lambda',
    machine: lambdaMachine(lambdaService),
    transport: lambdaTransport ?? (sshTransport ??= createSshTransport({ ingress: lambdaIngress })),
    clock: lambdaBootClock,
    ...(lambdaObservationTimer ? { observationTimer: lambdaObservationTimer } : {}),
  });
  return {
    ...createBootSandbox({
      root,
      adapter: 'lambda',
      repositoryFetch,
      remoteUrl,
      artifactSeeds,
      boots: lambdaBoots,
      launch: (configuration, environment) => {
        const selection = selectSandboxAdapter(configuration);
        if (selection.status !== 'selected' || selection.adapter !== 'lambda') return null;
        return () => lambdaLaunch(root, environment, selection.configuration, lambdaService);
      },
      bootOwner: lambdaBootOwner,
      workerLauncher: lambdaWorkerLauncher,
      // v2 ticket 12: the guest's terminate hook pushes the loss marker of a boot that dies.
      lossMarker: true,
    }),
    /**
     * v2 ticket 14 (V2-32): what the boots of one environment consumed, in adapter-neutral terms (seconds, size label, reasons), read from
     * the host records of every boot of the Work. An environment whose adapter does not measure boots is `unavailable`, never empty.
     */
    async usage({ environment }: { environment: EnvironmentRef }): Promise<BootUsageReport> {
      return lambdaEnvironmentUsage(root, environment);
    },
    /** v2 ticket 14 (V2-32): builds of the environment base per environment key, as this installation recorded them. */
    async environmentBuilds(): Promise<EnvironmentBuildReport> {
      return lambdaImageBuilds(root);
    },
    /** `environment`/`retryEnvironmentBase` (ticket 44): the Work's pinned declaration and the operator's retry of a failed base preparation. */
    async prepare({
      workId,
      configuration,
      environment,
      retryEnvironmentBase,
    }: {
      workId: string;
      configuration: unknown;
      environment?: EnvironmentRequest;
      retryEnvironmentBase?: boolean;
    }): Promise<PrepareResult> {
      // v2 ticket 03 (V2-02 Preparar): under the Lambda adapter Prepare guarantees the MicroVM image of the environment key. There is no host
      // checkout, disk or artifact seed (the clone happens in the guest at start, ticket 04): the result carries the environment and its base.
      const selection = selectSandboxAdapter(configuration);
      if (selection.status !== 'selected' || selection.adapter !== 'lambda') return { status: 'failure', code: 'SANDBOX_CONFIGURATION_INVALID' };
      const profile = selection.configuration;
      try {
        return await prepareLambdaImage({
          root,
          workId,
          profile,
          environment,
          retry: retryEnvironmentBase,
          service: lambdaService({ awsProfile: profile.awsProfile, region: profile.region }),
          wait: lambdaImageWait,
          now: lambdaBootClock.now,
          agent: lambdaAgent,
          transport: lambdaBoots().transport,
          clock: lambdaBootClock,
        });
      } catch {
        return { status: 'indeterminate', code: 'ENVIRONMENT_PREPARATION_UNAVAILABLE' };
      }
    },
    /** `concurrency` (V2-30): the installation's Builder concurrency, for the adapter's own capacity diagnostic. */
    async validate(configuration: unknown, { concurrency }: { concurrency?: number } = {}) {
      const selection = selectSandboxAdapter(configuration);
      // A Lambda installation is diagnosed against its AWS account. An
      // invalid profile names no account, so nothing is contacted. Nothing is created or started.
      if (selection.status !== 'selected' || selection.adapter !== 'lambda')
        return {
          configuration: {
            valid: false as const,
            errors: selection.status === 'refused' ? selection.errors : [{ code: 'SANDBOX_CONFIGURATION_INVALID' as const, path: 'sandbox.adapter' }],
          },
          checks: [] as Diagnostic[],
          versions: {} as Record<string, string | null>,
        };
      const profile = selection.configuration;
      return {
        configuration: { valid: true as const, effective: profile },
        versions: {} as Record<string, string | null>,
        checks: [
          ...(await validateLambdaInstallation({
            profile,
            concurrency,
            service: lambdaService({ awsProfile: profile.awsProfile, region: profile.region }),
            hostTool: lambdaHostTool,
          })),
        ],
      };
    },
  };
}
