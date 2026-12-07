import type { Diagnostic } from '../../contracts/index.js';
import { selectSandboxAdapter } from '../configuration.js';
import type { EvidenceExport } from '../evidence-export.js';
import type { createLambdaSandbox } from '../lambda/adapter.js';
import type { GuestAgentSource } from '../lambda/guest-image.js';
import type { EnvironmentRef, EnvironmentRequest, PrepareResult } from '../prepare.js';
import type { RemoveResult } from '../remove.js';
import { prepareDaytonaImage, type DaytonaImageWait } from './image.js';
import { createDaytonaSdkService } from './sdk-service.js';
import type { DaytonaServiceFactory } from './service.js';
import { validateDaytonaInstallation } from './validate.js';

/**
 * What the Daytona adapter is composed with; `daytonaService`: how it reaches the organization of the key, the Daytona SDK by default;
 * `daytonaAgent`: the Factory agent copied into new images (the release's by default); `daytonaImageWait`: how Prepare waits on Daytona.
 */
export type DaytonaSandboxOptions = {
  root: string;
  daytonaService?: DaytonaServiceFactory;
  daytonaAgent?: GuestAgentSource;
  daytonaImageWait?: DaytonaImageWait;
};

/** The Daytona adapter does not boot Works yet: every operation on a boot refuses, and the controller refuses to start with it. */
export const daytonaNotRunnable = 'SANDBOX_ADAPTER_NOT_RUNNABLE';
const notRunnable = async (): Promise<never> => {
  throw new Error(daytonaNotRunnable);
};
const refused = async () => ({ status: 'failure' as const, code: daytonaNotRunnable });

/**
 * The operations of a Sandbox port on the Daytona adapter's environments. `validate` and `prepare` reach the organization; no boot of
 * the adapter exists, so the Limpeza finds nothing of a Work in it.
 */
export function createDaytonaSandbox({ root, daytonaService = createDaytonaSdkService, daytonaAgent, daytonaImageWait }: DaytonaSandboxOptions) {
  const environments: Omit<ReturnType<typeof createLambdaSandbox>, 'validate' | 'prepare'> = {
    workerOwnerEndpoint: notRunnable,
    boots: notRunnable,
    bootRecord: notRunnable,
    usage: notRunnable,
    environmentBuilds: notRunnable,
    openChannel: notRunnable,
    serveTools: notRunnable,
    awaitEnvironmentEnd: notRunnable,
    interruptCalls: async () => ({ status: 'unavailable', code: daytonaNotRunnable }),
    channelReport: notRunnable,
    observeProposal: notRunnable,
    preservationGate: notRunnable,
    checkpoint: notRunnable,
    verifyPreservedSource: notRunnable,
    observe: notRunnable,
    stop: notRunnable,
    start: refused,
    async exportEvidence(): Promise<EvidenceExport> {
      return { status: 'absent' };
    },
    async remove(_input: { environment: EnvironmentRef; cleanup: unknown }): Promise<RemoveResult> {
      return { status: 'success', resources: (['disk', 'workspace', 'artifacts', 'runtime'] as const).map(resource => ({ resource, status: 'absent' })) };
    },
  };
  return {
    ...environments,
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
