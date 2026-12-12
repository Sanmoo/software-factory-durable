import { constants } from 'node:fs';
import { access, lstat, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Diagnostic } from '../../contracts/index.js';
import { hostToolChecks, type HostToolProbe } from '../host-tools.js';
import { bootDurationCheck } from '../profile-fields.js';
import type { LizardProfile } from './profile.js';
import type { LizardProject, LizardService, LizardServiceFactory, LizardServiceFailure } from './service.js';

const describe = (failure: LizardServiceFailure) => (failure.detail ? ` (${failure.detail})` : '');
/** The ids named in a refusal: a few of them, enough for the Operator to recognize one. */
const fewNames = (items: readonly { id: string }[]) =>
  items
    .slice(0, 5)
    .map(item => item.id)
    .join(', ');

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

/**
 * "Validar" for a Lizard entry: the host tools of the channel, the key file, the API with that key, the project it reaches and the region
 * it offers, each with its own cause. Read-only: nothing is created or started, and what could not be read is `unverified`, never
 * presumed. The plan of the account is not detected.
 */
export async function validateLizardInstallation({
  root,
  profile,
  service,
  hostTool,
}: {
  root: string;
  profile: LizardProfile;
  service: LizardServiceFactory;
  hostTool: HostToolProbe;
}): Promise<Diagnostic[]> {
  return [...(await hostToolChecks(hostTool)), ...(await accountChecks(root, profile, service)), bootDurationCheck('lizard', profile)];
}

async function accountChecks(root: string, profile: LizardProfile, factory: LizardServiceFactory): Promise<Diagnostic[]> {
  const apiKey = await readApiKey(root, profile.apiKeyFile);
  if (apiKey === null) return [keyFileBlocked(profile), noKeyToCheck()];
  const checks: Diagnostic[] = [keyFileOk(profile)];
  const service = factory({ apiKey, projectId: profile.projectId });
  const projects = await service.projects();
  if (!projects.ok) return [...checks, apiFailure(projects.failure, profile)];
  checks.push({
    id: 'lizard-api',
    status: 'ok',
    message: `The Lizard API answers with the key in ${profile.apiKeyFile}, which reaches ${projects.value.length} project(s).`,
    nextStep: 'None.',
  });
  checks.push(projectCheck(profile, projects.value), ...(await regionChecks(service, profile)));
  return checks;
}

const keyFileBlocked = (profile: LizardProfile): Diagnostic => ({
  id: 'lizard-api-key-file',
  status: 'blocked',
  message: `The Lizard API key file ${profile.apiKeyFile} is missing, unreadable, empty or not a private regular file of this account.`,
  nextStep: `Operator writes the Lizard API key, alone, to ${profile.apiKeyFile} under the installation root with mode 0600; the key is never written in config.yaml.`,
});
const keyFileOk = (profile: LizardProfile): Diagnostic => ({
  id: 'lizard-api-key-file',
  status: 'ok',
  message: `The Lizard API key file ${profile.apiKeyFile} is a private file of this account.`,
  nextStep: 'None.',
});
const noKeyToCheck = (): Diagnostic => ({
  id: 'lizard-api',
  status: 'unverified',
  message: 'The Lizard API, the project and the regions were not checked: there is no key to check them with.',
  nextStep: 'Resolve the key file diagnostic and run doctor again.',
});
/** The API's own refusal of the key: a key it refuses, or one that did not answer at all. */
function apiFailure(failure: LizardServiceFailure, profile: LizardProfile): Diagnostic {
  return failure.kind === 'unauthorized'
    ? {
        id: 'lizard-api',
        status: 'blocked',
        message: `The Lizard API refuses the key in ${profile.apiKeyFile}${describe(failure)}.`,
        nextStep: `Operator creates a Lizard API key for the project and writes it, alone, to ${profile.apiKeyFile} with mode 0600.`,
      }
    : {
        id: 'lizard-api',
        status: 'blocked',
        message: `The Lizard API did not answer with the key in ${profile.apiKeyFile}${describe(failure)}.`,
        nextStep: "Restore this host's access to the Lizard API and run doctor again.",
      };
}
/** The project the profile names, among the ones the key reaches: Lizard resolves an id, a slug or a name alike. */
function projectCheck(profile: LizardProfile, projects: readonly LizardProject[]): Diagnostic {
  const project = projects.find(item => [item.id, item.slug, item.name].includes(profile.projectId));
  return project
    ? {
        id: 'lizard-project',
        status: 'ok',
        message: `The key in ${profile.apiKeyFile} reaches the project ${project.id} (${project.name}).`,
        nextStep: 'None.',
      }
    : {
        id: 'lizard-project',
        status: 'blocked',
        message: `The key in ${profile.apiKeyFile} does not reach the project ${profile.projectId}: it reaches ${projects.length === 0 ? 'no project' : fewNames(projects)}.`,
        nextStep:
          'Operator names in `projectId` a project of this key, or gives the key a scope that reaches it; a project Lizard does not show to the key is never used.',
      };
}
/** The region of the profile, among the ones the API offers, and whether it accepts new workloads. */
async function regionChecks(service: LizardService, profile: LizardProfile): Promise<Diagnostic[]> {
  const regions = await service.regions();
  if (!regions.ok)
    return [
      {
        id: 'lizard-region',
        status: 'unverified',
        message: `The regions Lizard offers could not be read${describe(regions.failure)}.`,
        nextStep: 'Run doctor again; the Factory places Sandboxes only in a region the API offers.',
      },
    ];
  const offered = regions.value.find(region => region.id === profile.region);
  if (!offered)
    return [
      {
        id: 'lizard-region',
        status: 'blocked',
        message: `The Lizard API does not offer the region ${profile.region}; it offers ${fewNames(regions.value) || 'none'}.`,
        nextStep: 'Operator names in `region` one of the regions the API offers, for example us-east-1 (the default).',
      },
    ];
  return offered.available
    ? [{ id: 'lizard-region', status: 'ok', message: `The Lizard API offers the region ${profile.region}.`, nextStep: 'None.' }]
    : [
        {
          id: 'lizard-region',
          status: 'blocked',
          message: `The region ${profile.region} exists for Lizard but accepts no new workload.`,
          nextStep: 'Operator names in `region` a region Lizard is accepting workloads in.',
        },
      ];
}
