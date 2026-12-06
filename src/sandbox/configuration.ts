import { z } from 'zod';
import type { SandboxCapabilities } from '../contracts/index.js';
import { lambdaCapabilities, lambdaProfileSchema, type LambdaProfile } from './lambda/profile.js';

// Development profile identity only: no distributed assets or qualified release yet.
export const configurationSchema = z.strictObject({
  schemaVersion: z.literal(1),
  profile: z.literal('gondolin-qemu-alpine-dev-v1'),
  memoryMiB: z.number().int().positive().safe().default(2048),
  vcpus: z.number().int().positive().safe().default(2),
  diskGiB: z.number().int().positive().safe().default(40),
  shutdownGraceSeconds: z.number().int().positive().safe().default(30),
  minFreeSpaceGiB: z.number().int().positive().safe().default(4),
  /** Host MemAvailable floor above the guest memory at each boot (ticket 24). Read here only (backward compatibility with environments that
   * recorded it); optional WITHOUT a schema default, so the effective configuration and the identity of environments prepared without it
   * are unchanged. Ticket 24 applies it as a boot precondition (`capacity.ts`), never a reservation. */
  minFreeMemoryMiB: z.number().int().positive().safe().optional(),
});
/** Ticket 24: the floor applied when `minFreeMemoryMiB` is absent (boot memory precondition in `capacity.ts`). */
export const defaultMinFreeMemoryMiB = 1024;

/** The sandbox adapters an entry of the installation's `sandboxes` list can name in `adapter` (ADR 0011; ADR 0017: only `lambda`). */
export const sandboxAdapters = ['lambda'] as const;
export type SandboxAdapter = (typeof sandboxAdapters)[number];

export type SandboxAdapterSelection =
  /** v2 ticket 02: the effective Lambda profile keeps `adapter: 'lambda'`. */
  | { status: 'selected'; adapter: 'lambda'; capabilities: SandboxCapabilities; configuration: LambdaProfile }
  | {
      status: 'refused';
      /** The adapter the configuration names (`null`: it names none that exists). */ adapter: SandboxAdapter | null;
      errors: { code: 'SANDBOX_CONFIGURATION_INVALID'; path: string }[];
    };

const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);

/**
 * Pure: the adapter ONE profile selects, with its declared capabilities and its own effective profile. A profile must name its adapter;
 * any adapter but `lambda` (ADR 0017), or none, is refused at `${path}.adapter`. `path` prefixes the refused paths. The installation's
 * list is `selectSandboxAdapters`. There is never a fallback from one adapter to another.
 */
export function selectSandboxAdapter(configuration: unknown, path = 'sandbox'): SandboxAdapterSelection {
  if (!isRecord(configuration) || configuration['adapter'] !== 'lambda')
    return { status: 'refused', adapter: null, errors: [{ code: 'SANDBOX_CONFIGURATION_INVALID', path: `${path}.adapter` }] };
  const parsed = lambdaProfileSchema.safeParse(configuration);
  if (!parsed.success) return { status: 'refused', adapter: 'lambda', errors: invalid(path, parsed.error.issues) };
  return { status: 'selected', adapter: 'lambda', capabilities: lambdaCapabilities(parsed.data), configuration: parsed.data };
}
function invalid(path: string, issues: readonly { path: PropertyKey[] }[]) {
  return issues.map(issue => ({ code: 'SANDBOX_CONFIGURATION_INVALID' as const, path: [path, ...issue.path.map(String)].join('.') }));
}

/** One adapter of the installation's list: its selection and its own Slots. */
export type SelectedSandboxAdapter = Extract<SandboxAdapterSelection, { status: 'selected' }> & { concurrency: number };
type SandboxesError = { code: string; path: string; message?: string };
export type SandboxesSelection = { status: 'selected'; adapters: SelectedSandboxAdapter[] } | { status: 'refused'; errors: SandboxesError[] };

const isSlots = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;

/**
 * ADR 0011 (pure): the installation's Sandbox adapters, from its `sandboxes` list, in the Operator's order of preference. Each entry names
 * its `adapter`, its Slots (`concurrency`, required) and the adapter's profile; `concurrency` is never part of a profile. Refuses the
 * former single form (`sandbox` and the top-level `concurrency`) naming the list, an empty list, an adapter type listed twice, and any
 * invalid `concurrency` or profile, at its own path.
 */
export function selectSandboxAdapters(installation: unknown): SandboxesSelection {
  const field = (key: string) => (isRecord(installation) ? installation[key] : undefined);
  const errors = formReplaced(field);
  const list = field('sandboxes');
  if (!Array.isArray(list) || list.length === 0) return { status: 'refused', errors: [...errors, ...listRefused(list, errors.length > 0)] };
  const adapters = selectEntries(list, errors);
  return errors.length > 0 ? { status: 'refused', errors } : { status: 'selected', adapters };
}

