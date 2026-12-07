import type { BootUsageReport, Diagnostic, EnvironmentBuildReport, RepositoryFetchCredentials } from '../../contracts/index.js';
import type { ArtifactSeed } from '../artifact-seeds.js';
import { selectSandboxAdapter } from '../configuration.js';
import { createBootSandbox } from '../lambda/adapter.js';
import { defaultLambdaBootClock, type LambdaBootClock, type LambdaBootDependencies, type LambdaObservationTimer } from '../lambda/boot.js';
import type { GuestAgentSource } from '../lambda/guest-image.js';
import { createHostToolProbe, type HostToolProbe } from '../host-tools.js';
import type { LambdaWorkerLauncher } from '../lambda/owner.js';
import { createSshTransport } from '../lambda/ssh-transport.js';
import type { GuestTransport } from '../lambda/transport.js';
import type { EnvironmentRef, EnvironmentRequest, PrepareResult } from '../prepare.js';
import { daytonaIngress, daytonaLaunch, daytonaMachine } from './boot.js';
import { prepareDaytonaImage, type DaytonaImageWait } from './image.js';
import { createDaytonaSdkService } from './sdk-service.js';
import type { DaytonaServiceFactory } from './service.js';
import { cleanupDaytonaInstallationImages } from './image-cleanup.js';
import { reconcileDaytonaInstallation, type DaytonaRuntimeReconciliation } from './reconciliation.js';
import { daytonaEnvironmentUsage, daytonaImageBuilds } from './usage.js';
import { validateDaytonaInstallation } from './validate.js';
import type { ImageCleanupResult } from '../lambda/image-cleanup.js';

/** The Operator's explicit cleanup of the installation's Daytona images (`image-cleanup.ts`); `null`: the configuration is not Daytona's. */
export async function cleanupDaytonaImages({
  root,
  configuration,
  daytonaService = createDaytonaSdkService,
  image,
  confirm,
}: {
  root: string;
  configuration: unknown;
  daytonaService?: DaytonaServiceFactory;
  image?: string | undefined;
  confirm: boolean;
}): Promise<ImageCleanupResult | null> {
  const selection = selectSandboxAdapter(configuration);
  if (selection.status !== 'selected' || selection.adapter !== 'daytona') return null;
  return cleanupDaytonaInstallationImages({ root, service: daytonaService, profile: selection.configuration, image, confirm });
}

/**
 * The Daytona adapter's part of the controller start (`reconciliation.ts`): deletes the Sandboxes of the installation no boot record holds
 * and lists the ones a record holds for Control to settle. `unavailable`: the inventory is UNKNOWN (never empty).
 */
export async function reconcileDaytonaRuntime({
  root,
  configuration,
  daytonaService = createDaytonaSdkService,
  daytonaBootClock = defaultLambdaBootClock,
}: {
  root: string;
  configuration: unknown;
  daytonaService?: DaytonaServiceFactory;
  daytonaBootClock?: LambdaBootClock;
}): Promise<DaytonaRuntimeReconciliation | { status: 'not-applicable' }> {
  const selection = selectSandboxAdapter(configuration);
  if (selection.status !== 'selected' || selection.adapter !== 'daytona') return { status: 'not-applicable' };
  try {
    return await reconcileDaytonaInstallation({ root, service: daytonaService, clock: daytonaBootClock }, selection.configuration);
  } catch {
    return { status: 'unavailable', code: 'SANDBOX_INVENTORY_UNAVAILABLE', detail: 'the inventory could not be completed or recorded' };
  }
}

/**
 * What the Daytona adapter is composed with; `daytonaService`: how it reaches the organization of the key, the Daytona SDK by default;
 * `daytonaAgent`: the Factory agent copied into new images (the release's by default); `daytonaImageWait`: how Prepare waits on Daytona.
 * The rest is what every boot of the SSH channel takes, as for Lambda: the transport to the guest (the host's `ssh` and `websocat` to the
 * preview URL by default), the clock of the boot waits, the wait between observations, whether THIS process hosts the boot owners and
 * how it launches their workers.
 */
