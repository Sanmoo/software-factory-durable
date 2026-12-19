import { z } from 'zod';
import { harnesses, sessionFormats } from '../../contracts/index.js';

/** The schema of a Host session reference, without I/O, so the launch schema stays a pure rule. */
export const sessionFileLimits = Object.freeze({ maxBytes: 64 * 1024 * 1024 });
const segment = /^[A-Za-z0-9_-]{1,128}$/;
export const fileName = /^[A-Za-z0-9._-]{1,200}\.jsonl$/;
/** A worker's directory in a boot's runtime tree, the rule every recorded session `ref` was written under. */
export const agentDirectoryName = /^w-[A-Za-z0-9]{1,64}$/;
/** A session `ref` (`r/<boot>/w-<id>/profile/sessions/<file>.jsonl`, relative to the installation root) split into its parts, or null. */
export function sessionRefParts(ref: string): { runtime: string; agent: string; file: string } | null {
  const parts = ref.split('/');
  return parts.length === 6 &&
    parts[0] === 'r' &&
    segment.test(parts[1]!) &&
    agentDirectoryName.test(parts[2]!) &&
    parts[3] === 'profile' &&
    parts[4] === 'sessions' &&
    fileName.test(parts[5]!)
    ? { runtime: parts[1]!, agent: parts[2]!, file: parts[5]! }
    : null;
}
/** The code of the reason the owner did not observe a preserved session (#789), the way a completion carries it. */
export const sessionRefusalSchema = z.string().regex(/^[A-Z][A-Z0-9_]{2,63}$/);
export const sessionRefSchema = z.strictObject({
  ref: z
    .string()
    .max(1024)
    .refine(value => sessionRefParts(value) !== null),
  sessionId: z.string().regex(/^[A-Za-z0-9-]{1,128}$/),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  bytes: z.number().int().positive().max(sessionFileLimits.maxBytes),
  format: z.enum(Object.values(sessionFormats)),
  profile: z.strictObject({
    sdkProfile: z.string().min(1).max(128),
    providerId: z.string().min(1).max(128),
    modelId: z.string().min(1).max(128),
    skillPack: z.string().max(64).nullable(),
    tools: z.array(z.string().regex(/^[a-z_]{1,32}$/)).max(16),
    // Absent in a reference recorded before the Harness existed: the Pi's session.
    harness: z.enum(harnesses).exactOptional(),
    // Absent in a reference recorded before the Model profiles had names; a name never makes a session incompatible.
    modelProfile: z.string().max(64).exactOptional(),
  }),
});
export type HostSessionRef = z.infer<typeof sessionRefSchema>;
