import { z } from 'zod';
import {
  adapterProfileRefusals,
  bootFieldNextSteps,
  bootFields,
  credentialKeyStep,
  installationFieldNextStep,
  installationName,
  marginIssue,
  marginLeavesABoot,
} from '../profile-fields.js';

/**
 * The Daytona adapter's OWN profile. The API key is never part of it: `apiKeyFile` names a private file under the installation's
 * `credentials/` (the rule of every credential file of the configuration), and the schema is strict, so no field takes the key. There is
 * no region or architecture: Sandboxes are amd64, in the region the Daytona CPU catalog gives. Size of each Sandbox: `cpu` vCPUs,
 * `memoryGiB` and `diskGiB`. The boot fields and their defaults are the ones every adapter shares.
 */
export const daytonaProfileSchema = z
  .strictObject({
    adapter: z.literal('daytona'),
    schemaVersion: z.literal(1),
    /** Labels each Sandbox and prefixes each image, so the Factory recognizes only its own in a shared Daytona organization. */
    installation: installationName,
    apiKeyFile: z.string().regex(/^credentials\/[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$/),
    cpu: z.number().int().positive().safe().default(2),
    memoryGiB: z.number().int().positive().safe().default(4),
    diskGiB: z.number().int().positive().safe().default(10),
    ...bootFields,
  })
  .refine(marginLeavesABoot, marginIssue);
export type DaytonaProfile = z.infer<typeof daytonaProfileSchema>;

const keyStep = credentialKeyStep('Daytona');
/** What the Operator does about each refused field of the profile; the refused value is never repeated (it may be the key). */
const nextSteps: Record<string, string> = {
  adapter: 'Name the adapter `daytona`.',
  schemaVersion: 'Set `schemaVersion: 1`.',
  installation: installationFieldNextStep,
  apiKeyFile: `Name a file under \`credentials/\`, for example \`credentials/daytona-api-key\`: ${keyStep}`,
  cpu: 'Give the vCPUs of each Sandbox as a positive whole number (default 2).',
  memoryGiB: 'Give the memory of each Sandbox in GiB as a positive whole number (default 4).',
  diskGiB: 'Give the disk of each Sandbox in GiB as a positive whole number (default 10).',
  ...bootFieldNextSteps,
};

/** The refusals of a Daytona profile at `path`, each naming its field and the next step. */
export function daytonaProfileRefusals(path: string, issues: readonly z.core.$ZodIssue[]) {
  return adapterProfileRefusals({ adapter: 'daytona', keyStep, path, issues, nextSteps });
}
