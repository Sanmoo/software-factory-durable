import { join } from 'node:path';
import type { Diagnostic } from '../contracts/index.js';
import { selectSandboxAdapter, type SandboxAdapter } from './configuration.js';
// v2 ticket 01: the installation's single adapter selection and its boot duration (pure; composition and diagnostics).
export {
  selectSandboxAdapter,
  selectSandboxAdapters,
  sandboxAdapters,
  type SandboxAdapter,
  type SandboxAdapterSelection,
  type SelectedSandboxAdapter,
} from './configuration.js';
// v2 ticket 02: the Lambda adapter's profile, the installation's account resources and the narrow port to the AWS account (CLI-backed in
// production; tests compose the in-memory account of `test/sandbox/lambda-service-fake.ts` through `lambdaService`).
import type { BootUsageReport, ChannelReport, EnvironmentBuildReport } from '../contracts/index.js';
import { lambdaEnvironmentUsage, lambdaImageBuilds } from './lambda/usage.js';
import { validateLambdaInstallation } from './lambda/validate.js';
import { createHostToolProbe, type HostToolProbe } from './lambda/host-tools.js';
export type { HostToolProbe, LambdaHostTool } from './lambda/host-tools.js';
import { createLambdaCliService } from './lambda/cli-service.js';
import type { LambdaServiceFactory } from './lambda/service.js';
export { createLambdaCliService, type AwsCliRunner } from './lambda/cli-service.js';
// v2 ticket 03: Prepare under the Lambda adapter guarantees the MicroVM image of the environment key (`lambda/image.ts`).
import { prepareLambdaImage, type LambdaImageWait } from './lambda/image.js';
export type { LambdaImageWait } from './lambda/image.js';
import type { GuestAgentSource } from './lambda/guest-image.js';
export type { GuestAgent, GuestAgentSource } from './lambda/guest-image.js';
export type { LambdaImage, LambdaImageRequest, LambdaListedMicrovm, LambdaMicrovm, LambdaMicrovmRequest } from './lambda/service.js';
// v2 ticket 15: the inventory of the installation's MicroVMs at controller start (`lambda/reconciliation.ts`).
import { reconcileLambdaInstallation, type LambdaRuntimeReconciliation } from './lambda/reconciliation.js';
export { planLambdaReconciliation, type LambdaRuntimeReconciliation } from './lambda/reconciliation.js';
// v2 ticket 15: the explicit cleanup of the installation's MicroVM images (`lambda/image-cleanup.ts`).
import { cleanupInstallationImages, type ImageCleanupResult } from './lambda/image-cleanup.js';
export { planImageCleanup, type ImageCleanupItem, type ImageCleanupResult } from './lambda/image-cleanup.js';
export type { LambdaArchitecture, LambdaService, LambdaServiceFactory, LambdaServiceFailure, LambdaServiceResult } from './lambda/service.js';
export { lambdaBootSize, type LambdaProfile } from './lambda/profile.js';
// v2 ticket 04: a boot under the Lambda adapter (RunMicrovm, channel, clone in the guest; observe and stop by the service) and the seam
// to the guest: SSH over WebSocket in production (`createSshTransport`), an in-process guest in tests (`lambdaTransport`).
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
  type BootBeginReason,
  type LambdaBootClock,
  type LambdaCheckout,
  type LambdaObservation,
  type LambdaObservationTimer,
} from './lambda/boot.js';
export type { LambdaObservationTimer } from './lambda/boot.js';
import { createSshTransport } from './lambda/ssh-transport.js';
// v2 ticket 05: the MVP role tools over a Lambda boot (`lambda/tools.ts`): the host binds each invocation to a role on the boot.
import { serveLambdaTools, type LambdaEnvironmentEnd } from './lambda/tools.js';
export type { LambdaEnvironmentEnd } from './lambda/tools.js';
export { environmentEndedCode } from './tool-binding.js';
// v2 ticket 06: the Lambda boot owner (worker launch in the host process), the channel observations that replace the host reads of the
// workspace, the evidence collection before a stop and Remove.
import { lambdaOwnerEndpoint, removeLambdaEnvironment, serveLambdaOwner, type LambdaWorkerLauncher } from './lambda/owner.js';
import { observeLambdaProposal, verifyLambdaPreservedSource } from './lambda/artifacts.js';
// v2 ticket 07: the preservation gate's observation (workspace, stash, HEAD, `ls-remote`), one fixed program over the boot's channel.
import { observeLambdaPreservation } from './lambda/preservation.js';
// The Factory's own checkpoint of an environment that is still alive: one fixed program over the boot's channel.
import { runLambdaCheckpoint } from './lambda/checkpoint.js';
import type { WorkerLaunch } from '../platform/host/index.js';
export type { LambdaWorkerLauncher } from './lambda/owner.js';
export type { BootOwnerParts } from './owner-registration.js';
export { guestUserOfRole, lambdaToolOrigin, type LambdaToolBinding, type LambdaTools } from './lambda/tools.js';
import type { GuestTransport } from './lambda/transport.js';
export type { BootBeginReason, BootEndReason, LambdaBootClock, LambdaBootRecord, LambdaCheckout, LambdaObservation } from './lambda/boot.js';
export { createSshTransport, type SshRunner } from './lambda/ssh-transport.js';
export {
  guestKeepaliveSeconds,
  guestSshPort,
  sessionPublicKey,
  type GuestExecRequest,
  type GuestExecResult,
  type GuestRefusal,
  type GuestTarget,
  type GuestTransport,
  type GuestUser,
  type LambdaChannel,
} from './lambda/transport.js';
export { installationResources, installationTagKey, operationPolicy, workTagKey, type PolicyStatement } from './lambda/installation.js';
export type { EnvironmentRef, PrepareResult } from './prepare.js';
import type { RepositoryFetchCredentials } from '../contracts/index.js';
import { createCheckouts, type CheckoutView } from './checkout.js';
export type { CheckoutRequest, CheckoutView } from './checkout.js';
import type { ArtifactSeed } from './artifact-seeds.js';
export type { ArtifactSeed } from './artifact-seeds.js';
// Ticket 26: read-only host inventory of own runtime resources for the controller boot (composition only, never a worker tool).
export { inventoryRuntime, type RuntimeListing } from './inventory.js';
export { reconcileInterruptedCaches, type CacheReconciliation } from './checkout.js';
import type { CheckoutFingerprint, CheckpointOutcome, PreservationObservation, ProposalIdentity } from '../contracts/index.js';
export type PreparedWork =
  | PrepareResult
  | {
      status: 'success';
      environment: EnvironmentRef;
      checkout: CheckoutView;
      seeds: { name: string; manifestSha256: string; reused: boolean; replaced?: string }[];
      /** Ticket 44: the environment base the root disk was copied from (declaration hash + resolved manifest). */
      base?: EnvironmentBaseIdentity;
    };