export type DaytonaSandboxOptions = {
  root: string;
  repositoryFetch?: RepositoryFetchCredentials;
  remoteUrl?: (scope: { repository: string }) => string;
  artifactSeeds?: readonly ArtifactSeed[];
  daytonaService?: DaytonaServiceFactory;
  /** Whether a host tool of the channel (`ssh`, `websocat`) can be run, for `validate`; the real PATH of the process by default. */ hostTool?: HostToolProbe;
  daytonaAgent?: GuestAgentSource;
  daytonaImageWait?: DaytonaImageWait;
  daytonaTransport?: GuestTransport;
  daytonaBootClock?: LambdaBootClock;
  daytonaObservationTimer?: LambdaObservationTimer;
  daytonaBootOwner?: boolean;
  daytonaWorkerLauncher?: LambdaWorkerLauncher;
};

/** The operations of a Sandbox port on the Daytona adapter's environments: each boot a new Sandbox, reached over the SSH channel. */
export function createDaytonaSandbox({
  root,
  repositoryFetch,
  remoteUrl,
  artifactSeeds = [],
  daytonaService = createDaytonaSdkService,
  hostTool = createHostToolProbe(),
  daytonaAgent,
  daytonaImageWait,
  daytonaTransport,
  daytonaBootClock = defaultLambdaBootClock,
  daytonaObservationTimer,
  daytonaBootOwner = false,
  daytonaWorkerLauncher,
}: DaytonaSandboxOptions) {
  let sshTransport: GuestTransport | undefined;
  const boots = (): LambdaBootDependencies => ({
    root,
    adapter: 'daytona',
    machine: daytonaMachine(root, daytonaService),
    transport: daytonaTransport ?? (sshTransport ??= createSshTransport({ ingress: daytonaIngress })),
    clock: daytonaBootClock,
    ...(daytonaObservationTimer ? { observationTimer: daytonaObservationTimer } : {}),
  });
  return {
    ...createBootSandbox({
      root,
      adapter: 'daytona',
      repositoryFetch,
      remoteUrl,
      artifactSeeds,
      boots,
      launch: (configuration, environment) => {
        const selection = selectSandboxAdapter(configuration);
        if (selection.status !== 'selected' || selection.adapter !== 'daytona') return null;
        return () => daytonaLaunch(root, environment, selection.configuration, daytonaService);
      },
      bootOwner: daytonaBootOwner,
      workerLauncher: daytonaWorkerLauncher,
      // No terminate hook in a Daytona Sandbox: nothing would push the marker.
      lossMarker: false,
    }),
    /** What the boots of one environment consumed, in Sandbox-seconds, read from the host records of every boot of the Work. */
    async usage({ environment }: { environment: EnvironmentRef }): Promise<BootUsageReport> {
      return daytonaEnvironmentUsage(root, environment);
    },
    /** Builds of the environment base per environment key, as this installation recorded them. */
    async environmentBuilds(): Promise<EnvironmentBuildReport> {
      return daytonaImageBuilds(root);
    },
    /** Guarantees the Daytona image of the Work's environment key; `retryEnvironmentBase`: the Operator's retry of a refused image. */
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
      const selection = selectSandboxAdapter(configuration);
      if (selection.status !== 'selected' || selection.adapter !== 'daytona') return { status: 'failure', code: 'SANDBOX_CONFIGURATION_INVALID' };
      try {
        return await prepareDaytonaImage({
          root,
          workId,
          profile: selection.configuration,
          service: daytonaService,
          environment,
          retry: retryEnvironmentBase,
          wait: daytonaImageWait,
          agent: daytonaAgent,
        });
      } catch {
        return { status: 'indeterminate', code: 'ENVIRONMENT_PREPARATION_UNAVAILABLE' };
      }
    },
    async validate(configuration: unknown) {
      const selection = selectSandboxAdapter(configuration);
      // An invalid profile names no key file, so nothing is read or contacted.
      if (selection.status !== 'selected' || selection.adapter !== 'daytona')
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
        checks: await validateDaytonaInstallation({ root, profile, service: daytonaService, hostTool }),
      };
    },
  };
}
