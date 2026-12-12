import type { EnvironmentRef } from '../prepare.js';
import type { BootLaunch, BootMachine, BootMachineView, BootRecord } from '../boot/life.js';
import { installationTagKey, workTagKey } from '../lambda/installation.js';
import { ingressHost, type GuestIngress } from '../lambda/ssh-transport.js';
import { guestSshPort, type IngressToken } from '../lambda/transport.js';
import { readDaytonaWorkImage } from './image.js';
import type { DaytonaProfile } from './profile.js';
import type { DaytonaService, DaytonaServiceFactory, DaytonaServiceFailure } from './service.js';
import { readApiKey } from '../api-key-file.js';

/**
 * The machine of a Daytona boot is a Sandbox: not persistent, created from the Work's image in the image's region, deleted when the boot
 * ends. Each boot is a new Sandbox; none is ever stopped and started again, so no stale disk is reused and no stopped Sandbox keeps costing.
 * There is no terminate hook (a delete does not tell the guest), so no loss marker either.
 */
export const bootLabelKey = 'software-factory-boot';
/** Beyond `maxBootSeconds`, before Daytona deletes the Sandbox on its own: a Sandbox orphaned by a dead host costs about one boot at most. */
export const deleteSlackSeconds = 300;
/**
 * How long the host reuses a preview token before asking a new one (the channel renews it 5 min before). A token Daytona refuses earlier is
 * renewed at once; an open connection outlives its token.
 */
const previewTokenMs = 15 * 60_000;

const describe = (failure: DaytonaServiceFailure) => [failure.kind, failure.detail].filter(Boolean).join(': ').slice(0, 400);
/**
 * Daytona's states, as the boot life decides on them; any other state (`creating`, `starting`, `stopping`, ...) is in between. `destroying`
 * is Daytona removing it: a loss unless a stop was asked, with nothing to delete, ended only once Daytona no longer has it.
 */
const conditions: Record<string, BootMachineView['condition']> = {
  started: 'running',
  destroying: 'removing',
  destroyed: 'ended',
  stopped: 'failed',
  error: 'failed',
  build_failed: 'failed',
};

/**
 * The Daytona ingress: the preview URL of the bridge port (its host names the port and the Sandbox), the short preview token of that port in
 * `X-Daytona-Preview-Token`, and the header that skips Daytona's browser warning page. NOT PROVEN against Daytona.
 */
export const daytonaIngress: GuestIngress = ({ endpoint }) =>
  ingressHost.test(endpoint)
    ? { url: `wss://${endpoint}/`, tokenHeader: 'X-Daytona-Preview-Token', headers: { 'X-Daytona-Skip-Preview-Warning': 'true' } }
    : null;

/** The host of a preview URL (`https://<port>-<sandbox>.<proxy domain>`); `null` when it is not an https URL. */
function previewHost(url: string): string | null {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' && parsed.pathname === '/' && !parsed.search ? parsed.host : null;
  } catch {
    return null;
  }
}

/** The Sandbox a Daytona boot record names, reached again with the key read from the record's key FILE at each call. */
export const daytonaMachine =
  (root: string, factory: DaytonaServiceFactory) =>
  (record: BootRecord): BootMachine | null => {
    if (!('adapter' in record) || !record.sandboxId) return null;
    const { sandboxId, apiKeyFile } = record;
    let client: DaytonaService | undefined;
    const service = async () => {
      if (client) return client;
      const apiKey = await readApiKey(root, apiKeyFile);
      return apiKey ? (client = factory({ apiKey })) : null;
    };
    const ingressToken: IngressToken = {
      validMs: previewTokenMs,
      async issue() {
        const link = await (await service())?.previewLink(sandboxId, guestSshPort);
        return link?.ok ? link.value.token : null;
      },
    };
    return {
      async read() {
        const daytona = await service();
        if (!daytona) return { ok: false, detail: 'the API key file is unreadable' };
        const read = await daytona.sandbox(sandboxId);
        // A direct read that finds no Sandbox means it no longer exists (search may lag; this read does not).
        if (!read.ok)
          return read.failure.kind === 'not-found'
            ? { ok: true, value: { condition: 'ended', state: 'destroyed' } }
            : { ok: false, detail: describe(read.failure) };
        // Daytona's creation instant is the start of the boot's Sandbox-seconds (`usage.ts`).
        const { state, createdAt } = read.value;
        return { ok: true, value: { condition: conditions[state] ?? 'transition', state, ...(createdAt ? { startedAt: createdAt } : {}) } };
      },
      async end() {
        await (await service())?.deleteSandbox(sandboxId);
      },
      ingressToken,
    };
  };

/**
 * A new Sandbox of the Work's image, in the image's region, with the profile's size, the labels of the installation, the Work and the boot,
 * the idle timeout off and a total limit of `maxBootSeconds` plus a small slack after which Daytona deletes it. Its environment holds only
 * the boot payload (the session PUBLIC key and the boot's identity): nothing secret is given at creation. `null`: never prepared.
 */
export async function daytonaLaunch(root: string, environment: EnvironmentRef, profile: DaytonaProfile, factory: DaytonaServiceFactory) {
  const image = await readDaytonaWorkImage(root, environment);
  if (!image) return null;
  const size = { cpu: profile.cpu, memoryGiB: profile.memoryGiB, diskGiB: profile.diskGiB };
  return {
    workId: image.workId,
    maxBootSeconds: profile.maxBootSeconds,
    observationIntervalSeconds: profile.observationIntervalSeconds,
    fields: {
      adapter: 'daytona',
      apiKeyFile: profile.apiKeyFile,
      region: image.region,
      installation: profile.installation,
      imageId: image.imageId,
      imageName: image.imageName,
      size,
    },
    codes: { died: 'SANDBOX_FAILED', notRunning: 'SANDBOX_NOT_STARTED' },
    async run({ builder, boot }) {
      const apiKey = await readApiKey(root, profile.apiKeyFile);
      if (!apiKey) return { ok: false, code: 'DAYTONA_API_KEY_UNREADABLE', detail: `the key file ${profile.apiKeyFile} is unreadable`, unconfirmed: false };
      const service = factory({ apiKey });
      const created = await service.createSandbox({
        image: image.imageId,
        region: image.region,
        ...size,
        labels: { [installationTagKey]: profile.installation, [workTagKey]: image.workId, [bootLabelKey]: boot },
        env: { FACTORY_BOOT_PAYLOAD: JSON.stringify({ builder, boot }) },
        deleteAfterSeconds: profile.maxBootSeconds + deleteSlackSeconds,
      });
      if (!created.ok) {
        // An answer that never came does not prove that no Sandbox was created.
        const unconfirmed = created.failure.kind === 'unknown' || created.failure.kind === 'unreachable';
        return { ok: false, code: unconfirmed ? 'SANDBOX_START_UNCONFIRMED' : 'SANDBOX_START_REFUSED', detail: describe(created.failure), unconfirmed };
      }
      const link = await service.previewLink(created.value.id, guestSshPort);
      return { ok: true, fields: { sandboxId: created.value.id }, endpoint: link.ok ? previewHost(link.value.url) : null };
    },
  } satisfies BootLaunch & { maxBootSeconds: number; observationIntervalSeconds: number };
}