import type { EnvironmentBaseIdentity } from '../contracts/index.js';
import type { EnvironmentRef, EnvironmentRequest, PrepareResult } from './prepare.js';
export type { EnvironmentRequest } from './prepare.js';
import type { BootRef } from './lifecycle.js';
export type { BootRef } from './lifecycle.js';
import type { Observation as LifecycleObservation } from './lifecycle.js';
export type Observation = LifecycleObservation & {
  /** v2 ticket 04: what the adapter's service said about the boot, when the condition comes from a service (the Lambda adapter). */ lifecycle?: LambdaObservation['lifecycle'];
};
import type { StartResult } from './start.js';
export type { StartResult } from './start.js';
import type { StopResult } from './stop.js';
export type { StopResult } from './stop.js';
export type { EvidenceExport } from './evidence-export.js';
import type { EvidenceExport } from './evidence-export.js';
import type { RemoveResult, ResourceRemoval } from './remove.js';
import { cleanupAuthorizationSchema } from './cleanup-records.js';
export type { RemoveResult, ResourceRemoval } from './remove.js';
// The Investigation Environment of a Triage attempt, behind its own port (never `sandbox.adapter`).
export * from './investigation/index.js';
export type { InvestigationCloneRequest, InvestigationCloneResult } from './checkout.js';
/** Where the installation keeps the directories of its Investigation Environments (one per attempt), for the Control and for the agent. */
export const investigationEnvironmentRoot = (factoryRoot: string) => join(factoryRoot, 'triage', 'e');
/**
 * The clones a Triager asks for, made from the Factory-exclusive bare cache shared with the Works' checkouts (same lock and
 * reconciliation). `remoteUrl` is the tests' local upstream.
 */
