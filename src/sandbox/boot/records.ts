import { z } from 'zod';
import type { SandboxAdapter } from '../configuration.js';
import { refusalDetailLimit } from '../lambda/transport.js';
import { daytonaBootRecordFields } from '../daytona/record.js';
import { lambdaBootRecordFields } from '../lambda/record.js';
import { lizardBootRecordFields } from '../lizard/record.js';

/** The adapters whose boots the boot life serves; each keeps its records under `<root>/<adapter>/works`. */
export type BootAdapter = SandboxAdapter;

/**
 * How much a boot's diagnosis may carry: the beginning of the agent's boot log, and the ingress' own text. The schema and everyone who
 * writes or reads a diagnosis take their bound from here, so a producer can never fill a record that its own reader would refuse.
 */
export const bootDiagnosisLimits = Object.freeze({ bootLog: 2048, ingressDetail: refusalDetailLimit });

const instant = z.string().min(1);
/**
 * The service metadata key that names the boot a Sandbox of the account belongs to: the inventory of an adapter reads it to tie a Sandbox
 * to the boot record that holds it.
 */
export const bootLabelKey = 'software-factory-boot';
/** The fields of a boot record every adapter has; each adapter adds where its service is reached, its image, its size and its machine. */
export const bootRecordFields = {
  version: z.literal(1),
  boot: z.string().regex(/^boot-[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/),
  environment: z.string().regex(/^env-[a-f0-9]{64}$/),
  workId: z.string().min(1),
  installation: z.string().min(1),
  maxBootSeconds: z.number().int().positive(),
  /** v2 ticket 10 (V2-15): the profile's observation interval, kept here so the watch of this boot never needs the profile again. */
  observationIntervalSeconds: z.number().int().positive().optional(),
  begin: z.strictObject({ reason: z.enum(['start', 'planned-swap']), requestedAt: instant }),
  /** `requested`: RunMicrovm not answered yet; `running`: a MicroVM exists; `active`: channel up and commit cloned; `ending`: stop requested. */
  phase: z.enum(['requested', 'running', 'active', 'ending', 'ended']),
  /** Where the guest's bridge is reached (for Daytona, the host of the preview URL of its port). */
  endpoint: z.string().min(1).optional(),
  /** The guest's SSH host key, pinned by the host at first contact; every later connection accepts only this key. */
  hostKey: z
    .string()
    .regex(/^ssh-ed25519 [A-Za-z0-9+/=]+$/)
    .optional(),
  checkout: z.strictObject({ repository: z.string(), commit: z.string(), branch: z.string().optional() }).optional(),
  /** The service's own instants (GetMicrovm), as given. */
  startedAt: instant.optional(),
  stop: z.strictObject({ reason: z.enum(['planned-swap', 'loss', 'end']), requestedAt: instant, detail: z.string().max(256).optional() }).optional(),
  end: z
    .strictObject({
      reason: z.enum(['planned-swap', 'loss', 'end']),
      at: instant,
      terminatedAt: instant.optional(),
      stateReason: z.string().optional(),
      /** The failure code of a start that did not complete. */ code: z.string().optional(),
      /** v2 ticket 14 (V2-32): the service's end minus the service's start. Absent: the service did not give both instants (unknown, never zero). */
      seconds: z.number().nonnegative().optional(),
    })
    .optional(),
  /** Guest evidence the host read over the channel (files under the boot's `evidence/`); `lost` says what never was (V2-34). */
  evidence: z.strictObject({ collected: z.array(z.strictObject({ label: z.string(), at: instant, bytes: z.number().int() })), lost: z.string().nullable() }),
  /**
   * v2 ticket 06 (decision 2c, V2-34): the `/artifacts` trees (review, spec, instructions) the host collected over the channel before this
   * boot stopped, as a protected Records reference (`<root>/<work>/evidence/<id>/files/`). Ticket 08 re-sends `spec/` and `instructions/`
   * of the latest `preserved` collection to the next boot. `absent`: the guest had none; `lost`: not collected before the boot ended.
   */
  artifacts: z
    .discriminatedUnion('status', [
      z.strictObject({
        status: z.literal('preserved'),
        at: instant,
        reference: z.strictObject({ workId: z.string(), id: z.string(), manifestSha256: z.string(), files: z.number().int(), bytes: z.number().int() }),
      }),
      z.strictObject({ status: z.literal('absent'), at: instant }),
      z.strictObject({ status: z.literal('lost'), at: instant, code: z.string() }),
    ])
    .optional(),
  /**
   * What the host read of a boot whose channel never opened, gathered before the machine was ended: the ingress' own answer to the last
   * contact (its HTTP status when it gave one) and the beginning of the agent's boot log, read over the adapter's native exec. Nothing
   * secret of the Factory travels into a guest, so nothing of it can appear here.
   */
  diagnosis: z
    .strictObject({
      at: instant,
      ingress: z
        .strictObject({ status: z.number().int().min(100).max(599).optional(), detail: z.string().max(bootDiagnosisLimits.ingressDetail).optional() })
        .optional(),
      bootLog: z.string().max(bootDiagnosisLimits.bootLog).optional(),
    })
    .optional(),
  /** v2 ticket 08 (decision 3D): the `spec/`/`instructions/` versions the host re-sent into this boot at its start, their source boot and the boots whose versions were lost. */
  restored: z.strictObject({ restored: z.array(z.string()), from: z.string().nullable(), lost: z.array(z.string()) }).optional(),
};

/** Each adapter's record: the fields every adapter has plus its own (where its service is reached, its image, its size and its machine). */
const lambdaBootRecordSchema = z.strictObject({ ...bootRecordFields, ...lambdaBootRecordFields.fields });
const daytonaBootRecordSchema = z.strictObject({ ...bootRecordFields, ...daytonaBootRecordFields.fields });
const lizardBootRecordSchema = z.strictObject({ ...bootRecordFields, ...lizardBootRecordFields.fields });
export type LambdaBootRecord = z.infer<typeof lambdaBootRecordSchema>;
export type DaytonaBootRecord = z.infer<typeof daytonaBootRecordSchema>;
export type LizardBootRecord = z.infer<typeof lizardBootRecordSchema>;
export type BootRecord = LambdaBootRecord | DaytonaBootRecord | LizardBootRecord;
export type BootRecordOf = { lambda: LambdaBootRecord; daytona: DaytonaBootRecord; lizard: LizardBootRecord };
export const bootRecordSchemas = {
  lambda: lambdaBootRecordSchema,
  daytona: daytonaBootRecordSchema,
  lizard: lizardBootRecordSchema,
} satisfies Record<BootAdapter, z.ZodType>;

/** The id of the machine a record names, once the adapter's run answered; absent before. */
export function machineIdOf(adapter: BootAdapter, record: BootRecord): string | undefined {
  const field = { lambda: lambdaBootRecordFields.machineId, daytona: daytonaBootRecordFields.machineId, lizard: lizardBootRecordFields.machineId }[adapter];
  return (record as Partial<Record<typeof field, string>>)[field];
}
