import type { BootUsageReport, Diagnostic, EnvironmentBuildReport, RepositoryFetchCredentials } from '../../contracts/index.js';
import type { ArtifactSeed } from '../artifact-seeds.js';
import { selectSandboxAdapter } from '../configuration.js';
import type { EnvironmentRef, EnvironmentRequest, PrepareResult } from '../prepare.js';
import { defaultBootClock, type BootClock, type BootDependencies, type ObservationTimer } from '../boot/life.js';
import { createLambdaCliService } from './cli-service.js';
import type { GuestAgentSource } from './guest-image.js';
import { createHostToolProbe, type HostToolProbe } from '../host-tools.js';
import { cleanupInstallationImages, type ImageCleanupResult } from './image-cleanup.js';
import { prepareLambdaImage, type LambdaImageWait } from './image.js';
import { lambdaLaunch, lambdaMachine } from './machine.js';
import { type BootWorkerLauncher } from '../boot/owner.js';
import { reconcileLambdaInstallation, type LambdaRuntimeReconciliation } from './reconciliation.js';
import type { LambdaServiceFactory } from './service.js';
import { createSshTransport, lambdaIngress } from './ssh-transport.js';
import type { GuestTransport } from './transport.js';
import { lambdaEnvironmentUsage, lambdaImageBuilds } from './usage.js';
import { validateLambdaInstallation } from './validate.js';
import { createBootSandbox } from '../boot/sandbox.js';
import { adapterToolBoundaries, type QualifiedProfileOrigin } from '../tool-binding.js';

/** The qualification of the tools over a Lambda boot, as `tools.bind` states it. */
export const lambdaToolOrigin: QualifiedProfileOrigin = adapterToolBoundaries.lambda.profileOrigin;

/** What the Lambda adapter is composed with; `lambdaService`: how it reaches the AWS account, the `aws` CLI with the configured profile name by default. */
export type LambdaSandboxOptions = {
  root: string;
  repositoryFetch?: RepositoryFetchCredentials;
  remoteUrl?: (scope: { repository: string }) => string;
  artifactSeeds?: readonly ArtifactSeed[];
  lambdaService?: LambdaServiceFactory;
  /** Whether a host tool of the channel (`ssh`, `websocat`) can be run, for `validate`; the real PATH of the process by default. */ hostTool?: HostToolProbe;
  /** How Prepare waits for a MicroVM image build (tests inject a fake clock). */ lambdaImageWait?: LambdaImageWait;
  /** The Factory agent a new MicroVM image is built with: the running release's by default; tests give stand-in bytes. */
  lambdaAgent?: GuestAgentSource;
  /** The transport to the guest (SSH over WebSocket with the host's `ssh` and `websocat` by default) and the clock of the boot waits. */
  lambdaTransport?: GuestTransport;
  lambdaBootClock?: BootClock;
  /** How the watch of a Lambda boot's environment waits between observations (tests move it by hand). */
  lambdaObservationTimer?: ObservationTimer;
  /** THIS process is the one that launches the workers of the boots it starts (the controller owner): each started Lambda boot
   * gets its boot owner here (owner endpoint, tool bindings, worker processes), closed by `stop`. Absent: boots are started without one. */
  lambdaBootOwner?: boolean;
  /** How a worker process is launched under a Lambda boot owner (the fixed worker executable by default; tests script it). */
  lambdaWorkerLauncher?: BootWorkerLauncher;
};

/**
 * The Operator's explicit cleanup of MicroVM images. Without `confirm` it only plans (reads); an image in use is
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
 * The adapter's part of the controller start, for the process that has just taken exclusive ownership of the
 * installation and has started no boot yet. Under the Lambda adapter it inventories the account by the installation tag, ends the
 * MicroVMs no boot record holds and lists the ones a record still holds for Control to settle. Another adapter has no account:
 * `not-applicable`. `unavailable` means the inventory is UNKNOWN (never empty).
 */
export async function reconcileLambdaRuntime({
  root,
  configuration,
  lambdaService = createLambdaCliService,
  lambdaBootClock = defaultBootClock,
}: {
  root: string;
  configuration: unknown;
  lambdaService?: LambdaServiceFactory;
  lambdaBootClock?: BootClock;
}): Promise<LambdaRuntimeReconciliation | { status: 'not-applicable' }> {
  const selection = selectSandboxAdapter(configuration);
  if (selection.status !== 'selected' || selection.adapter !== 'lambda') return { status: 'not-applicable' };
  try {
    return await reconcileLambdaInstallation({ root, service: lambdaService, clock: lambdaBootClock }, selection.configuration);
  } catch {
    return { status: 'unavailable', code: 'MICROVM_INVENTORY_UNAVAILABLE', detail: 'the inventory could not be completed or recorded' };
  }
}

/** The operations of a Sandbox port on the Lambda adapter's environments (the tool calls of a worker are the port's, not the adapter's). */
export function createLambdaSandbox({
  root,
  repositoryFetch,
  remoteUrl,
  artifactSeeds = [],
  lambdaService = createLambdaCliService,
  hostTool = createHostToolProbe(),
  lambdaImageWait,
  lambdaAgent,
  lambdaTransport,
  lambdaBootClock = defaultBootClock,
  lambdaObservationTimer,
  lambdaBootOwner = false,
  lambdaWorkerLauncher,
}: LambdaSandboxOptions) {
  let sshTransport: GuestTransport | undefined;
  const lambdaBoots = (): BootDependencies => ({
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
      // The guest's terminate hook pushes the loss marker of a boot that dies.
      lossMarker: true,
    }),
    /**
     * What the boots of one environment consumed, in adapter-neutral terms (seconds, size label, reasons), read from
     * the host records of every boot of the Work. An environment whose adapter does not measure boots is `unavailable`, never empty.
     */
    async usage({ environment }: { environment: EnvironmentRef }): Promise<BootUsageReport> {
      return lambdaEnvironmentUsage(root, environment);
    },
    /** Builds of the environment base per environment key, as this installation recorded them. */
    async environmentBuilds(): Promise<EnvironmentBuildReport> {
      return lambdaImageBuilds(root);
    },
    /** `environment`/`retryEnvironmentBase`: the Work's pinned declaration and the operator's retry of a failed base preparation. */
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
      // Under the Lambda adapter Prepare guarantees the MicroVM image of the environment key. There is no host
      // checkout, disk or artifact seed (the clone happens in the guest at start): the result carries the environment and its base.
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
    /** `concurrency`: the installation's Builder concurrency, for the adapter's own capacity diagnostic. */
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
            hostTool,
          })),
        ],
      };
    },
  };
}
