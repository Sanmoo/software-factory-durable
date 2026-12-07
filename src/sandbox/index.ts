import { join } from 'node:path';
import type { SandboxAdapter } from './configuration.js';
import type { EnvironmentRef, PrepareResult } from './prepare.js';
import type { RemoveResult, ResourceRemoval } from './remove.js';
import { cleanupLambdaImages, createLambdaSandbox, liveLambdaEnvironments, reconcileLambdaRuntime, type LambdaSandboxOptions } from './lambda/adapter.js';
import { createDaytonaSandbox, type DaytonaSandboxOptions } from './daytona/adapter.js';
// The Daytona adapter's profile and the narrow port to the Daytona organization (the SDK in production; tests compose the in-memory
// account of `test/sandbox/daytona-service-fake.ts` through `daytonaService`).
export type { DaytonaProfile } from './daytona/profile.js';
export type { DaytonaImageWait } from './daytona/image.js';
export type {
  DaytonaCpuCatalog,
  DaytonaImage,
  DaytonaImageRequest,
  DaytonaSandbox,
  DaytonaSandboxRequest,
  DaytonaService,
  DaytonaServiceFactory,
  DaytonaServiceFailure,
  DaytonaServiceResult,
} from './daytona/service.js';
// The Lambda adapter's own image cleanup and controller-start reconciliation; the module's are `cleanupImages` and `reconcileRuntime`.
export { cleanupLambdaImages, reconcileLambdaRuntime } from './lambda/adapter.js';
// The installation's single adapter selection and its boot duration (pure; composition and diagnostics).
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
export type { HostToolProbe, LambdaHostTool } from './lambda/host-tools.js';
export { createLambdaCliService, type AwsCliRunner } from './lambda/cli-service.js';
// v2 ticket 03: Prepare under the Lambda adapter guarantees the MicroVM image of the environment key (`lambda/image.ts`).
export type { LambdaImageWait } from './lambda/image.js';
export type { GuestAgent, GuestAgentSource } from './lambda/guest-image.js';
export type { LambdaImage, LambdaImageRequest, LambdaListedMicrovm, LambdaMicrovm, LambdaMicrovmRequest } from './lambda/service.js';
// v2 ticket 15: the inventory of the installation's MicroVMs at controller start (`lambda/reconciliation.ts`).
export { planLambdaReconciliation, type LambdaRuntimeReconciliation } from './lambda/reconciliation.js';
// v2 ticket 15: the explicit cleanup of the installation's MicroVM images (`lambda/image-cleanup.ts`).
export { planImageCleanup, type ImageCleanupItem, type ImageCleanupResult } from './lambda/image-cleanup.js';
export type { LambdaArchitecture, LambdaService, LambdaServiceFactory, LambdaServiceFailure, LambdaServiceResult } from './lambda/service.js';
export { lambdaBootSize, type LambdaProfile } from './lambda/profile.js';
// v2 ticket 04: a boot under the Lambda adapter (RunMicrovm, channel, clone in the guest; observe and stop by the service) and the seam
// to the guest: SSH over WebSocket in production (`createSshTransport`), an in-process guest in tests (`lambdaTransport`).
import type { LambdaObservation } from './lambda/boot.js';
export type { LambdaObservationTimer } from './lambda/boot.js';
// v2 ticket 05: the MVP role tools over a Lambda boot (`lambda/tools.ts`): the host binds each invocation to a role on the boot.
export type { LambdaEnvironmentEnd } from './lambda/tools.js';
export { environmentEndedCode } from './tool-binding.js';
// v2 ticket 06: the Lambda boot owner (worker launch in the host process), the channel observations that replace the host reads of the
// workspace, the evidence collection before a stop and Remove.
export type { LambdaWorkerLauncher } from './lambda/owner.js';
export type { BootOwnerParts } from './owner-registration.js';
export { guestUserOfRole, lambdaToolOrigin, type LambdaToolBinding, type LambdaTools } from './lambda/tools.js';
export type { BootBeginReason, BootEndReason, LambdaBootClock, LambdaBootRecord, LambdaCheckout, LambdaObservation } from './lambda/boot.js';
export { createSshTransport, lambdaIngress, type GuestIngress, type SshRunner } from './lambda/ssh-transport.js';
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
import { createCheckouts, type CheckoutView } from './checkout.js';
export type { CheckoutRequest, CheckoutView } from './checkout.js';
export type { ArtifactSeed } from './artifact-seeds.js';
// Ticket 26: read-only host inventory of own runtime resources for the controller boot (composition only, never a worker tool).
export { inventoryRuntime, type RuntimeListing } from './inventory.js';
export { reconcileInterruptedCaches, type CacheReconciliation } from './checkout.js';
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
export type { EnvironmentRequest } from './prepare.js';
export type { BootRef } from './lifecycle.js';
import type { Observation as LifecycleObservation } from './lifecycle.js';
export type Observation = LifecycleObservation & {
  /** v2 ticket 04: what the adapter's service said about the boot, when the condition comes from a service (the Lambda adapter). */ lifecycle?: LambdaObservation['lifecycle'];
};
export type { StartResult } from './start.js';
export type { StopResult } from './stop.js';
export type { EvidenceExport } from './evidence-export.js';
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
 * The implementation of each Sandbox adapter: the operations of a port on its environments, where a boot of it may still run, its part
 * of the controller start and the cleanup of its images. Every operation of the module goes to the adapter it names, never to another's.
 */
