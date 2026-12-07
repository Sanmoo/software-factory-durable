import { lstat, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  createInvestigationHostProbe,
  createSandbox,
  sandboxAdapters,
  selectSandboxAdapters,
  type DaytonaServiceFactory,
  type HostToolProbe,
  type InvestigationHostProbe,
  type InvestigationPrerequisite,
  type LambdaServiceFactory,
  type SandboxAdapter,
} from '../sandbox/index.js';
import type { Diagnostic } from '../contracts/index.js';
import { configurationDocument, parseConfiguration } from './configuration-schema.js';

export {
  configurationSchemaVersion,
  type McpProfileConfiguration,
  type McpServerConfiguration,
  type TicketSourceConfiguration,
  type TriagerConfiguration,
} from './configuration-schema.js';

/**
 * Whether Triage is on in this installation: `off` when no Ticket source carries a `triage` block, `unavailable` when a source asks
 * for it and the Host lacks a prerequisite of the Investigation Environment (the Sandbox module probes the Host), `on` otherwise.
 */
export type TriageAvailability = { status: 'off' } | { status: 'on' } | { status: 'unavailable'; missing: InvestigationPrerequisite[] };
/** `sources`: how many Ticket sources carry a `triage` block. The Host is probed only when one does. */
async function triageAvailability(sources: number, probe: InvestigationHostProbe): Promise<TriageAvailability> {
  if (sources === 0) return { status: 'off' };
  const missing = await probe();
  return missing.length === 0 ? { status: 'on' } : { status: 'unavailable', missing };
}
/** The installation diagnostic of a configured Triage (none while it is off: nothing was asked of the Host). */
function triageDiagnostics(availability: TriageAvailability): Diagnostic[] {
  if (availability.status === 'off') return [];
  const on = availability.status === 'on';
  return [
    {
      id: 'triage:prerequisites',
      status: on ? 'ok' : 'blocked',
      message: on
        ? 'The Host has what the Investigation Environment needs (Linux, bwrap, unprivileged namespaces, user systemd, git, rg).'
        : `Triage is off in every Ticket source: the Host lacks ${availability.missing.join(', ')}. Works are admitted as without the triage block.`,
      nextStep: 'Administrator provides the named Host prerequisite, or the operator removes the `triage` block; nothing is installed or repaired.',
    },
  ];
}
/**
 * The Ticket sources where Triage is on: the ones carrying a `triage` block, and none while the Host lacks a prerequisite. The only
 * reading of "is Triage on for this source" (the configured block alone never starts a Triage).
 */
export function triageSources<Source extends { triage?: unknown }>(effective: {
  triage: TriageAvailability;
  ticketSources: readonly Source[];
}): (Source & { triage: NonNullable<Source['triage']> })[] {
  if (effective.triage.status !== 'on') return [];
  return effective.ticketSources.filter((source): source is Source & { triage: NonNullable<Source['triage']> } => source.triage !== undefined);
}

/**
 * Each adapter of the list validated by the Sandbox with its own Slots (the Lambda adapter compares them with its account quota). A refused
 * list is still diagnosed by the adapters it names, each once, and never by the host checks of an adapter it does not name.
 */
