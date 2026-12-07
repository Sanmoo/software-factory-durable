import { z } from 'zod';

/** What a Daytona boot record adds to the fields every boot has; `machineId`: the field of the Sandbox, once its creation answered. */
export const daytonaBootRecordFields = {
  fields: {
    adapter: z.literal('daytona'),
    /** How any process reaches the organization again: the key FILE, never the key. */
    apiKeyFile: z.string().min(1),
    /** The region of the image, where the Sandbox runs. */
    region: z.string().min(1),
    imageId: z.string().min(1),
    imageName: z.string().min(1),
    size: z.strictObject({ cpu: z.number(), memoryGiB: z.number(), diskGiB: z.number() }),
    sandboxId: z.string().min(1).optional(),
  },
  machineId: 'sandboxId',
} as const;
