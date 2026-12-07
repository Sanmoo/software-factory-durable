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
type BootProfile = { maxBootSeconds: number; rotationMarginSeconds: number };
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