async function validateSandboxes(
  input: unknown,
  selection: ReturnType<typeof selectSandboxAdapters>,
  sandbox: (adapter: SandboxAdapter) => ReturnType<typeof createSandbox>,
) {
  const validated = await Promise.all(
    (selection.status === 'selected' ? selection.adapters : listedAdapters(input)).map(entry => sandbox(entry.adapter).validate(entry.configuration, entry)),
  );
  const errors: { code: string; path: string; message?: string }[] =
    selection.status === 'selected' ? validated.flatMap(item => (item.configuration.valid ? [] : [...item.configuration.errors])) : selection.errors;
  return {
    // The checks every adapter shares (the host tools of the channel) are shown once.
    checks: [...new Map(validated.flatMap(item => item.checks).map(check => [check.id, check])).values()],
    versions: Object.assign({}, ...validated.map(item => item.versions)) as Record<string, string | null>,
    errors,
  };
}
/** The entries of a refused list that name a Sandbox adapter, the first of each type: its profile and its Slots when they are a number. */
function listedAdapters(input: unknown): { adapter: SandboxAdapter; configuration: unknown; concurrency?: number }[] {
  const list = isRecord(input) && Array.isArray(input['sandboxes']) ? input['sandboxes'] : [];
  const named = new Set<unknown>();
  return list.flatMap(entry => {
    const adapter = isRecord(entry) ? sandboxAdapters.find(item => item === entry['adapter']) : undefined;
    if (!isRecord(entry) || !adapter || named.has(adapter)) return [];
    named.add(adapter);
    const { concurrency, ...configuration } = entry;
    return [{ adapter, configuration, ...(typeof concurrency === 'number' ? { concurrency } : {}) }];
  });
}
const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);

/** `triageHost`: what the Host lacks to triage; the real PATH and user systemd by default, a double in tests. */
/** `lambdaService` (v2 ticket 02): how a Lambda installation's AWS account is reached; the `aws` CLI by default, a double in tests.
 * `hostTool`: whether a host tool of the SSH channel can be run; the real PATH by default, a double in tests.
 * `daytonaService`: how a Daytona entry's organization is reached; the Daytona SDK by default, a double in tests. */
export async function readConfiguration(
  root: string,
  {
    lambdaService,
    hostTool,
    daytonaService,
    triageHost,
  }: { lambdaService?: LambdaServiceFactory; hostTool?: HostToolProbe; daytonaService?: DaytonaServiceFactory; triageHost?: InvestigationHostProbe } = {},
) {
  const composeSandbox = (adapter: SandboxAdapter) =>
    createSandbox({
      root,
      adapter,
      ...(lambdaService ? { lambdaService } : {}),
      ...(hostTool ? { hostTool } : {}),
      ...(daytonaService ? { daytonaService } : {}),
    });
  let input: unknown;
  try {
    const configPath = join(root, 'config.yaml');
    const info = await lstat(configPath);
    if (!info.isFile() || info.isSymbolicLink()) throw new Error('Configuration must be a regular file');
    input = configurationDocument(await readFile(configPath, 'utf8'));
  } catch {
    // Parser diagnostics can contain the offending scalar (including a secret). No adapter is named, so no adapter's checks run.
    return {
      configuration: { valid: false as const, errors: [{ code: 'CONFIGURATION_UNREADABLE', path: 'config.yaml' }] },
      checks: [] as Diagnostic[],
      versions: {} as Record<string, string | null>,
    };
  }
  const parsed = parseConfiguration(input);
  const selection = selectSandboxAdapters(input);
  const { checks, versions, errors } = await validateSandboxes(input, selection, composeSandbox);
  if (!parsed.valid || selection.status !== 'selected' || errors.length > 0) {
    return { checks, versions, configuration: { valid: false as const, errors: [...(parsed.valid ? [] : parsed.errors), ...errors] } };
  }
  const effective = parsed.effective;
  // A `triage` block only turns on where the Host can run the Investigation Environment; the diagnostic says what is missing.
  const triage = await triageAvailability(effective.ticketSources.filter(source => source.triage).length, triageHost ?? createInvestigationHostProbe());
  return {
    checks: [...checks, ...triageDiagnostics(triage)],
    versions,
    configuration: {
      valid: true as const,
      effective: {
        ...effective,
        // The installation's adapters in the Operator's order: each with its Slots and its effective profile.
        sandboxes: selection.adapters.map(({ adapter, concurrency, configuration }) => ({ adapter, concurrency, configuration })),
        recoveryBackoffSeconds: [5, 15, 45],
        triage,
      },
    },
  };
}