/** The keys of the former single form, each refused with the place it moved to. */
function formReplaced(field: (key: string) => unknown): SandboxesError[] {
  const errors: SandboxesError[] = [];
  const replaced = (path: string, message: string) => errors.push({ code: 'SANDBOX_CONFIGURATION_FORM_REPLACED', path, message });
  if (field('sandbox') !== undefined)
    replaced('sandbox', 'List the Sandbox adapters in `sandboxes`: each entry has `adapter`, `concurrency` and the adapter profile.');
  if (field('concurrency') !== undefined) replaced('concurrency', 'Declare the Slots of each adapter as `concurrency` in its entry of `sandboxes`.');
  return errors;
}

/** A list that selects no adapter. An absent one beside the former form is already diagnosed by it. */
function listRefused(list: unknown, replaced: boolean): SandboxesError[] {
  if (list === undefined) return replaced ? [] : [{ code: 'SANDBOXES_EMPTY', path: 'sandboxes' }];
  return [{ code: Array.isArray(list) ? 'SANDBOXES_EMPTY' : 'SANDBOX_CONFIGURATION_INVALID', path: 'sandboxes' }];
}

/** The entries in their order; what an entry refuses is added to `errors`, and an adapter type listed again is refused. */
function selectEntries(list: unknown[], errors: SandboxesError[]): SelectedSandboxAdapter[] {
  const adapters: SelectedSandboxAdapter[] = [];
  const listed = new Set<unknown>();
  for (const [index, entry] of list.entries()) {
    const path = `sandboxes.${index}`;
    const adapter = isRecord(entry) ? entry['adapter'] : undefined;
    if (adapter !== undefined && listed.has(adapter)) {
      errors.push({ code: 'SANDBOX_ADAPTER_REPEATED', path: `${path}.adapter` });
      continue;
    }
    listed.add(adapter);
    const selected = selectEntry(entry, path);
    if ('errors' in selected) errors.push(...selected.errors);
    else adapters.push(selected);
  }
  return adapters;
}

function selectEntry(entry: unknown, path: string): SelectedSandboxAdapter | { errors: SandboxesError[] } {
  if (!isRecord(entry)) return { errors: [{ code: 'SANDBOX_CONFIGURATION_INVALID', path }] };
  const { concurrency, ...profile } = entry;
  const selection = selectSandboxAdapter(profile, path);
  const errors: SandboxesError[] = selection.status === 'refused' ? [...selection.errors] : [];
  if (!isSlots(concurrency)) errors.push({ code: 'SANDBOX_CONFIGURATION_INVALID', path: `${path}.concurrency` });
  return selection.status === 'selected' && isSlots(concurrency) ? { ...selection, concurrency } : { errors };
}

/**
 * The GONDOLIN lifecycle's view of the configuration (prepare/start and the host diagnostics), unreachable from the installation since
 * ADR 0017 (no `sandboxes` entry selects Gondolin); it stays until the Gondolin adapter's code is removed.
 */
export function validateConfiguration(configuration: unknown) {
  const parsed = configurationSchema.safeParse(configuration);
  if (!parsed.success) return { valid: false as const, errors: invalid('sandbox', parsed.error.issues) };
  return { valid: true as const, effective: parsed.data };
}

export type SandboxConfiguration = z.infer<typeof configurationSchema>;

/**
 * Ticket 50: what identifies a prepared environment's DISK and PROFILE — the profile, the virtual disk size and the guest asset pin it was
 * built from. Guest resources (`memoryMiB`, `vcpus`) and host admission/stop settings (`minFreeSpaceGiB`, `minFreeMemoryMiB`,
 * `shutdownGraceSeconds`) are read from the CURRENT configuration at each boot (recorded per boot in its `identity.json`), so changing them
 * never invalidates a prepared environment. Returns the changed identity fields, human readable; empty = the environment stays usable.
 */
export function environmentIdentityChanges(
  prepared: { configuration: Pick<SandboxConfiguration, 'profile' | 'diskGiB'>; guestAssets: { directory: string; manifestSha256: string } },
  current: { configuration: Pick<SandboxConfiguration, 'profile' | 'diskGiB'>; guestAssets: { directory: string; manifestSha256: string } | undefined },
): string[] {
  const changes: string[] = [];
  if (prepared.configuration.profile !== current.configuration.profile)
    changes.push(`sandbox.profile ${prepared.configuration.profile} -> ${current.configuration.profile}`);
  if (prepared.configuration.diskGiB !== current.configuration.diskGiB)
    changes.push(`sandbox.diskGiB ${prepared.configuration.diskGiB} -> ${current.configuration.diskGiB}`);
  const pin = current.guestAssets;
  if (!pin || pin.directory !== prepared.guestAssets.directory || pin.manifestSha256 !== prepared.guestAssets.manifestSha256) {
    changes.push(`guest assets ${prepared.guestAssets.manifestSha256.slice(0, 12)} -> ${pin ? pin.manifestSha256.slice(0, 12) : 'none'}`);
  }
  return changes;
}
