import { constants } from 'node:fs';
import { access, lstat, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Diagnostic } from '../../contracts/index.js';
import { hostToolChecks, type HostToolProbe } from '../host-tools.js';
import { bootDurationCheck } from '../profile-fields.js';
import type { DaytonaProfile } from './profile.js';
import type { DaytonaCpuCatalog, DaytonaServiceFactory, DaytonaServiceFailure } from './service.js';

const describe = (failure: DaytonaServiceFailure) => (failure.detail ? ` (${failure.detail})` : '');

/**
 * The key in `apiKeyFile`, read only from a private regular file of this account under a private `credentials/` (the rule of every
 * credential file); `null` when it is missing, unreadable, empty or not private. The value never leaves the adapter.
 */
export async function readApiKey(root: string, file: string): Promise<string | null> {
  try {
    const path = join(root, file);
    const [info, parent] = [await lstat(path), await lstat(join(root, 'credentials'))];
    const own = (entry: typeof info) => entry.uid === process.getuid?.() && (entry.mode & 0o077) === 0 && !entry.isSymbolicLink();
    if (!info.isFile() || !own(info) || !parent.isDirectory() || !own(parent)) return null;
    await access(path, constants.R_OK);
    const key = (await readFile(path, 'utf8')).trim();
    return key.length > 0 && key.length <= 4096 && !/\s/.test(key) ? key : null;
  } catch {
    return null;
  }
}

/** The region of new Sandboxes: the first region whose default architecture is amd64, else the first that runs amd64. */
export function amd64Region(catalog: DaytonaCpuCatalog): string | null {
  const amd64 = catalog.arches.find(arch => arch.id === 'amd64')?.regionIds ?? [];
  return catalog.regions.find(region => region.defaultArch === 'amd64' && amd64.includes(region.id))?.id ?? amd64[0] ?? null;
}

/**
 * "Validar" for a Daytona entry: the host tools of the channel, the key file, the API with that key, an amd64 region in the CPU catalog and
 * the boot duration, each with its own cause. Read-only: nothing is created or started, and what could not be read is `unverified`, never
 * presumed.
 */
export async function validateDaytonaInstallation({
  root,
  profile,
  service,
  hostTool,
}: {
  root: string;
  profile: DaytonaProfile;
  service: DaytonaServiceFactory;
  hostTool: HostToolProbe;
}): Promise<Diagnostic[]> {
  return [...(await hostToolChecks(hostTool)), ...(await organizationChecks(root, profile, service)), bootDurationCheck('daytona', profile)];
}

async function organizationChecks(root: string, profile: DaytonaProfile, factory: DaytonaServiceFactory): Promise<Diagnostic[]> {
  const apiKey = await readApiKey(root, profile.apiKeyFile);
  if (apiKey === null)
    return [
      {
        id: 'daytona-api-key-file',
        status: 'blocked',
        message: `The Daytona API key file ${profile.apiKeyFile} is missing, unreadable, empty or not a private regular file of this account.`,
        nextStep: `Operator writes the Daytona API key, alone, to ${profile.apiKeyFile} under the installation root with mode 0600; the key is never written in config.yaml.`,
      },
      {
        id: 'daytona-api',
        status: 'unverified',
        message: 'The Daytona API and its CPU catalog were not checked: there is no key to check them with.',
        nextStep: 'Resolve the key file diagnostic and run doctor again.',
      },
    ];
  const checks: Diagnostic[] = [
    {
      id: 'daytona-api-key-file',
      status: 'ok',
      message: `The Daytona API key file ${profile.apiKeyFile} is a private file of this account.`,
      nextStep: 'None.',
    },
  ];
  const service = factory({ apiKey });
  const key = await service.apiKey();
  if (!key.ok) {
    const refused = key.failure.kind === 'unauthorized';
    return [
      ...checks,
      {
        id: 'daytona-api',
        status: 'blocked',
        message: refused
          ? `The Daytona API refuses the key in ${profile.apiKeyFile}${describe(key.failure)}.`
          : `The Daytona API did not answer with the key in ${profile.apiKeyFile}${describe(key.failure)}.`,
        nextStep: refused
          ? `Operator creates a Daytona API key for the organization and writes it to ${profile.apiKeyFile}.`
          : "Restore this host's access to the Daytona API and run doctor again.",
      },
    ];
  }
  checks.push({ id: 'daytona-api', status: 'ok', message: `The Daytona API answers with the key ${key.value.name}.`, nextStep: 'None.' });
  const catalog = await service.cpuCatalog();
  const region = catalog.ok ? amd64Region(catalog.value) : null;
  checks.push(
    !catalog.ok
      ? {
          id: 'daytona-region',
          status: 'unverified',
          message: `The Daytona CPU catalog could not be read${describe(catalog.failure)}.`,
          nextStep: 'Run doctor again; Works need an amd64 region of the catalog.',
        }
      : region === null
        ? {
            id: 'daytona-region',
            status: 'blocked',
            message: 'The Daytona CPU catalog of this organization has no region that runs amd64 Sandboxes.',
            nextStep: 'Operator enables an amd64 region for the Daytona organization of the key; the Factory runs only amd64 Sandboxes.',
          }
        : { id: 'daytona-region', status: 'ok', message: `Sandboxes run amd64 in the region ${region} of the Daytona CPU catalog.`, nextStep: 'None.' },
  );
  return checks;
}