export function createInvestigationClones(options: Parameters<typeof createCheckouts>[0]) {
  const checkouts = createCheckouts(options);
  return { create: (request: Parameters<typeof checkouts.investigationClone>[0]) => checkouts.investigationClone(request) };
}
import { connectReadTools, type ToolCall, type ReadResult, type ToolContext } from './read-tools.js';
export type { ToolContext, ToolCall, ReadCall, ReadResult, ToolProjection, ReadBinding } from './read-tools.js';
export type { WriteCall } from './write-tools.js';

/** Whether the adapter's storage has the environment at all: the Lambda Work's host records. */
const holds = async (root: string, environment: EnvironmentRef) => (await listLambdaEnvironments(root)).includes(environment);
const neverHeld: ResourceRemoval[] = (['disk', 'workspace', 'artifacts', 'runtime'] as const).map(resource => ({ resource, status: 'absent' }));
const removalOrder: RemoveResult['status'][] = ['failure', 'partial', 'indeterminate', 'success'];
const resourceOrder: ResourceRemoval['status'][] = ['failed', 'refused', 'removed', 'absent'];
/**
 * ADR 0011: the Limpeza of a Work removes its environment from the storage of every adapter given (an adapter that never held it
 * answers `absent`). One answer: the least concluded status, with its code, and each resource as the least concluded of its removals.
 */
export async function removeFromEveryAdapter(
  sandboxes: readonly { remove(input: { environment: EnvironmentRef; cleanup: unknown }): Promise<RemoveResult> }[],
  input: { environment: EnvironmentRef; cleanup: unknown },
): Promise<RemoveResult> {
  const results: RemoveResult[] = [];
  for (const sandbox of sandboxes) results.push(await sandbox.remove(input));
  const worst = results.reduce((left, right) => (removalOrder.indexOf(right.status) < removalOrder.indexOf(left.status) ? right : left));
  const removals = results.flatMap(result => result.resources);
  const resources = [...new Set(removals.map(item => item.resource))].map(resource => ({
    resource,
    status: resourceOrder.find(status => removals.some(item => item.resource === resource && item.status === status))!,
  }));
  return { ...worst, resources };
}

/**
 * ADR 0011: the environments of an adapter the configuration no longer lists where a boot may still run: a Lambda boot record that
 * has not ended. While any is left the installation refuses to start. Its other environments are stopped orphans: no inventory reconciles
 * them, and the Limpeza of their Work removes them.
 */
