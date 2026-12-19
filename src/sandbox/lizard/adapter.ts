import type { BootUsageReport, Diagnostic, EnvironmentBuildReport } from '../../contracts/index.js';
import type { ImageCleanupResult } from '../lambda/image-cleanup.js';
import { selectAdapterProfile } from '../configuration.js';
import { createBootSandbox, type BootSandboxOptions } from '../boot/sandbox.js';
import { defaultBootClock, type BootClock } from '../boot/life.js';
import { createHostToolProbe } from '../host-tools.js';
import { createSshTransport } from '../lambda/ssh-transport.js';
import type { GuestTransport } from '../lambda/transport.js';
import type { GuestAgentSource } from '../lambda/guest-image.js';
import type { EnvironmentRef, EnvironmentRequest, PrepareResult } from '../prepare.js';
import { lizardIngress, lizardLaunch, lizardMachine } from './boot.js';
import { prepareLizardImage, type LizardImageWait } from './image.js';
import { cleanupLizardInstallationImages } from './image-cleanup.js';
import { reconcileLizardInstallation, type LizardRuntimeReconciliation } from './reconciliation.js';
import type { RuntimeProbeResult } from '../boot/life.js';
import { lizardEnvironmentUsage, lizardImageBuilds } from './usage.js';
import { createLizardSdkService } from './sdk-service.js';
import type { LizardServiceFactory } from './service.js';
import { validateLizardInstallation } from './validate.js';

/** The Operator's explicit cleanup of the installation's Lizard snapshots (`image-cleanup.ts`); `null`: the configuration is not Lizard's. */
export async function cleanupLizardImages({
  root,
  configuration,
  lizardService = createLizardSdkService,
  image,
  confirm,
}: {
  root: string;
  configuration: unknown;
  lizardService?: LizardServiceFactory;
  image?: string | undefined;
  confirm: boolean;
}): Promise<ImageCleanupResult | null> {
  const { profile } = selectAdapterProfile(configuration, 'lizard');
  if (!profile) return null;
  return cleanupLizardInstallationImages({ root, service: lizardService, profile, image, confirm });
}

/**
 * The Lizard adapter's part of the controller start (`reconciliation.ts`): lists the project's Sandboxes, reads each one directly to find
 * the Installation's own, kills the ones no boot record holds and lists the ones a record holds for Control to settle. `unavailable`: the
 * inventory is UNKNOWN (never empty).
 */
export async function reconcileLizardRuntime({
  root,
  configuration,
  lizardService = createLizardSdkService,
  lizardBootClock = defaultBootClock,
  probe,
}: {
  root: string;
  configuration: unknown;
  lizardService?: LizardServiceFactory;
  lizardBootClock?: BootClock;
  /** The periodic probe of an Unconfirmed start: closes only the given Works' unanswered starts, and deletes nothing. */
  probe?: { workIds: readonly string[] };
}): Promise<LizardRuntimeReconciliation | RuntimeProbeResult | { status: 'not-applicable' }> {
  const { profile } = selectAdapterProfile(configuration, 'lizard');
  if (!profile) return { status: 'not-applicable' };
  try {
    return await reconcileLizardInstallation({ root, service: lizardService, clock: lizardBootClock }, profile, probe);
  } catch {
    return { status: 'unavailable', code: 'SANDBOX_INVENTORY_UNAVAILABLE', detail: 'the inventory could not be completed or recorded' };
  }
}

/**
 * What the Lizard adapter is composed with besides what every boot of the SSH channel takes (`BootSandboxOptions`); `lizardService`: how it
 * reaches the account of the key inside the profile's project, the Lizard SDK by default; `lizardAgent`: the Factory agent copied into a new
 * snapshot (the release's by default); `lizardImageWait`: how Prepare waits on Lizard.
 */
export type LizardSandboxOptions = BootSandboxOptions<'lizard'> & {
  lizardService?: LizardServiceFactory;
  lizardAgent?: GuestAgentSource;
  lizardImageWait?: LizardImageWait;
};

/**
 * The operations of a Sandbox port on the Lizard adapter's environments: each boot a new Sandbox restored from the Work's snapshot, prepared
 * in its rootfs and reached over the same SSH channel as the other adapters, and the snapshot of the Work's environment key built, verified
 * by the Environment contract and reused by Prepare.
 */
export function createLizardSandbox({
  root,
  repositoryFetch,
  remoteUrl,
  artifactSeeds = [],
  lizardService = createLizardSdkService,
  hostTool = createHostToolProbe(),
  lizardAgent,
  lizardImageWait,
  lizardTransport,
  lizardBootClock = defaultBootClock,
  lizardObservationTimer,
  lizardBootOwner = false,
  lizardWorkerLauncher,
}: LizardSandboxOptions) {
  let sshTransport: GuestTransport | undefined;
  return {
    ...createBootSandbox({
      root,
      adapter: 'lizard',
      repositoryFetch,
      remoteUrl,
      artifactSeeds,
      boots: () => ({
        root,
        adapter: 'lizard',
        machine: lizardMachine(root, lizardService),
        transport: lizardTransport ?? (sshTransport ??= createSshTransport({ ingress: lizardIngress })),
        clock: lizardBootClock,
        ...(lizardObservationTimer ? { observationTimer: lizardObservationTimer } : {}),
      }),
      launch: (configuration, environment: EnvironmentRef) => {
        const { profile } = selectAdapterProfile(configuration, 'lizard');
        if (!profile) return null;
        return () => lizardLaunch(root, environment, profile, lizardService, lizardBootClock);
      },
      bootOwner: lizardBootOwner,
      workerLauncher: lizardWorkerLauncher,
      // No terminate hook in a Lizard Sandbox: nothing would push the marker.
      lossMarker: false,
    }),
    /** What the boots of one environment consumed, in Sandbox-seconds, read from the host records of every boot of the Work. */
    async usage({ environment }: { environment: EnvironmentRef }): Promise<BootUsageReport> {
      return lizardEnvironmentUsage(root, environment);
    },
    /** Builds of the environment base per environment key, as this installation recorded them. */
    async environmentBuilds(): Promise<EnvironmentBuildReport> {
      return lizardImageBuilds(root);
    },
    /** Guarantees the Lizard snapshot of the Work's environment key; `retryEnvironmentBase`: the Operator's retry of a refused snapshot. */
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
      const { profile } = selectAdapterProfile(configuration, 'lizard');
      if (!profile) return { status: 'failure', code: 'SANDBOX_CONFIGURATION_INVALID' };
      try {
        return await prepareLizardImage({
          root,
          workId,
          profile,
          service: lizardService,
          environment,
          retry: retryEnvironmentBase,
          wait: lizardImageWait,
          agent: lizardAgent,
        });
      } catch {
        return { status: 'indeterminate', code: 'ENVIRONMENT_PREPARATION_UNAVAILABLE' };
      }
    },
    async validate(configuration: unknown) {
      const selected = selectAdapterProfile(configuration, 'lizard');
      // An invalid profile names no key file, so nothing is read or contacted.
      if (!selected.profile)
        return {
          configuration: { valid: false as const, errors: selected.errors },
          checks: [] as Diagnostic[],
          versions: {} as Record<string, string | null>,
        };
      const { profile } = selected;
      return {
        configuration: { valid: true as const, effective: profile },
        versions: {} as Record<string, string | null>,
        checks: await validateLizardInstallation({ root, profile, service: lizardService, hostTool }),
      };
    },
  };
}
