import { z } from 'zod';
import { bootFields, installationName, marginIssue, marginLeavesABoot } from '../profile-fields.js';
import { lizardSizes } from './service.js';

/**
 * The Lizard adapter's OWN profile. The API key is never part of it: `apiKeyFile` names a private file under the installation's
 * `credentials/` (the rule of every credential file of the configuration), and the schema is strict, so no field takes the key.
 * `projectId` is the project the Factory's Sandboxes and snapshots belong to, `region` the one they run in, and `size` the machine
 * size of each Sandbox (a snapshot restores at any size, so changing it builds nothing). The boot fields and their defaults are the
 * ones every adapter shares.
 */
export const lizardProfileSchema = z
  .strictObject({
    adapter: z.literal('lizard'),
    schemaVersion: z.literal(1),
    /** Labels each Sandbox and prefixes each snapshot, so the Factory recognizes only its own in a shared Lizard project. */
    installation: installationName,
    apiKeyFile: z.string().regex(/^credentials\/[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$/),
    /** The project the key reaches: Sandboxes and snapshots of another project are never the Factory's. */
    projectId: z
      .string()
      .regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/)
      .refine(value => !/^liz_[A-Za-z0-9_-]{16,}$/.test(value), 'An API key is not a project id'),
    /** A region id as Lizard names it, e.g. `us-east-1`; whether it is offered is the API's answer, checked by validate. */
    region: z
      .string()
      .regex(/^[a-z0-9]{2,}(?:-[a-z0-9]+)+$/)
      .default('us-east-1'),
    size: z.enum(lizardSizes).default('small'),
    ...bootFields,
  })
  .refine(marginLeavesABoot, marginIssue);
export type LizardProfile = z.infer<typeof lizardProfileSchema>;

const keyStep = 'the Lizard API key is never written in the configuration. Write it to a private file under `credentials/` and name that file in `apiKeyFile`.';
/** What the Operator does about each refused field of the profile; the refused value is never repeated (it may be the key). */
const nextSteps: Record<string, string> = {
  adapter: 'Name the adapter `lizard`.',
  schemaVersion: 'Set `schemaVersion: 1`.',
  installation: 'Name the installation with 1 to 20 lowercase letters, digits or hyphens, starting and ending with a letter or digit.',
  apiKeyFile: `Name a file under \`credentials/\`, for example \`credentials/lizard-api-key\`: ${keyStep}`,
  projectId: 'Name the id of the Lizard project of this Installation; the key must reach it.',
  region: 'Name a region of the Lizard catalog in lowercase, for example `us-east-1` (default `us-east-1`); `validate` says which ones it offers.',
  size: 'Name one of the Lizard sizes: `nano`, `mini`, `small`, `medium`, `large` or `big` (default `small`).',
  maxBootSeconds: 'Give the maximum duration of one boot in whole seconds from 1 to 28800 (default 28200).',
  rotationMarginSeconds: 'Give whole seconds below `maxBootSeconds` (default 1800).',
  observationIntervalSeconds: 'Give whole seconds from 1 to 3600 (default 30).',
};

/** The refusals of a Lizard profile at `path`, each naming its field and the next step. */
export function lizardProfileRefusals(path: string, issues: readonly z.core.$ZodIssue[]) {
  return issues.flatMap(issue => {
    if (issue.code === 'unrecognized_keys')
      return issue.keys.map(key => ({
        path: [path, key].join('.'),
        message: /key|token|secret/i.test(key) ? `Remove \`${key}\`: ${keyStep}` : `Remove \`${key}\`: the lizard profile has no such field.`,
      }));
    const field = String(issue.path[0] ?? '');
    return [{ path: [path, ...issue.path.map(String)].join('.'), message: nextSteps[field] ?? 'Correct the lizard profile.' }];
  });
}
