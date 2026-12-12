import { z } from 'zod';
import type { Diagnostic } from '../contracts/index.js';

/**
 * What every Sandbox adapter's profile shares: the installation name and the boot duration. Each adapter keeps its own strict schema
 * and gives Control only its boot duration (`bootDuration`).
 */
/** Names the installation's resources in the adapter's account and labels each of them. */
export const installationName = z.string().regex(/^[a-z0-9](?:[a-z0-9-]{0,18}[a-z0-9])?$/);
/** The maximum duration of one boot (1..28800, the Lambda service's own range) and the planned swap before it, in every adapter. */
export const bootFields = {
  maxBootSeconds: z.number().int().min(1).max(28800).default(28200),
  rotationMarginSeconds: z.number().int().positive().safe().default(1800),
  observationIntervalSeconds: z.number().int().positive().max(3600).default(30),
};
export type BootProfile = { maxBootSeconds: number; rotationMarginSeconds: number };
/** The refinement of a profile with `bootFields`, `.refine(marginLeavesABoot, marginIssue)`: the margin must leave a boot. */
export const marginLeavesABoot = (profile: BootProfile) => profile.maxBootSeconds < 1 || profile.rotationMarginSeconds < profile.maxBootSeconds;
export const marginIssue = { path: ['rotationMarginSeconds'], message: 'The margin must leave a boot' };

/** The boot duration up to which a profile is proven; above it the profile is accepted and reported as not proven. */
export const provenMaxBootSeconds = 3600;

export type BootDuration = { maxSeconds: number; rotationMarginSeconds: number };
/** The boot duration of a profile, the only part of it that reaches Control. */
export function bootDuration(profile: BootProfile): BootDuration {
  return Object.freeze({ maxSeconds: profile.maxBootSeconds, rotationMarginSeconds: profile.rotationMarginSeconds });
}

/** The `validate` diagnostic of a profile's boot duration, `<adapter>-boot-duration`. */
export function bootDurationCheck(adapter: string, profile: BootProfile): Diagnostic {
  return profile.maxBootSeconds > provenMaxBootSeconds
    ? {
        id: `${adapter}-boot-duration`,
        status: 'unverified',
        message: `Maximum boot duration ${profile.maxBootSeconds} s is accepted but not proven: boots were proven up to ${provenMaxBootSeconds} s.`,
        nextStep: `Keep sandbox.maxBootSeconds at ${provenMaxBootSeconds} or below until the long-boot gate is run.`,
      }
    : {
        id: `${adapter}-boot-duration`,
        status: 'ok',
        message: `Maximum boot duration ${profile.maxBootSeconds} s with a rotation margin of ${profile.rotationMarginSeconds} s (proven up to ${provenMaxBootSeconds} s).`,
        nextStep: 'None.',
      };
}

/** The next step about the key file of an adapter whose profile names it: the key is never written in the configuration. */
export function credentialKeyStep(adapterName: string): string {
  return `the ${adapterName} API key is never written in the configuration. Write it to a private file under \`credentials/\` and name that file in \`apiKeyFile\`.`;
}
/** The next step of `installation`, the name every profile labels its account's resources with. */
export const installationFieldNextStep = 'Name the installation with 1 to 20 lowercase letters, digits or hyphens, starting and ending with a letter or digit.';
/** The next step of the fields every profile shares (`bootFields`), which take the same values in every adapter. */
export const bootFieldNextSteps: Record<string, string> = {
  maxBootSeconds: 'Give the maximum duration of one boot in whole seconds from 1 to 28800 (default 28200).',
  rotationMarginSeconds: 'Give whole seconds below `maxBootSeconds` (default 1800).',
  observationIntervalSeconds: 'Give whole seconds from 1 to 3600 (default 30).',
};

/**
 * The refusals of one adapter's profile at `path`: an unknown field is refused with what to do with it (a field that looks like the key
 * says where the key goes instead), and each known field with its next step. The refused value is never repeated, because it may be the key.
 */
export function adapterProfileRefusals(input: {
  /** The adapter's own name in the messages, as the profile writes it (`daytona`, `lizard`). */
  adapter: string;
  /** The next step about this adapter's key file; profiles without one never pass it. */
  keyStep?: string;
  path: string;
  issues: readonly z.core.$ZodIssue[];
  nextSteps: Record<string, string>;
}) {
  return input.issues.flatMap(issue => {
    if (issue.code === 'unrecognized_keys')
      return issue.keys.map(key => ({
        path: [input.path, key].join('.'),
        message:
          /key|token|secret/i.test(key) && input.keyStep !== undefined
            ? `Remove \`${key}\`: ${input.keyStep}`
            : `Remove \`${key}\`: the ${input.adapter} profile has no such field.`,
      }));
    const field = String(issue.path[0] ?? '');
    return [{ path: [input.path, ...issue.path.map(String)].join('.'), message: input.nextSteps[field] ?? `Correct the ${input.adapter} profile.` }];
  });
}
