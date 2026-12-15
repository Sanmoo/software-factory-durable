import type { EnvironmentRef } from '../prepare.js';
import type { BootLaunch, BootMachine, BootMachineView, BootRecord } from '../boot/life.js';
import { bootDiagnosisLimits, bootLabelKey } from '../boot/records.js';
import { bootDeleteSlackSeconds, bootWaits, type BootClock } from '../boot/cessation.js';
import { installationTagKey, workTagKey } from '../lambda/installation.js';
import { ingressHost, type GuestIngress } from '../lambda/ssh-transport.js';
import { guestSshPort, type IngressToken } from '../lambda/transport.js';
import { readApiKey } from '../api-key-file.js';
import { bootRootfs, lizardBootLog } from './chroot.js';
import { describeFailure } from './failure.js';
import { lizardEndedStates, readLizardWorkImage, type LizardWorkImage } from './image.js';
import type { LizardProfile } from './profile.js';
import type { LizardService, LizardServiceFactory, LizardServiceFailure } from './service.js';

/** The template a Sandbox is created from; one restored from a snapshot boots that snapshot's rootfs whatever the template is. */
const lizardTemplate = 'base';

const describe = (failure: LizardServiceFailure) => describeFailure(failure).slice(0, 400);

/**
 * Lizard's own states, as the boot life decides on them: Lizard restores a Sandbox in `starting` and ends it in `deleted` (its deadline, a
 * kill) or `stopped`. Any other state is in between, and an unknown one is never read as a death.
 */
const conditions: Record<string, BootMachineView['condition']> = {
  starting: 'pending',
  running: 'running',
  deleted: 'ended',
  stopped: 'failed',
  error: 'failed',
  failed: 'failed',
};

/**
 * The Lizard ingress: the hostname Lizard publishes the bridge port on, over `wss://`, with the Sandbox's access token in
 * `X-Lizard-Access-Token`. The hostname names the port and the Sandbox, so nothing else has to.
 */
export const lizardIngress: GuestIngress = ({ endpoint }) =>
  ingressHost.test(endpoint) ? { url: `wss://${endpoint}/`, tokenHeader: 'X-Lizard-Access-Token', headers: {} } : null;

/**
 * The machine of a Lizard boot is a Sandbox restored from the Work's snapshot: not persistent, deleted when the boot ends. Each boot is a new
 * Sandbox; none is ever paused and resumed, so no stale disk is reused and no stopped Sandbox keeps costing. There is no terminate hook (a
 * delete does not tell the guest), so no loss marker either.
 *
 * Lizard restores a snapshot only inside its own project and region, so a boot runs where the snapshot was taken and only the profile's size
 * is chosen in it: a snapshot restores at any size.
 *
 * It is reached again with the key read from the record's key FILE at each call.
 */
export const lizardMachine =
  (root: string, factory: LizardServiceFactory) =>
  (record: BootRecord): BootMachine | null => {
    if (!('adapter' in record) || record.adapter !== 'lizard' || !record.sandboxId) return null;
    const { sandboxId, apiKeyFile, projectId } = record;
    let client: LizardService | undefined;
    const service = async () => {
      if (client) return client;
      const apiKey = await readApiKey(root, apiKeyFile);
      return apiKey ? (client = factory({ apiKey, projectId })) : null;
    };
    const ingressToken: IngressToken = {
      // A Lizard access token opens every published port of the Sandbox and is not known to expire early: the host asks for a new one for
      // every connection, so none is kept between them and none is ever written anywhere.
      validMs: 0,
      async issue() {
        const exposed = await (await service())?.exposePort(sandboxId, guestSshPort);
        return exposed?.ok ? exposed.value.token : null;
      },
    };
    return {
      async read() {
        const lizard = await service();
        if (!lizard) return { ok: false, detail: 'the API key file is unreadable' };
        const read = await lizard.sandbox(sandboxId);
        // A direct read that finds no Sandbox means it no longer exists (the project's list may lag; this read does not).
        if (!read.ok)
          return read.failure.kind === 'not-found'
            ? { ok: true, value: { condition: 'ended', state: 'deleted' } }
            : { ok: false, detail: describe(read.failure) };
        const { state, startedAt } = read.value;
        return { ok: true, value: { condition: conditions[state] ?? 'transition', state, ...(startedAt ? { startedAt } : {}) } };
      },
      // A delete Lizard did not accept is the caller's to ask again; one of a Sandbox already gone is done.
      async end() {
        const lizard = await service();
        if (!lizard) throw new Error('LIZARD_API_KEY_UNREADABLE');
        const deleted = await lizard.deleteSandbox(sandboxId);
        if (!deleted.ok && deleted.failure.kind !== 'not-found') throw new Error(`LIZARD_DELETE_FAILED: ${describe(deleted.failure)}`);
      },
      /**
       * The agent's own boot log, which it writes on the VM outside the rootfs: the only place that says whether it came up at all, and one
       * that goes away with the Sandbox. Bounded at the source; the payload it may echo is public material.
       */
      async diagnose() {
        const lizard = await service();
        if (!lizard) return null;
        const read = await lizard.run(sandboxId, ['head', '-c', String(bootDiagnosisLimits.bootLog), lizardBootLog]);
        if (!read.ok || read.value.exitCode !== 0) return null;
        return read.value.stdout ? { bootLog: read.value.stdout } : null;
      },
      ingressToken,
    };
  };

