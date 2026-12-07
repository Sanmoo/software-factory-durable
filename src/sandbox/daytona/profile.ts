import { z } from 'zod';
import { bootFields, installationName, marginIssue, marginLeavesABoot } from '../profile-fields.js';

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
    cpu: z.number().int().positive().max(64).default(2),
    memoryGiB: z.number().int().positive().max(256).default(4),
    diskGiB: z.number().int().positive().max(1024).default(10),
    ...bootFields,
  })
  .refine(marginLeavesABoot, marginIssue);
export type DaytonaProfile = z.infer<typeof daytonaProfileSchema>;

const keyStep =
  'the Daytona API key is never written in the configuration. Write it to a private file under `credentials/` and name that file in `apiKeyFile`.';
/** What the Operator does about each refused field of the profile; the refused value is never repeated (it may be the key). */
const nextSteps: Record<string, string> = {
  adapter: 'Name the adapter `daytona`.',
  schemaVersion: 'Set `schemaVersion: 1`.',
  installation: 'Name the installation with 1 to 20 lowercase letters, digits or hyphens, starting and ending with a letter or digit.',
  apiKeyFile: `Name a file under \`credentials/\`, for example \`credentials/daytona-api-key\`: ${keyStep}`,
  cpu: 'Give the vCPUs of each Sandbox as a whole number from 1 to 64 (default 2).',
  memoryGiB: 'Give the memory of each Sandbox in GiB as a whole number from 1 to 256 (default 4).',
  diskGiB: 'Give the disk of each Sandbox in GiB as a whole number from 1 to 1024 (default 10).',
  maxBootSeconds: 'Give the maximum duration of one boot in whole seconds from 1 to 28800 (default 28200).',
  rotationMarginSeconds: 'Give whole seconds below `maxBootSeconds` (default 1800).',
  observationIntervalSeconds: 'Give whole seconds from 1 to 3600 (default 30).',
};

/** The refusals of a Daytona profile at `path`, each naming its field and the next step. */
export function daytonaProfileRefusals(path: string, issues: readonly z.core.$ZodIssue[]) {
  return issues.flatMap(issue => {
    if (issue.code === 'unrecognized_keys')
      return issue.keys.map(key => ({
        path: [path, key].join('.'),
        message: /key|token|secret/i.test(key) ? `Remove \`${key}\`: ${keyStep}` : `Remove \`${key}\`: the daytona profile has no such field.`,
      }));
    const field = String(issue.path[0] ?? '');
    return [{ path: [path, ...issue.path.map(String)].join('.'), message: nextSteps[field] ?? 'Correct the daytona profile.' }];
  });
}
