import { z } from 'zod';

// Assertions from trusted host Control after its policy/reconciliation checks,
// NOT model arguments, bearer credentials or a second Work-state authority.
export const cleanupAuthorizationSchema = z.strictObject({
  workId: z.string().min(1).max(512),
  workDisposition: z.enum(['delivered', 'cancelled']),
  confirmed: z.literal(true),
  evidencePreserved: z.literal(true),
});
