import { daytonaProfileRefusals, daytonaProfileSchema, type DaytonaProfile } from './daytona/profile.js';
import { lambdaProfileSchema, type LambdaProfile } from './lambda/profile.js';
import { lizardProfileRefusals, lizardProfileSchema, type LizardProfile } from './lizard/profile.js';
import { bootDuration, type BootDuration, type BootProfile } from './profile-fields.js';
import type { z } from 'zod';

/** The sandbox adapters an entry of the installation's `sandboxes` list can name in `adapter` (ADR 0017: Gondolin is gone). */
export const sandboxAdapters = ['lambda', 'daytona', 'lizard'] as const;
export type SandboxAdapter = (typeof sandboxAdapters)[number];

export type SandboxAdapterSelection =
  /** The effective profile keeps its `adapter`. */
  | { status: 'selected'; adapter: 'lambda'; bootDuration: BootDuration; configuration: LambdaProfile }
  | { status: 'selected'; adapter: 'daytona'; bootDuration: BootDuration; configuration: DaytonaProfile }
  | { status: 'selected'; adapter: 'lizard'; bootDuration: BootDuration; configuration: LizardProfile }
  | {
      status: 'refused';
      /** The adapter the configuration names (`null`: it names none that exists). */ adapter: SandboxAdapter | null;
      /** `message`: the next step, for the adapters whose profile names one (`daytona`, `lizard`). */
      errors: { code: 'SANDBOX_CONFIGURATION_INVALID'; path: string; message?: string }[];
    };

const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);

/** One adapter's own profile: the strict schema of its fields and, when it names one, the next step of each refused field. */
type AdapterProfileEntry = {
  schema: z.ZodType;
  refusals?: (path: string, issues: readonly z.core.$ZodIssue[]) => { path: string; message: string }[];
};
/** Each adapter's profile, keyed by the `adapter` an entry of `sandboxes` names. Adding an adapter is adding its entry here and its arm
 * of `SandboxAdapterSelection`; the selection itself is one path for every adapter. */
const adapterProfiles: Record<SandboxAdapter, AdapterProfileEntry> = {
  lambda: { schema: lambdaProfileSchema },
  daytona: { schema: daytonaProfileSchema, refusals: daytonaProfileRefusals },
  lizard: { schema: lizardProfileSchema, refusals: lizardProfileRefusals },
};

/**
 * Pure: the adapter ONE profile selects, with its boot duration and its own effective profile. A profile must name its adapter;
 * any adapter but `lambda`, `daytona` and `lizard`, or none, is refused at `${path}.adapter`. `path` prefixes the refused paths. The installation's
 * list is `selectSandboxAdapters`. There is never a fallback from one adapter to another.
 */
export function selectSandboxAdapter(configuration: unknown, path = 'sandbox'): SandboxAdapterSelection {
  const adapter = isRecord(configuration) ? configuration['adapter'] : undefined;
  const named = sandboxAdapters.find(item => item === adapter);
  if (named === undefined) return { status: 'refused', adapter: null, errors: [{ code: 'SANDBOX_CONFIGURATION_INVALID', path: `${path}.adapter` }] };
  const entry = adapterProfiles[named];
  const parsed = entry.schema.safeParse(configuration);
  if (!parsed.success) {
    const refused = entry.refusals?.(path, parsed.error.issues) ?? invalid(path, parsed.error.issues);
    return { status: 'refused', adapter: named, errors: refused.map(refusal => ({ code: 'SANDBOX_CONFIGURATION_INVALID' as const, ...refusal })) };
  }
  // The schema of the entry is the one its adapter declares, and the profile keeps its `adapter`: one cast, checked by the profile tests.
  return { status: 'selected', adapter: named, bootDuration: bootDuration(parsed.data as BootProfile), configuration: parsed.data } as SandboxAdapterSelection;
}
type AdapterProfile = { lambda: LambdaProfile; daytona: DaytonaProfile; lizard: LizardProfile };
type SandboxConfigurationError = Extract<SandboxAdapterSelection, { status: 'refused' }>['errors'][number];
/**
 * The effective profile `configuration` selects for `adapter`; without one (`profile: null`), why: the profile's own refusal, or
 * `sandbox.adapter` when it is another adapter's.
 */
export function selectAdapterProfile<A extends SandboxAdapter>(
  configuration: unknown,
  adapter: A,
): { profile: AdapterProfile[A] } | { profile: null; errors: SandboxConfigurationError[] } {
  const selection = selectSandboxAdapter(configuration);
  if (selection.status === 'refused') return { profile: null, errors: selection.errors };
  if (selection.adapter !== adapter) return { profile: null, errors: [{ code: 'SANDBOX_CONFIGURATION_INVALID', path: 'sandbox.adapter' }] };
  return { profile: selection.configuration as AdapterProfile[A] };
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
