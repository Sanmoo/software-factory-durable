import { z } from 'zod';

/** What a Lambda boot record adds to the fields every boot has; `machineId`: the field of the MicroVM, once RunMicrovm answered. */
export const lambdaBootRecordFields = {
  fields: {
    /** How any process reaches the account again: the profile NAME and region, never a credential. */
    awsProfile: z.string().min(1),
    region: z.string().min(1),
    imageArn: z.string().min(1),
    imageVersion: z.string().min(1),
    /** The size of the boot comes from the profile the image was built with: GetMicrovm reports none. */
    size: z.strictObject({ baselineMemoryMiB: z.number(), peakMemoryMiB: z.number(), peakVcpus: z.number() }),
    microvmId: z.string().min(1).optional(),
  },
  machineId: 'microvmId',
} as const;
