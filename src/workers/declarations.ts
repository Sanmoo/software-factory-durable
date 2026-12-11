import { z } from 'zod';
import type { ConcreteAuthorization, DeclaredGate, FindingTreatment, HandoffDeclarations } from '../contracts/index.js';

const text = (max: number) => z.string().min(1).max(max);
const authorization = z.union([
  z.strictObject({ kind: z.literal('question'), questionId: z.uuid() }),
  z.strictObject({
    kind: z.literal('preserved-source'),
    reference: z
      .string()
      .max(1024)
      .regex(/^\/artifacts\/(spec|instructions)\/v[1-9][0-9]{0,3}\/[^#]+(#.*)?$/)
      .refine(
        path =>
          !path
            .split('#')[0]!
            .split('/')
            .some(part => part === '..' || part === '.'),
      ),
  }),
]);
const treatment = z.strictObject({
  round: z.number().int().min(1).max(99),
  role: z.enum(['standards', 'spec']),
  findingId: z.string().regex(/^[A-Za-z0-9_.-]{1,32}$/),
  outcome: z.enum(['fixed', 'not-adopted']),
  justification: text(800),
  evidence: text(400).optional(),
  authorization: authorization.optional(),
});
/**
 * Ticket 794: the gate as the Builder declares it. `status` is the result the Builder declares (`passed`, `failed`) or that it did not run
 * it (`not-run`), and the last two state the reason; there is no `run` status, because there is no observed exit code to bind one to, and no
 * `waived`, because a gate never needs an authorization to not pass.
 */
const gate = z
  .strictObject({
    id: z.string().regex(/^[A-Za-z0-9_.-]{1,48}$/),
    source: text(256),
    command: text(2048),
    cwd: text(256),
    status: z.enum(['passed', 'failed', 'not-run']),
    reason: text(500).optional(),
    requiredCheck: text(128).optional(),
  })
  .refine(item => item.status === 'passed' || item.reason !== undefined, 'a gate declared failed or not run states the reason the Builder gives');
/** What a reconciliation's Builder says of the human change it incorporated (strategy, conflicts resolved, human files changed). */
const incorporation = z.strictObject({
  strategy: z.enum(['rebase', 'merge']),
  conflictsResolved: z.array(text(300)).max(20),
  humanFilesChanged: z.array(text(256)).max(50),
});
/** Model input of the `handoff` tool (ticket 13): validated by the Host before any capture, and recorded as the Builder's declaration. */
export const declarationsSchema = z
  .strictObject({ treatments: z.array(treatment).max(40).optional(), gates: z.array(gate).max(16).optional(), incorporation: incorporation.optional() })
  .refine(value => new Set((value.gates ?? []).map(item => item.id)).size === (value.gates ?? []).length, 'gate ids are unique')
  .refine(
    value => new Set((value.treatments ?? []).map(item => `${item.round}/${item.role}/${item.findingId}`)).size === (value.treatments ?? []).length,
    'one treatment per finding',
  );
export type Declarations = z.infer<typeof declarationsSchema>;
/** Declarations travel inside one handoff notice with the capture summary (owner relay bound 32 KiB, protocol frame 64 KiB). */
export const declarationsMaxBytes = 16 * 1024;

/** The declarations as relayed by the owner to the Host facade and re-checked by Control (strict): the Builder's own word, nothing observed. */
export const resolvedDeclarationsSchema = z.strictObject({
  treatments: z
    .array(
      z.strictObject({
        round: z.number().int().min(1).max(99),
        role: z.enum(['standards', 'spec']),
        findingId: z.string().regex(/^[A-Za-z0-9_.-]{1,32}$/),
        outcome: z.enum(['fixed', 'not-adopted']),
        justification: text(800),
        evidence: text(400).nullable(),
        authorization: authorization.nullable(),
      }),
    )
    .max(40),
  gates: z
    .array(
      z.strictObject({
        id: z.string().regex(/^[A-Za-z0-9_.-]{1,48}$/),
        source: text(256),
        command: text(2048),
        cwd: text(256),
        requiredCheck: text(128).nullable(),
        outcome: z.enum(['passed', 'failed', 'not-run']),
        reason: text(500).nullable(),
      }),
    )
    .max(16),
  incorporation: incorporation.optional(),
});
/**
 * The declarations of one capture, as the Builder gave them: its treatments (with their optional evidence/authorization made explicit) and
 * its gates as the declaration contract. Pure and total: nothing here looks at what the Builder's `bash` calls did.
 */
export function declaredHandoff(input: Declarations): HandoffDeclarations {
  const gates: DeclaredGate[] = (input.gates ?? []).map(item => ({
    id: item.id,
    source: item.source,
    command: item.command,
    cwd: item.cwd,
    requiredCheck: item.requiredCheck ?? null,
    outcome: item.status,
    reason: item.reason ?? null,
  }));
  const treatments: FindingTreatment[] = (input.treatments ?? []).map(item => ({
    round: item.round,
    role: item.role,
    findingId: item.findingId,
    outcome: item.outcome,
    justification: item.justification,
    evidence: item.evidence ?? null,
    authorization: (item.authorization ?? null) as ConcreteAuthorization | null,
  }));
  return { treatments, gates, ...(input.incorporation ? { incorporation: input.incorporation } : {}) };
}
