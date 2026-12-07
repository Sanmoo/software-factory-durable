import type { BootUsageReport, Diagnostic, EnvironmentBuildReport, RepositoryFetchCredentials } from '../../contracts/index.js';
import type { ArtifactSeed } from '../artifact-seeds.js';
import { selectSandboxAdapter } from '../configuration.js';
import { createBootSandbox } from '../lambda/adapter.js';
import { defaultLambdaBootClock, type LambdaBootClock, type LambdaBootDependencies, type LambdaObservationTimer } from '../lambda/boot.js';
import type { GuestAgentSource } from '../lambda/guest-image.js';
import type { LambdaWorkerLauncher } from '../lambda/owner.js';
import { createSshTransport, daytonaIngress } from '../lambda/ssh-transport.js';
import type { GuestTransport } from '../lambda/transport.js';
import type { EnvironmentRef, EnvironmentRequest, PrepareResult } from '../prepare.js';
import { daytonaLaunch, daytonaMachine } from './boot.js';
import { prepareDaytonaImage, type DaytonaImageWait } from './image.js';
import { createDaytonaSdkService } from './sdk-service.js';
import type { DaytonaServiceFactory } from './service.js';
import { validateDaytonaInstallation } from './validate.js';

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
    // shortcut: Daytona boots are not measured yet; usage and builds are reported with the Daytona inventory and image cleanup.
    async usage(_input: { environment: EnvironmentRef }): Promise<BootUsageReport> {
      return { status: 'unavailable', code: 'BOOT_USAGE_NOT_MEASURED' };
    },
    async environmentBuilds(): Promise<EnvironmentBuildReport> {
      return { status: 'unavailable', code: 'ENVIRONMENT_BUILDS_NOT_MEASURED' };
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
        checks: await validateDaytonaInstallation({ root, profile, service: daytonaService }),
      };
    },
  };
}
