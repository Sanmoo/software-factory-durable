import type { Diagnostic } from '../../contracts/index.js';
import type { EvidenceExport } from '../evidence-export.js';
import { createHostToolProbe, type HostToolProbe } from '../host-tools.js';
import type { createLambdaSandbox } from '../lambda/adapter.js';
import type { GuestAgentSource } from '../lambda/guest-image.js';
import type { EnvironmentRef, EnvironmentRequest, PrepareResult } from '../prepare.js';
import type { RemoveResult } from '../remove.js';
import { selectAdapterProfile } from '../configuration.js';
import { prepareLizardImage, type LizardImageWait } from './image.js';
import { createLizardSdkService } from './sdk-service.js';
import type { LizardServiceFactory } from './service.js';
import { validateLizardInstallation } from './validate.js';

/**
 * What the Lizard adapter is composed with: `lizardService`: how it reaches the account of the key inside the profile's project, the Lizard
 * SDK by default; `lizardAgent`: the Factory agent copied into a new snapshot, the release's by default; `lizardImageWait`: how Prepare
 * waits on Lizard.
 */
export type LizardSandboxOptions = {
  root: string;
  lizardService?: LizardServiceFactory;
  hostTool?: HostToolProbe;
  lizardAgent?: GuestAgentSource;
  lizardImageWait?: LizardImageWait;
};

/**
 * The Lizard adapter prepares a Work's environment from its key (a snapshot built, verified and reused as a Work's image), and runs no Work
 * yet: every operation of a boot refuses, and the controller refuses to start with it.
 */
const lizardNotRunnable = 'SANDBOX_ADAPTER_NOT_RUNNABLE';
const notRunnable = async (): Promise<never> => {
  throw new Error(lizardNotRunnable);
};
const refused = async () => ({ status: 'failure' as const, code: lizardNotRunnable });

/**
 * The operations of a Sandbox port on the Lizard adapter's environments. `prepare` and `validate` reach the account; every operation of a
 * boot answers for an adapter that runs none yet: the ones whose answer type has no "unknown" (the boot list, the usage report) refuse by
 * throwing, `start` and `interruptCalls` answer with the refusal's code, and the two authorities that ask what the adapter holds (the
 * Limpeza, the evidence export) answer with the truth — nothing, because no boot of this adapter exists.
 */
export function createLizardSandbox({
  root,
  lizardService = createLizardSdkService,
  hostTool = createHostToolProbe(),
  lizardAgent,
  lizardImageWait,
}: LizardSandboxOptions) {
  const environments: Omit<ReturnType<typeof createLambdaSandbox>, 'validate'> = {
    workerOwnerEndpoint: notRunnable,
    boots: notRunnable,
    bootRecord: notRunnable,
    usage: notRunnable,
    environmentBuilds: notRunnable,
    openChannel: notRunnable,
    serveTools: notRunnable,
    awaitEnvironmentEnd: notRunnable,
    interruptCalls: async () => ({ status: 'unavailable', code: lizardNotRunnable }),
    channelReport: notRunnable,
    observeProposal: notRunnable,
    preservationGate: notRunnable,
    checkpoint: notRunnable,
    verifyPreservedSource: notRunnable,
    observe: notRunnable,
    stop: notRunnable,
    start: refused,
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
    async exportEvidence(): Promise<EvidenceExport> {
      return { status: 'absent' };
    },
    async remove(_input: { environment: EnvironmentRef; cleanup: unknown }): Promise<RemoveResult> {
      return { status: 'success', resources: (['disk', 'workspace', 'artifacts', 'runtime'] as const).map(resource => ({ resource, status: 'absent' })) };
    },
  };
  return {
    ...environments,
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
