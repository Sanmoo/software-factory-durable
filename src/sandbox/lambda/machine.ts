import type { EnvironmentRef } from '../prepare.js';
import type { BootLaunch, BootMachine, BootMachineView, BootRecord } from '../boot/life.js';
import { readWorkImage } from './image.js';
import { installationTagKey, workTagKey } from './installation.js';
import { lambdaBootSize, type LambdaProfile } from './profile.js';
import type { LambdaServiceFactory, LambdaServiceFailure } from './service.js';
import { lambdaIngressToken } from './transport.js';

/** The machine of a Lambda boot is a MicroVM: GetMicrovm, TerminateMicrovm and the ingress token of its bridge port. */
const failureDetail = (failure: LambdaServiceFailure) => [failure.kind, failure.action, failure.detail].filter(Boolean).join(': ').slice(0, 400);
const conditions: Record<string, BootMachineView['condition']> = { RUNNING: 'running', PENDING: 'pending', TERMINATING: 'ending', TERMINATED: 'ended' };

/** The MicroVM a Lambda boot record names, reached again with the record's profile NAME and region. */
export const lambdaMachine =
  (service: LambdaServiceFactory) =>
  (record: BootRecord): BootMachine | null => {
    if ('adapter' in record || !record.microvmId) return null;
    const client = service({ awsProfile: record.awsProfile, region: record.region });
    const microvmId = record.microvmId;
    return {
      async read() {
        const read = await client.microvm(microvmId);
        if (!read.ok) return { ok: false, detail: failureDetail(read.failure) };
        const { state, stateReason, startedAt, terminatedAt } = read.value;
        return {
          ok: true,
          value: {
            condition: conditions[state] ?? 'transition',
            state,
            ...(stateReason ? { stateReason } : {}),
            ...(startedAt ? { startedAt } : {}),
            ...(terminatedAt ? { terminatedAt } : {}),
          },
        };
      },
      async end() {
        await client.terminateMicrovm(microvmId);
      },
      ingressToken: lambdaIngressToken(client, microvmId),
    };
  };

/**
 * RunMicrovm of the Work's image (no execution role, no idle suspension, `INTERNET_EGRESS`), with the session public key in the run hook
 * payload. `null`: the Work's image was never prepared.
 */
export async function lambdaLaunch(root: string, environment: EnvironmentRef, profile: LambdaProfile, service: LambdaServiceFactory) {
  const image = await readWorkImage(root, environment);
  if (!image) return null;
  const client = service({ awsProfile: profile.awsProfile, region: profile.region });
  const size = lambdaBootSize(profile);
  return {
    workId: image.workId,
    maxBootSeconds: profile.maxBootSeconds,
    observationIntervalSeconds: profile.observationIntervalSeconds,
    fields: {
      awsProfile: profile.awsProfile,
      region: profile.region,
      installation: profile.installation,
      imageArn: image.imageArn,
      imageVersion: image.imageVersion,
      size: { baselineMemoryMiB: size.baselineMemoryMiB, peakMemoryMiB: size.peakMemoryMiB, peakVcpus: size.peakVcpus },
    },
    codes: { died: 'MICROVM_RUN_HOOK_FAILED', notRunning: 'MICROVM_NOT_RUNNING' },
    async run({ builder }) {
      const run = await client.runMicrovm({
        imageArn: image.imageArn,
        maximumDurationSeconds: profile.maxBootSeconds,
        runHookPayload: JSON.stringify({ builder }),
        tags: { [installationTagKey]: profile.installation, [workTagKey]: image.workId },
      });
      if (run.ok) return { ok: true, fields: { microvmId: run.value.microvmId }, endpoint: run.value.endpoint };
      // An unreadable answer does not prove that no MicroVM was created. A CLI usage error sent nothing.
      const unconfirmed = run.failure.kind === 'unknown';
      const code = unconfirmed ? 'MICROVM_START_UNCONFIRMED' : run.failure.kind === 'capacity' ? 'SERVICE_CAPACITY_REFUSED' : 'MICROVM_START_REFUSED';
      return { ok: false, code, detail: failureDetail(run.failure), unconfirmed };
    },
  } satisfies BootLaunch & { maxBootSeconds: number; observationIntervalSeconds: number };
}