/** A new Sandbox restored from the Work's snapshot, or why Lizard did not give one. */
async function restored(
  root: string,
  image: LizardWorkImage,
  profile: LizardProfile,
  factory: LizardServiceFactory,
  boot: string,
): Promise<{ sandboxId: string; service: LizardService } | { code: string; detail: string; unconfirmed: boolean }> {
  const apiKey = await readApiKey(root, profile.apiKeyFile);
  if (!apiKey) return { code: 'LIZARD_API_KEY_UNREADABLE', detail: `the key file ${profile.apiKeyFile} is unreadable`, unconfirmed: false };
  const service = factory({ apiKey, projectId: profile.projectId });
  const created = await service.createSandbox({
    template: lizardTemplate,
    snapshotId: image.snapshotId,
    size: profile.size,
    region: image.region,
    metadata: { [installationTagKey]: profile.installation, [workTagKey]: image.workId, [bootLabelKey]: boot },
    // Lizard deletes it at its deadline on its own, and it is never paused for being idle (that is Lizard's default, left off).
    deleteAfterSeconds: profile.maxBootSeconds + bootDeleteSlackSeconds,
  });
  if (!created.ok) {
    // An answer that never came does not prove that no Sandbox was created.
    const unconfirmed = created.failure.kind === 'unknown' || created.failure.kind === 'unreachable';
    return { code: unconfirmed ? 'SANDBOX_START_UNCONFIRMED' : 'SANDBOX_START_REFUSED', detail: describe(created.failure), unconfirmed };
  }
  return { sandboxId: created.value.id, service };
}

/** Reads the new Sandbox until it runs; the cause when it will never run, or took longer than a boot waits. */
async function awaitRunning(service: LizardService, sandboxId: string, clock: BootClock): Promise<{ ok: true } | { ok: false; detail: string }> {
  for (const deadline = clock.now() + bootWaits.runningSeconds * 1000; ;) {
    const read = await service.sandbox(sandboxId);
    if (read.ok && conditions[read.value.state] === 'running') return { ok: true };
    if (read.ok && lizardEndedStates.has(read.value.state)) return { ok: false, detail: `the Sandbox is ${read.value.state} before it ran` };
    if (!read.ok && read.failure.kind === 'not-found') return { ok: false, detail: 'the Sandbox no longer exists before it ran' };
    if (clock.now() >= deadline) return { ok: false, detail: `the Sandbox did not run within ${bootWaits.runningSeconds} s` };
    await clock.sleep(bootWaits.intervalSeconds * 1000);
  }
}

/** Deletes the Sandbox of a boot that never became usable, and says whether Lizard confirmed it is gone. */
async function killed(service: LizardService, sandboxId: string): Promise<boolean> {
  const deleted = await service.deleteSandbox(sandboxId).catch(() => null);
  return deleted?.ok === true || deleted?.failure.kind === 'not-found';
}

/**
 * A new Sandbox of a Lizard boot: restored from the Work's snapshot at the profile's size, with the metadata of the Installation, the Work
 * and the boot, a deadline a little past `maxBootSeconds` and no secret of any kind (the session's PUBLIC key travels as the boot payload).
 * The rootfs is then prepared and the agent started in it over the native exec (`chroot.ts`: short calls, in order), the bridge port is
 * published, and the hostname of that port is the endpoint the channel enters.
 *
 * A step the Sandbox refuses ends the boot with its name and the cause, and kills the Sandbox: nothing of it serves.
 */
export async function lizardLaunch(root: string, environment: EnvironmentRef, profile: LizardProfile, factory: LizardServiceFactory, clock: BootClock) {
  const image = await readLizardWorkImage(root, environment);
  if (!image) return null;
  return {
    workId: image.workId,
    maxBootSeconds: profile.maxBootSeconds,
    observationIntervalSeconds: profile.observationIntervalSeconds,
    fields: {
      adapter: 'lizard',
      installation: profile.installation,
      apiKeyFile: profile.apiKeyFile,
      projectId: profile.projectId,
      region: image.region,
      snapshotId: image.snapshotId,
      snapshotName: image.snapshotName,
      size: profile.size,
    },
    codes: { died: 'SANDBOX_FAILED', notRunning: 'SANDBOX_NOT_STARTED' },
    async run({ builder, boot }) {
      const restoredSandbox = await restored(root, image, profile, factory, boot);
      if ('code' in restoredSandbox) return { ok: false, ...restoredSandbox };
      const { sandboxId, service } = restoredSandbox;
      const running = await awaitRunning(service, sandboxId, clock);
      if (!running.ok) return { ok: false, code: 'SANDBOX_NOT_STARTED', detail: running.detail, unconfirmed: !(await killed(service, sandboxId)) };
      // The native exec has no stdin and ends a command at 600 s: every step is one short call, and the agent is detached from the last.
      const booted = await bootRootfs(argv => service.run(sandboxId, argv), { payload: { builder, boot } });
      if (!booted.ok) return { ok: false, code: booted.code, detail: booted.detail, unconfirmed: !(await killed(service, sandboxId)) };
      const exposed = await service.exposePort(sandboxId, guestSshPort);
      if (!exposed.ok)
        return { ok: false, code: 'SANDBOX_PORT_UNPUBLISHED', detail: describe(exposed.failure), unconfirmed: !(await killed(service, sandboxId)) };
      // Only the bridge port is published; its hostname is where the channel enters.
      return { ok: true, fields: { sandboxId }, endpoint: exposed.value.hostname };
    },
  } satisfies BootLaunch & { maxBootSeconds: number; observationIntervalSeconds: number };
}