export async function retiredAdapterActivity(root: string, _adapter: SandboxAdapter): Promise<EnvironmentRef[]> {
  const live: EnvironmentRef[] = [];
  for (const environment of await listLambdaEnvironments(root))
    if ((await listLambdaBoots(root, environment)).some(record => record.phase !== 'ended')) live.push(environment);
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

/** `lambdaService` (v2 ticket 02): how the Lambda adapter reaches the AWS account; the `aws` CLI with the configured profile name by default. */
export function createSandbox({
  root,
  toolEndpoint,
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
}: {
  root: string;
  /** The adapter whose environments this port serves; every operation on an environment goes to it, never to another's storage. */
  adapter?: SandboxAdapter;
  toolEndpoint?: string;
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
}) {
  const projections = new Map<string, Promise<Awaited<ReturnType<typeof connectReadTools>>>>();
  const bindings = new Map<string, string>();
  let sshTransport: GuestTransport | undefined;
  const lambdaBoots = () => ({
    root,
    service: lambdaService,
    transport: lambdaTransport ?? (sshTransport ??= createSshTransport()),
    clock: lambdaBootClock,
    ...(lambdaObservationTimer ? { observationTimer: lambdaObservationTimer } : {}),
  });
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
      const boot = await currentLambdaBoot(root, environment);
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
    /** v2 ticket 06: where the workers of a boot connect (the boot owner's private endpoint), served by this process. */
    async workerOwnerEndpoint(context: WorkerLaunch['context']): Promise<string> {
      return lambdaOwnerEndpoint(root, context);
    },
    /** v2 ticket 04: the boots recorded for a Lambda environment (identity, reasons, size, start and end) and one of them; read-only. */
    async boots({ environment }: { environment: EnvironmentRef }) {
      return listLambdaBoots(root, environment);
    },
    async bootRecord({ environment, boot }: { environment: EnvironmentRef; boot: BootRef }) {
      return readLambdaBoot(root, environment, boot);
    },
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
     * a record (every boot of an adapter that does not declare `channelRecovery`).
     */
    async channelReport({ environment, boot }: { environment: EnvironmentRef; boot: BootRef }): Promise<ChannelReport> {
      return readLambdaChannelReport(root, environment, boot);
    },
    async executeTool(context: ToolContext, call: ToolCall, onData?: (data: Buffer) => void, signal?: AbortSignal): Promise<ReadResult> {
      const key = JSON.stringify(context);
      const previous = bindings.get(context.invocationId);
      if (previous !== undefined && previous !== key) return { status: 'failure', code: 'STALE_TOOL_CONTEXT' };
      try {
        let projection = projections.get(key);
        if (!projection) {
          const setup = toolEndpoint ? connectReadTools(toolEndpoint, context) : Promise.reject(new Error('TOOL_CHANNEL_UNAVAILABLE'));
          const pending = setup.catch(error => {
            // Retry only failed setup, never an established/revoked projection.
            // Invocation context and owner-side reservations remain immutable.
            if (projections.get(key) === pending) projections.delete(key);
            throw error;
          });
          projection = pending;
          projections.set(key, projection);
          bindings.set(context.invocationId, key);
        }
        return await (await projection).executeTool(call, onData, signal);
      } catch (error) {
        return {
          status: 'failure',
          code:
            error instanceof Error && error.message === 'STALE_TOOL_CONTEXT'
              ? 'STALE_TOOL_CONTEXT'
              : toolEndpoint
                ? 'TOOL_CHANNEL_CLOSED'
                : 'TOOL_CHANNEL_UNAVAILABLE',
        };
      }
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
    /** Ticket 48: Host fingerprint of the Work's checkout. */
    async observeCheckout({ environment }: { environment: EnvironmentRef }): Promise<CheckoutFingerprint> {
      if (!/^env-[a-f0-9]{64}$/.test(environment)) return { status: 'unavailable', code: 'ENVIRONMENT_REF_INVALID' };
      // v2 ticket 06 (decisions 2a/2d): there is no host checkout to fingerprint; progress is the Work branch on `origin` (Control's read).
      return { status: 'unavailable', code: 'CHECKOUT_NOT_ON_HOST' };
    },
    /**
     * Ticket 13 (review fix 3): Host confirmation of a preserved-source authorization: the referenced file must exist under
     * /artifacts/<kind>/<version>/ AND be listed in that version's sources.json. Control never trusts a path prefix.
     */
    async verifyPreservedSource({ environment, reference }: { environment: EnvironmentRef; reference: string }) {
      if (!/^env-[a-f0-9]{64}$/.test(environment)) return { status: 'invalid' as const, code: 'ENVIRONMENT_REF_INVALID' };
      // v2 ticket 06 (decision 2b-A): the two facts, read over the channel while the boot lives.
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
      if (cleanupAuthorizationSchema.safeParse(cleanup).success && !(await holds(root, environment))) return { status: 'success', resources: neverHeld };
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
    /** `pass`: the dispatch pass that reserved this boot (ticket 24; correlation only). */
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
      const selection = selectSandboxAdapter(configuration);
      if (selection.status !== 'selected') return { status: 'failure', code: selection.errors[0]?.code ?? 'SANDBOX_CONFIGURATION_INVALID' };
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
          profile: selection.configuration,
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
      if (selection.status !== 'selected') return { status: 'failure', code: selection.errors[0]?.code ?? 'SANDBOX_CONFIGURATION_INVALID' };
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
      // v2 ticket 02 (V2-02 Validar): a Lambda installation is diagnosed against its AWS account. An
      // invalid profile names no account, so nothing is contacted. Nothing is created or started.
      if (selection.status !== 'selected')
        return {
          configuration: { valid: false as const, errors: selection.errors },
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
