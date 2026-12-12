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

const keyStep = credentialKeyStep('Lizard');
/** What the Operator does about each refused field of the profile; the refused value is never repeated (it may be the key). */
const nextSteps: Record<string, string> = {
  adapter: 'Name the adapter `lizard`.',
  schemaVersion: 'Set `schemaVersion: 1`.',
  installation: installationFieldNextStep,
  apiKeyFile: `Name a file under \`credentials/\`, for example \`credentials/lizard-api-key\`: ${keyStep}`,
  projectId: 'Name the id of the Lizard project of this Installation; the key must reach it.',
  region: 'Name a region of the Lizard catalog in lowercase, for example `us-east-1` (default `us-east-1`); `validate` says which ones it offers.',
  size: 'Name one of the Lizard sizes: `nano`, `mini`, `small`, `medium`, `large` or `big` (default `small`).',
  ...bootFieldNextSteps,
};

/** The refusals of a Lizard profile at `path`, each naming its field and the next step. */
export function lizardProfileRefusals(path: string, issues: readonly z.core.$ZodIssue[]) {
  return adapterProfileRefusals({ adapter: 'lizard', keyStep, path, issues, nextSteps });
}
