import { lambdaBootDuration, lambdaProfileSchema, type LambdaProfile } from './lambda/profile.js';

/** The sandbox adapters an entry of the installation's `sandboxes` list can name in `adapter` (ADR 0011; ADR 0017: only `lambda`). */
export const sandboxAdapters = ['lambda'] as const;
export type SandboxAdapter = (typeof sandboxAdapters)[number];

export type SandboxAdapterSelection =
  /** v2 ticket 02: the effective Lambda profile keeps `adapter: 'lambda'`. */
  | { status: 'selected'; adapter: 'lambda'; bootDuration: ReturnType<typeof lambdaBootDuration>; configuration: LambdaProfile }
  | {
      status: 'refused';
      /** The adapter the configuration names (`null`: it names none that exists). */ adapter: SandboxAdapter | null;
      errors: { code: 'SANDBOX_CONFIGURATION_INVALID'; path: string }[];
    };

const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);

/**
 * Pure: the adapter ONE profile selects, with its boot duration and its own effective profile. A profile must name its adapter;
 * any adapter but `lambda` (ADR 0017), or none, is refused at `${path}.adapter`. `path` prefixes the refused paths. The installation's
 * list is `selectSandboxAdapters`. There is never a fallback from one adapter to another.
 */
export function selectSandboxAdapter(configuration: unknown, path = 'sandbox'): SandboxAdapterSelection {
  if (!isRecord(configuration) || configuration['adapter'] !== 'lambda')
    return { status: 'refused', adapter: null, errors: [{ code: 'SANDBOX_CONFIGURATION_INVALID', path: `${path}.adapter` }] };
  const parsed = lambdaProfileSchema.safeParse(configuration);
  if (!parsed.success) return { status: 'refused', adapter: 'lambda', errors: invalid(path, parsed.error.issues) };
  return { status: 'selected', adapter: 'lambda', bootDuration: lambdaBootDuration(parsed.data), configuration: parsed.data };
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
