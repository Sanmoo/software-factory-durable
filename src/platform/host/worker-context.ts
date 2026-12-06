import { z } from 'zod';

// The identity of one worker invocation as the private host/worker seams over the child channel name it: a request or an answer of a seam
// counts only for the invocation whose context it repeats exactly.
const identifier = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/);
export const workerContextSchema = z.strictObject({
  workId: identifier,
  executionId: identifier,
  invocationId: identifier,
  role: z.enum(['standards', 'spec', 'builder']),
  environmentRef: identifier,
  bootRef: identifier,
  phaseId: identifier,
});
export type WorkerContext = z.infer<typeof workerContextSchema>;
/** The seams' messages repeat the context of their invocation: the same keys and the same values. */
export const sameContext = (left: WorkerContext, right: WorkerContext) =>
  Object.keys(left).every(key => left[key as keyof WorkerContext] === right[key as keyof WorkerContext]);
