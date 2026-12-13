import { z } from 'zod';
import { lizardSizes } from './service.js';

/**
 * What a Lizard boot record adds to the fields every boot has: how any process reaches the account again (the key FILE, never the key), the
 * project and the region of the Sandbox, the snapshot every boot of the Work restores from, the profile's size and the field of the Sandbox
 * once its creation answered.
 */
export const lizardBootRecordFields = {
  fields: {
    adapter: z.literal('lizard'),
    apiKeyFile: z.string().min(1),
    projectId: z.string().min(1),
    region: z.string().min(1),
    snapshotId: z.string().min(1),
    snapshotName: z.string().min(1),
    size: z.enum(lizardSizes),
    sandboxId: z.string().min(1).optional(),
  },
  machineId: 'sandboxId',
} as const;