const sandboxAdapterImplementations = {
  lambda: {
    sandbox: createLambdaSandbox,
    liveEnvironments: liveLambdaEnvironments,
    reconcileRuntime: reconcileLambdaRuntime,
    cleanupImages: cleanupLambdaImages,
  },
  // shortcut: Daytona's controller-start inventory and image cleanup are not there yet; its boots are reconciled only by Control's records.
  daytona: {
    sandbox: createDaytonaSandbox,
    liveEnvironments: (root: string) => liveLambdaEnvironments(root, 'daytona'),
    reconcileRuntime: async (_input: { root: string; configuration: unknown }) => ({ status: 'not-applicable' as const }),
    cleanupImages: async (_input: { root: string; configuration: unknown; image?: string | undefined; confirm: boolean }) => null,
  },
} satisfies Record<SandboxAdapter, unknown>;

/**
 * ADR 0011: the environments of an adapter the configuration no longer lists where a boot may still run (for Lambda, a boot record that
 * has not ended). While any is left the installation refuses to start. Its other environments are stopped orphans: no inventory reconciles
 * them, and the Limpeza of their Work removes them.
 */
export async function retiredAdapterActivity(root: string, adapter: SandboxAdapter): Promise<EnvironmentRef[]> {
  return sandboxAdapterImplementations[adapter].liveEnvironments(root);
}

/**
 * The adapter's part of the controller start, for the process that has just taken exclusive ownership of the installation and has
 * started no boot yet (for Lambda, `reconcileLambdaRuntime`). `unavailable` means the adapter's inventory is UNKNOWN (never empty).
 */
export async function reconcileRuntime({
  adapter,
  ...input
}: { adapter: SandboxAdapter } & Parameters<(typeof sandboxAdapterImplementations)[SandboxAdapter]['reconcileRuntime']>[0]) {
  return sandboxAdapterImplementations[adapter].reconcileRuntime(input);
}

/** The Operator's explicit cleanup of the images the adapter keeps for the installation; `null`: the adapter keeps none. */
export async function cleanupImages({
  adapter,
  ...input
}: { adapter: SandboxAdapter } & Parameters<(typeof sandboxAdapterImplementations)[SandboxAdapter]['cleanupImages']>[0]) {
  return sandboxAdapterImplementations[adapter].cleanupImages(input);
}

/**
 * One Sandbox port: every operation on an environment goes to the implementation of `adapter` (Lambda when none is named), never to
 * another adapter's storage. The tool calls of a worker go to the owner endpoint, whatever the adapter.
 */
export function createSandbox<A extends SandboxAdapter = 'lambda'>({
  adapter = 'lambda' as A,
  toolEndpoint,
  ...options
}: LambdaSandboxOptions &
  DaytonaSandboxOptions & {
    /** The adapter whose environments this port serves. */
    adapter?: A;
    toolEndpoint?: string;
  }) {
  const projections = new Map<string, Promise<Awaited<ReturnType<typeof connectReadTools>>>>();
  const bindings = new Map<string, string>();
  return {
    ...(sandboxAdapterImplementations[adapter].sandbox(options) as ReturnType<(typeof sandboxAdapterImplementations)[A]['sandbox']>),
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
  };
}
