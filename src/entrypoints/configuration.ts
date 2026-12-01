import { lstat, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  createInvestigationHostProbe,
  createSandbox,
  type HostToolProbe,
  type InvestigationHostProbe,
  type InvestigationPrerequisite,
  type LambdaServiceFactory,
} from '../sandbox/index.js';
import type { Diagnostic } from '../contracts/index.js';
import { configurationDocument, fieldOf, parseConfiguration } from './configuration-schema.js';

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

/** `guestAssets`: the pin of a verified release (trusted composition data), never read from the YAML. */
/** `triageHost`: what the Host lacks to triage; the real PATH and user systemd by default, a double in tests. */
/** `lambdaService` (v2 ticket 02): how a Lambda installation's AWS account is reached; the `aws` CLI by default, a double in tests.
 * `lambdaHostTool`: whether a host tool of the Lambda channel can be run; the real PATH by default, a double in tests. */
export async function readConfiguration(
  root: string,
  guestAssets?: { directory: string; manifestSha256: string },
  {
    lambdaService,
    lambdaHostTool,
    triageHost,
  }: { lambdaService?: LambdaServiceFactory; lambdaHostTool?: HostToolProbe; triageHost?: InvestigationHostProbe } = {},
) {
  const sandboxOf = () =>
    createSandbox({
      root,
      ...(guestAssets ? { guestAssets } : {}),
      ...(lambdaService ? { lambdaService } : {}),
      ...(lambdaHostTool ? { lambdaHostTool } : {}),
    });
  let input: unknown;
  try {
    const configPath = join(root, 'config.yaml');
    const info = await lstat(configPath);
    if (!info.isFile() || info.isSymbolicLink()) throw new Error('Configuration must be a regular file');
    input = configurationDocument(await readFile(configPath, 'utf8'));
  } catch {
    // Parser diagnostics can contain the offending scalar (including a secret).
    const sandbox = await sandboxOf().validate(undefined);
    return {
      configuration: { valid: false as const, errors: [{ code: 'CONFIGURATION_UNREADABLE', path: 'config.yaml' }] },
      checks: sandbox.checks,
      versions: sandbox.versions,
    };
  }
  const parsed = parseConfiguration(input);
  // V2-30: the sandbox adapter compares the installation's Builder concurrency with its own capacity (unknown when the rest is invalid).
  const sandbox = await sandboxOf().validate(fieldOf(input, 'sandbox'), parsed.valid ? { concurrency: parsed.effective.concurrency } : {});
  const validatedSandbox = sandbox.configuration;
  if (!parsed.valid || !validatedSandbox.valid) {
    return {
      checks: sandbox.checks,
      versions: sandbox.versions,
      configuration: {
        valid: false as const,
        errors: [...(parsed.valid ? [] : parsed.errors), ...(!validatedSandbox.valid ? validatedSandbox.errors : [])],
      },
    };
  }
  const effective = parsed.effective;
  // A `triage` block only turns on where the Host can run the Investigation Environment; the diagnostic says what is missing.
  const triage = await triageAvailability(effective.ticketSources.filter(source => source.triage).length, triageHost ?? createInvestigationHostProbe());
  return {
    checks: [...sandbox.checks, ...triageDiagnostics(triage)],
    versions: sandbox.versions,
    configuration: {
      valid: true as const,
      effective: { ...effective, sandbox: validatedSandbox.effective, recoveryBackoffSeconds: [5, 15, 45], triage },
    },
  };
}
