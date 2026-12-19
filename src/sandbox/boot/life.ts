import { randomUUID } from 'node:crypto';
import { appendFile, mkdir, readdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import type { ChannelReport, IndeterminateEffect } from '../../contracts/index.js';
import type { BootRef, Observation } from '../lifecycle.js';
import type { EnvironmentRef } from '../prepare.js';
import type { StartResult } from '../start.js';
import type { StopResult } from '../stop.js';
import { bootReady, bootReadyProgram, clonedHead, cloneProgram, evidenceProgram } from '../lambda/guest-programs.js';
import { collectLambdaArtifacts, restoreLambdaArtifacts, uploadLambdaSeeds } from '../lambda/artifacts.js';
import type { ArtifactSeed } from '../artifact-seeds.js';
import { preserveEvidence } from '../../records/index.js';
import {
  generateSessionKey,
  guestKeepaliveSeconds,
  guestSshPort,
  openChannel,
  type GuestTransport,
  type GuestRefusal,
  type GuestUser,
  type IngressToken,
  type LambdaChannel,
} from '../lambda/transport.js';

import { bootWaits, type BootClock } from './cessation.js';
import { bootDiagnosisLimits, bootRecordFields, bootRecordSchemas, machineIdOf, type BootAdapter, type BootRecord, type BootRecordOf } from './records.js';
export type { BootAdapter, BootRecord, LambdaBootRecord } from './records.js';
export { defaultBootClock, bootWaits, type BootClock } from './cessation.js';

/**
 * v2 ticket 04 (V2-02 Iniciar/Observar/Parar, V2-09, V2-10, V2-22, V2-24, V2-28, V2-34): the life of ONE boot, under every adapter whose
 * guest runs the Factory agent behind the SSH channel (Lambda MicroVMs, Daytona Sandboxes). Start is always a new machine (never the
 * adoption of a survivor), Observe is the service's own answer and Stop is confirmed only by the service. Everything a later process needs
 * is in the boot's record on the host, so nothing depends on the process that started it. What differs per adapter is only its machine
 * (`BootMachine`: create, read, end, ingress) and the fields of its record.
 */

/**
 * What the adapter's service says of the machine of one boot. `condition` is what the boot life decides on: `running`; `pending` (the
 * service is bringing it up and counts it alive); `transition` (anything in between); `ending` (its end is under way); `ended` (it no longer
 * exists); `failed` (it exists but will never run again, so the Factory ends it); `removing` (the service is removing it on its own: it
 * will never run again and the Factory asks nothing, only waits until it no longer exists). `state` is the service's own word.
 */
export type BootMachineView = {
  condition: 'running' | 'pending' | 'transition' | 'ending' | 'ended' | 'failed' | 'removing';
  state: string;
  stateReason?: string;
  /** ISO instants as the service gave them. */ startedAt?: string;
  terminatedAt?: string;
};
/** The machine of one recorded boot, as its adapter reaches it. */
export type BootMachine = {
  read(): Promise<{ ok: true; value: BootMachineView } | { ok: false; detail?: string }>;
  /** Only ASKS the end (idempotent; rejects when the service did not accept it); cessation is what a later `read` says. */
  end(): Promise<void>;
  ingressToken: IngressToken;
  /**
   * What the adapter can still read of a boot whose channel never opened, over its own native exec (the Lizard agent's boot log on the
   * VM); absent when it has nothing to read. A deleted machine takes it away, so it is read BEFORE the end. Bounded text only.
   */
  diagnose?(): Promise<{ bootLog?: string } | null>;
};

/**
 * What the host read of a channel that never opened, gathered while the machine still exists: the ingress' own answer to the last contact
 * (its HTTP status when it gave one, and its text) and a bounded beginning of the agent's boot log. Nothing secret of the Factory travels
 * into a guest, so nothing of it can appear here.
 */
export type BootDiagnosis = { at: string; ingress?: { status?: number; detail?: string }; bootLog?: string };

/**
 * How the adapter starts the machine of a new boot: its own fields of the record, the codes of a machine that never runs, and the run
 * itself with the boot's public payload (never a secret). A run whose answer could not be read is `unconfirmed`: a machine may exist.
 */
export type BootLaunch = {
  workId: string;
  fields: object;
  codes: { died: string; notRunning: string };
  run(payload: {
    builder: string;
    boot: BootRef;
  }): Promise<{ ok: true; fields: object; endpoint: string | null } | { ok: false; code: string; detail: string; unconfirmed: boolean }>;
};

/**
 * v2 ticket 10 (V2-15): the wait between two observations of a boot's environment. It resolves when the interval elapsed OR `signal`
 * aborted. Separate from the boot clock because it runs for the whole life of a boot, beside its calls: tests move it by hand.
 */
export type ObservationTimer = (milliseconds: number, signal: AbortSignal) => Promise<void>;
export const defaultObservationTimer: ObservationTimer = (milliseconds, signal) =>
  new Promise<void>(resolve => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    // Never keeps the process alive: a watch is not work.
    const timer = setTimeout(done, milliseconds);
    timer.unref();
    signal.addEventListener('abort', done, { once: true });
  });

export type BootDependencies = {
  root: string;
  /** Whose boots these are: where their records are. */ adapter: BootAdapter;
  /** The machine a record names; `null` when it names none (the run was never answered). */ machine: (record: BootRecord) => BootMachine | null;
  transport: GuestTransport;
  clock: BootClock;
  /** v2 ticket 10: how the watch of a boot's environment waits between observations (default: a real, unreferenced timer). */
  observationTimer?: ObservationTimer;
};
export type BootStartResult = StartResult;

/** Why a boot began and why it ended (V2-10). A boot whose start did not complete ends with `end` and the failure code. */
export type BootBeginReason = 'start' | 'planned-swap';
export type BootEndReason = 'planned-swap' | 'loss' | 'end';

const instant = z.string().min(1);
const bootRef = bootRecordFields.boot;
const currentSchema = z.strictObject({ version: z.literal(1), environment: z.string(), boot: bootRef });

const workDirectory = async (root: string, environment: string, adapter: BootAdapter) => join(await realpath(root), adapter, 'works', environment);
const bootDirectory = async (root: string, environment: string, boot: string, adapter: BootAdapter) =>
  join(await workDirectory(root, environment, adapter), 'boots', boot);
const identityName = 'session_ed25519';
const missing = (error: unknown) => error instanceof Error && 'code' in error && error.code === 'ENOENT';

async function writeJson(path: string, value: unknown) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  await writeFile(temporary, JSON.stringify(value), { mode: 0o600, flag: 'wx' });
  await rename(temporary, path);
}
async function readJson<T>(path: string, schema: z.ZodType<T>): Promise<T | null> {
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    if (missing(error)) return null;
    throw error;
  }
  return schema.parse(JSON.parse(text));
}
const saveRecord = async (root: string, adapter: BootAdapter, record: BootRecord) =>
  writeJson(join(await bootDirectory(root, record.environment, record.boot, adapter), 'boot.json'), record);

/** The record of one boot; `null` when this installation has none under that reference. An unreadable record throws (never guessed). */
export async function readBoot<A extends BootAdapter>(root: string, environment: EnvironmentRef, boot: BootRef, adapter: A): Promise<BootRecordOf[A] | null> {
  if (!/^env-[a-f0-9]{64}$/.test(environment) || !bootRef.safeParse(boot).success) return null;
  return readJson(
    join(await bootDirectory(root, environment, boot, adapter), 'boot.json'),
    bootRecordSchemas[adapter] as unknown as z.ZodType<BootRecordOf[A]>,
  );
}
/** The latest boot of the environment (the one an observation without an explicit boot means); `null` when it never booted. */
export async function currentBoot(root: string, environment: EnvironmentRef, adapter: BootAdapter): Promise<BootRef | null> {
  if (!/^env-[a-f0-9]{64}$/.test(environment)) return null;
  return ((await readJson(join(await workDirectory(root, environment, adapter), 'current.json'), currentSchema))?.boot ?? null) as BootRef | null;
}
/** Every boot recorded for the environment, oldest first: identity, reasons, size, start and end (V2-10; consumption is ticket 14). */
export async function listBoots<A extends BootAdapter>(root: string, environment: EnvironmentRef, adapter: A): Promise<BootRecordOf[A][]> {
  let names: string[];
  try {
    names = await readdir(join(await workDirectory(root, environment, adapter), 'boots'));
  } catch (error) {
    if (missing(error)) return [];
    throw error;
  }
  const records = await Promise.all(names.map(name => readBoot(root, environment, name as BootRef, adapter)));
  return records
    .filter((record): record is Awaited<typeof record> & BootRecord => record !== null)
    .sort((left, right) => left.begin.requestedAt.localeCompare(right.begin.requestedAt));
}

/** Ticket 15: every environment the adapter has host records for in this installation (an image record or boots). */
export async function listBootEnvironments(root: string, adapter: BootAdapter): Promise<EnvironmentRef[]> {
  let names: string[];
  try {
    names = await readdir(join(await realpath(root), adapter, 'works'));
  } catch (error) {
    if (missing(error)) return [];
    throw error;
  }
  return names.filter(name => /^env-[a-f0-9]{64}$/.test(name)).sort() as EnvironmentRef[];
}

const iso = (clock: BootClock) => new Date(clock.now()).toISOString();

/** Seconds between two instants of the SERVICE; `null` when either is missing or they do not form an interval (never a guess, never zero). */
export function serviceSeconds(startedAt: string | undefined, terminatedAt: string | undefined): number | null {
  if (!startedAt || !terminatedAt) return null;
  const milliseconds = Date.parse(terminatedAt) - Date.parse(startedAt);
  return Number.isFinite(milliseconds) && milliseconds >= 0 ? milliseconds / 1000 : null;
}
/**
 * Asks the end of a machine and confirms it ONLY when a later read says it no longer exists. Not seen within the wait: NOT confirmed. An end
 * the service refused is asked again at each read of the wait.
 */
async function endAndConfirm(machine: BootMachine, clock: BootClock, ask = true): Promise<{ confirmed: true; view: BootMachineView } | { confirmed: false }> {
  let asked = !ask;
  const deadline = clock.now() + bootWaits.cessationSeconds * 1000;
  for (;;) {
    if (!asked)
      asked = await machine.end().then(
        () => true,
        () => false,
      );
    const read = await machine.read();
    if (read.ok && read.value.condition === 'ended') return { confirmed: true, view: read.value };
    if (clock.now() >= deadline) return { confirmed: false };
    await clock.sleep(bootWaits.intervalSeconds * 1000);
  }
}

/** The ingress' own answer to a contact, in the shape the record keeps: the status it gave, when it gave one, and its text. */
function ingressAnswer(contact: GuestRefusal | { status: 'lost'; detail?: string }): BootDiagnosis['ingress'] {
  const status = 'code' in contact ? contact.httpStatus : undefined;
  const detail = contact.detail?.slice(0, bootDiagnosisLimits.ingressDetail);
  if (status === undefined && detail === undefined) return undefined;
  return { ...(status === undefined ? {} : { status }), ...(detail === undefined ? {} : { detail }) };
}

/** What the adapter can still read of the machine; `null` when it offers nothing and when its own read fails. */
async function readableDiagnosis(machine: BootMachine): Promise<{ bootLog?: string } | null> {
  if (!machine.diagnose) return null;
  try {
    return await machine.diagnose();
  } catch {
    return null;
  }
}

/**
 * What a channel that never opened leaves behind: the ingress' own answer to the last contact and whatever the adapter can still read of
 * the machine. The adapter reads first, because the boot ends the machine right after this and a deleted machine has no log to give.
 */
async function channelDiagnosis(clock: BootClock, machine: BootMachine, contact: GuestRefusal | { status: 'lost'; detail?: string }): Promise<BootDiagnosis> {
  const observed = await readableDiagnosis(machine);
  const ingress = ingressAnswer(contact);
  const bootLog = observed?.bootLog?.slice(0, bootDiagnosisLimits.bootLog);
  return {
    at: iso(clock),
    ...(ingress === undefined ? {} : { ingress }),
    ...(bootLog === undefined ? {} : { bootLog }),
  };
}

function ended<R extends BootRecord>(record: R, reason: BootEndReason, clock: BootClock, microvm?: BootMachineView, code?: string): R {
  const last = record.evidence.collected.at(-1);
  // What the host did not read before a death no longer exists anywhere: there are no runtime logs without an execution role (V2-34).
  const lost =
    reason === 'loss' && record.evidence.lost === null
      ? `The boot ended before a final collection: guest evidence after ${last ? `the collection of ${last.at}` : 'its start'} is lost.`
      : record.evidence.lost;
  const startedAt = record.startedAt ?? microvm?.startedAt;
  const seconds = serviceSeconds(startedAt, microvm?.terminatedAt);
  return {
    ...record,
    phase: 'ended',
    evidence: { ...record.evidence, lost },
    // Decision 2c: what was not collected before a death is declared lost, never reconstructed.
    ...(record.artifacts
      ? {}
      : { artifacts: { status: 'lost' as const, at: iso(clock), code: reason === 'loss' ? 'BOOT_LOST_BEFORE_COLLECTION' : 'NOT_COLLECTED' } }),
    ...(startedAt ? { startedAt } : {}),
    end: {
      reason,
      at: iso(clock),
      ...(microvm?.terminatedAt ? { terminatedAt: microvm.terminatedAt } : {}),
      ...(microvm?.stateReason ? { stateReason: microvm.stateReason } : {}),
      ...(code ? { code } : {}),
      ...(seconds === null ? {} : { seconds }),
    },
  } as R;
}

const evidenceLimit = 512 * 1024;
/** Reads the guest's boot logs over the channel into the boot's private directory. `false`: nothing was collected this time. */
async function collectEvidence(dependencies: BootDependencies, record: BootRecord, channel: LambdaChannel, label: string): Promise<BootRecord | null> {
  const result = await channel.exec(evidenceProgram());
  if (result.status !== 'exited' || result.exitCode !== 0) return null;
  const directory = join(await bootDirectory(dependencies.root, record.environment, record.boot, dependencies.adapter), 'evidence');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const text = Buffer.from(result.stdout, 'utf8').subarray(0, evidenceLimit);
  await writeFile(join(directory, `${label}.log`), text, { mode: 0o600 });
  return {
    ...record,
    evidence: {
      ...record.evidence,
      collected: [...record.evidence.collected.filter(entry => entry.label !== label), { label, at: iso(dependencies.clock), bytes: text.byteLength }],
    },
  };
}

/**
 * Decision 2c: the `/artifacts` evidence trees of a living boot, staged into the protected Records area of its Work. One collection per
 * stop; a boot that already has a preserved collection keeps it when a repeated stop finds nothing more.
 */
async function collectArtifacts(dependencies: BootDependencies, record: BootRecord, channel: LambdaChannel): Promise<NonNullable<BootRecord['artifacts']>> {
  const at = iso(dependencies.clock);
  const earlier = record.artifacts?.status === 'preserved' ? record.artifacts : null;
  // An empty or missing tree leaves no empty Records entry behind: the stage refuses and the incomplete directory is removed.
  const preserved = await preserveEvidence({
    root: dependencies.root,
    workId: record.workId,
    label: `${record.environment}/${record.boot}`,
    stage: async destination => {
      const collected = await collectLambdaArtifacts(channel, destination);
      if (collected.status === 'failure') throw new Error(collected.code);
      if (collected.status === 'absent' || collected.files === 0) throw new Error('EVIDENCE_ABSENT');
    },
  }).catch(() => ({ status: 'failed' as const, code: 'EVIDENCE_PRESERVATION_FAILED' }));
  if (preserved.status !== 'preserved')
    return earlier ?? (preserved.code === 'EVIDENCE_ABSENT' ? { status: 'absent', at } : { status: 'lost', at, code: preserved.code });
  return { status: 'preserved', at, reference: preserved.reference };
}

/**
 * v2 ticket 08 (Operator decision 3D): where the `spec/` and `instructions/` of a new boot come from. Walking the earlier boots of the
 * environment from the newest: the first one that collected (`preserved`) is the source; one whose guest had no artifacts (`absent`) ends
 * the search with nothing to send; one that ended before its collection is `lost` (what it wrote is gone) and the search goes on to what
 * the host still holds. A boot that never became active (no clone) never had a Builder and is skipped. Null: no earlier boot at all.
 */
export async function previousBootArtifacts(
  root: string,
  environment: EnvironmentRef,
  boot: BootRef,
  adapter: BootAdapter,
): Promise<{ from: BootRef | null; source: string | null; lost: BootRef[] } | null> {
  const earlier = (await listBoots(root, environment, adapter)).filter(record => record.boot !== boot && record.checkout).reverse();
  if (!earlier.length) return null;
  const lost: BootRef[] = [];
  for (const record of earlier) {
    if (record.artifacts?.status === 'preserved') {
      const { workId, id } = record.artifacts.reference;
      if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(workId) || !/^[a-f0-9-]{36}$/.test(id)) {
        lost.push(record.boot as BootRef);
        continue;
      }
      return { from: record.boot as BootRef, source: join(root, workId, 'evidence', id, 'files'), lost };
    }
    if (record.artifacts?.status === 'absent') return { from: null, source: null, lost };
    lost.push(record.boot as BootRef);
  }
  return { from: null, source: null, lost };
}

export type BootCheckout = {
  repository: string;
  commit: string;
  branch?: string;
  /** The Builder's reduced Git credential, in memory only: delivered to the clone as process environment over the channel (V2-24). */
  credential: { readonly token: string };
};

/** The clone program of a checkout; `null` when the checkout is not a valid one. */
function checkoutClone(checkout: BootCheckout, remoteUrl: (scope: { repository: string }) => string) {
  const clone = cloneProgram({
    remote: remoteUrl({ repository: checkout.repository }),
    commit: checkout.commit,
    token: checkout.credential.token,
    ...(checkout.branch === undefined ? {} : { branch: checkout.branch }),
  });
  return clone && /^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/.test(checkout.repository) ? clone : null;
}

/**
 * Iniciar: the adapter runs a new machine of the Work's image (`launch`), then the channel (session key delivered in the run payload, host
 * key pinned at first contact), then the clone of the starting commit from `origin` in the guest. Success only with all three. Any failure
 * after a machine exists ends it; an end the service does not confirm is `indeterminate`, never a plain failure. `launch` is `null` when
 * the Work's image was never prepared.
 */
export async function startBoot(
  dependencies: BootDependencies,
  {
    environment,
    launch: prepareLaunch,
    checkout,
    reason = 'start',
    remoteUrl,
    seeds = [],
  }: {
    environment: EnvironmentRef;
    launch: () => Promise<(BootLaunch & { maxBootSeconds: number; observationIntervalSeconds: number }) | null>;
    checkout?: BootCheckout;
    reason?: BootBeginReason;
    remoteUrl: (scope: { repository: string }) => string;
    /** v2 ticket 06: Factory material written into the guest of this boot (a boot starts empty, so it is sent at every start). */ seeds?: readonly ArtifactSeed[];
  },
): Promise<BootStartResult> {
  const { root, clock, transport, adapter } = dependencies;
  if (!/^env-[a-f0-9]{64}$/.test(environment)) return { status: 'failure', code: 'ENVIRONMENT_REF_INVALID' };
  const launch = await prepareLaunch();
  if (!launch) return { status: 'failure', code: 'ENVIRONMENT_NOT_PREPARED' };
  if (!checkout) return { status: 'failure', code: 'CHECKOUT_REQUIRED' };
  const clone = checkoutClone(checkout, remoteUrl);
  if (!clone) return { status: 'failure', code: 'CHECKOUT_INVALID' };
  // Never adopt a survivor: a previous boot that the service does not report ended must be stopped first, not reused.
  const previous = await currentBoot(root, environment, adapter);
  if (previous) {
    const observed = await observeBoot(dependencies, { environment, boot: previous });
    if (!observed.cessationConfirmed) return { status: 'failure', code: 'PREVIOUS_BOOT_NOT_CEASED', boot: previous };
  }
  const boot = `boot-${randomUUID()}` as BootRef;
  const directory = await bootDirectory(root, environment, boot, adapter);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const key = generateSessionKey();
  const identityFile = join(directory, identityName);
  await writeFile(identityFile, key.privateKey, { mode: 0o600, flag: 'wx' });
  let record = {
    version: 1,
    boot,
    environment,
    workId: launch.workId,
    ...launch.fields,
    maxBootSeconds: launch.maxBootSeconds,
    observationIntervalSeconds: launch.observationIntervalSeconds,
    begin: { reason, requestedAt: iso(clock) },
    phase: 'requested',
    evidence: { collected: [], lost: null },
  } as unknown as BootRecord;
  const save = async (next: BootRecord) => {
    record = next;
    await saveRecord(root, adapter, record);
  };
  await save(record);
  await writeJson(join(await workDirectory(root, environment, adapter), 'current.json'), { version: 1, environment, boot });

  // The payload is public material only: the session PUBLIC key the guest authorizes for `builder`, and the boot's identity.
  const run = await launch.run({ builder: key.publicKey, boot });
  if (!run.ok) {
    await rm(identityFile, { force: true });
    // An unreadable answer does not prove that no machine was created: the record stays open for the inventory.
    if (run.unconfirmed) return { status: 'indeterminate', code: run.code, boot, detail: run.detail };
    await save(ended(record, 'end', clock, undefined, run.code));
    return { status: 'failure', code: run.code, boot, detail: run.detail };
  }
  await save({ ...record, phase: 'running', ...run.fields, ...(run.endpoint ? { endpoint: run.endpoint } : {}) } as BootRecord);
  const machine = dependencies.machine(record)!;
  let channel: LambdaChannel | null = null;
  const fail = async (code: string, detail?: string, diagnosis?: BootDiagnosis): Promise<StartResult> => {
    // Written first: a machine that is ended takes its own answer with it.
    if (diagnosis) await save({ ...record, diagnosis });
    if (channel) await save((await collectEvidence(dependencies, record, channel, 'start-failure').catch(() => null)) ?? record);
    channel?.close();
    await rm(identityFile, { force: true });
    const cessation = await endAndConfirm(machine, clock);
    if (!cessation.confirmed) {
      await save({ ...record, phase: 'ending', stop: { reason: 'end', requestedAt: iso(clock), detail: code } });
      return { status: 'indeterminate', code: 'CESSATION_NOT_CONFIRMED', boot, detail: [code, detail].filter(Boolean).join(': ') };
    }
    await save(ended(record, 'end', clock, cessation.view, code));
    return { status: 'failure', code, boot, ...(detail ? { detail } : {}) };
  };
  const endpoint = run.endpoint;
  if (!endpoint) return fail('CHANNEL_ENDPOINT_UNKNOWN');

  const interval = bootWaits.intervalSeconds * 1000;
  for (const deadline = clock.now() + bootWaits.runningSeconds * 1000; ;) {
    const read = await machine.read();
    if (read.ok && read.value.condition === 'running') {
      await save({ ...record, ...(read.value.startedAt ? { startedAt: read.value.startedAt } : {}) });
      break;
    }
    // A machine whose start failed goes straight to its end (or stops) without ever running.
    if (read.ok && ['ending', 'ended', 'failed', 'removing'].includes(read.value.condition)) return fail(launch.codes.died, read.value.stateReason);
    if (clock.now() >= deadline) return fail(launch.codes.notRunning, read.ok ? read.value.state : read.detail);
    await clock.sleep(interval);
  }

  // First contact: the guest generated its host key in this boot; the host pins what the token-authenticated tunnel shows.
  let hostKey: string | null = null;
  for (const deadline = clock.now() + bootWaits.channelSeconds * 1000; hostKey === null;) {
    const token = await machine.ingressToken.issue();
    if (token === null) return fail('CHANNEL_TOKEN_REFUSED');
    const contact = await transport.readHostKey({
      endpoint,
      port: guestSshPort,
      token,
      user: 'builder',
      identityFile,
      keepaliveSeconds: guestKeepaliveSeconds,
    });
    if (contact.status === 'read') {
      hostKey = contact.hostKey;
      break;
    }
    // `sshd` is born in the agent's boot at the run hook, a few seconds after the MicroVM runs: nothing answering yet is expected.
    if (contact.status === 'refused' && contact.code !== 'UNREACHABLE') return fail(`CHANNEL_${contact.code}`, contact.detail);
    if (clock.now() >= deadline) return fail('CHANNEL_UNREACHABLE', contact.detail, await channelDiagnosis(clock, machine, contact));
    await clock.sleep(interval);
  }
  if (hostKey === null || !bootRecordFields.hostKey.safeParse(hostKey).success) return fail('CHANNEL_HOST_KEY_UNREADABLE');
  await save({ ...record, hostKey });
  channel = openChannel({ ingressToken: machine.ingressToken, transport, endpoint, identityFile, hostKey, now: clock.now });
  const channelCode = (result: Exclude<Awaited<ReturnType<LambdaChannel['exec']>>, { status: 'exited' }>) =>
    result.status === 'refused' ? `CHANNEL_${result.code}` : result.status === 'lost' ? 'CHANNEL_LOST' : 'CHANNEL_CLOSED';

  // Nothing comes from the snapshot: `dockerd` starts in this boot, before any work.
  const ready = await channel.exec(bootReadyProgram());
  if (ready.status !== 'exited') return fail(channelCode(ready), 'detail' in ready ? ready.detail : undefined);
  if (ready.exitCode !== 0 || !bootReady(ready.stdout)) return fail('GUEST_START_INCOMPLETE');

  const cloned = await channel.exec(clone);
  if (cloned.status !== 'exited') return fail(channelCode(cloned), 'detail' in cloned ? cloned.detail : undefined);
  const scrub = (text: string) => text.split(checkout.credential.token).join('[credential]').replace(/\s+/g, ' ').trim().slice(0, 400);
  if (cloned.exitCode !== 0) return fail('CLONE_FAILED', scrub(cloned.stderr) || `git exited ${cloned.exitCode}`);
  // Guest-attested (V2-26): it tells the host the boot is usable, it authorizes nothing.
  if (clonedHead(cloned.stdout) !== checkout.commit) return fail('STARTING_COMMIT_MISMATCH');
  // v2 ticket 06: the skill pack is Factory material of the release; nothing of an earlier boot exists, so it is written now.
  const seeded = await uploadLambdaSeeds(channel, seeds).catch(() => ({ status: 'failure' as const, code: 'ARTIFACT_SEED_UNAVAILABLE' }));
  if (seeded.status !== 'success') return fail('ARTIFACT_SEED_UPLOAD_FAILED', seeded.code);
  // v2 ticket 08 (decision 3D): only `spec/` and `instructions/` of the latest collection come back; a failed re-send never starts a
  // boot that would silently miss them.
  const previous3d = await previousBootArtifacts(root, environment, boot, adapter).catch(() => 'unreadable' as const);
  if (previous3d === 'unreadable') return fail('ARTIFACT_RESTORE_FAILED', 'ARTIFACT_RESTORE_RECORDS_UNREADABLE');
  let artifacts: { restored: string[]; from: BootRef | null; lost: BootRef[] } | null = null;
  if (previous3d) {
    const restored = previous3d.source
      ? await restoreLambdaArtifacts(channel, previous3d.source).catch(() => ({ status: 'failure' as const, code: 'ARTIFACT_RESTORE_UNAVAILABLE' }))
      : { status: 'restored' as const, versions: [], files: 0 };
    if (restored.status !== 'restored') return fail('ARTIFACT_RESTORE_FAILED', restored.code);
    artifacts = { restored: restored.versions, from: restored.versions.length ? previous3d.from : null, lost: previous3d.lost };
  }
  await save((await collectEvidence(dependencies, record, channel, 'start').catch(() => null)) ?? record);
  await save({
    ...record,
    ...(artifacts ? { restored: artifacts } : {}),
    phase: 'active',
    checkout: { repository: checkout.repository, commit: checkout.commit, ...(checkout.branch === undefined ? {} : { branch: checkout.branch }) },
  });
  return { status: 'success', boot, seeds: seeded.seeds, ...(artifacts ? { artifacts } : {}) };
}

export type BootObservation = Observation & {
  /** What the service said about the machine in this observation (absent: the service was not, or could not be, read). */
  lifecycle?: { state: string; stateReason?: string; startedAt?: string; terminatedAt?: string };
};

/**
 * Observar: the condition is the service's, read with the boot's record by ANY process. A machine found ended that no stop was asked for
 * is recorded as a loss, with its uncollected evidence declared lost; one found `failed` (it will never run again) is a loss too, and is
 * ended and confirmed before the observation says so. An unreadable or in-between answer is `indeterminate`: cessation is never inferred.
 */
export async function observeBoot(
  dependencies: BootDependencies,
  { environment, boot }: { environment: EnvironmentRef; boot?: BootRef },
): Promise<BootObservation> {
  const { root, adapter } = dependencies;
  const reference = boot ?? (await currentBoot(root, environment, adapter));
  const correlated = boot === undefined ? { boot: reference } : {};
  if (!reference) return { condition: 'not-booted', cessationConfirmed: true, consumption: 'unavailable', boot: null };
  const record = await readBoot(root, environment, reference, adapter);
  if (!record) return { condition: 'indeterminate', cessationConfirmed: false, consumption: 'unavailable', ...correlated };
  const stopped = (lifecycle?: BootObservation['lifecycle']): BootObservation => ({
    condition: 'stopped',
    cessationConfirmed: true,
    consumption: 'unavailable',
    ...correlated,
    ...(lifecycle ? { lifecycle } : {}),
  });
  if (record.phase === 'ended')
    return stopped(
      record.end?.terminatedAt
        ? {
            state: 'TERMINATED',
            terminatedAt: record.end.terminatedAt,
            ...(record.end.stateReason ? { stateReason: record.end.stateReason } : {}),
            ...(record.startedAt ? { startedAt: record.startedAt } : {}),
          }
        : undefined,
    );
  // The run was never answered for this record: whether a machine exists is unknown to the host until the account inventory.
  const machine = dependencies.machine(record);
  if (!machine) return { condition: 'indeterminate', cessationConfirmed: false, consumption: 'unavailable', ...correlated };
  const read = await machine.read();
  if (!read.ok) return { condition: 'indeterminate', cessationConfirmed: false, consumption: 'unavailable', ...correlated };
  const { condition, state, stateReason, startedAt, terminatedAt } = read.value;
  const lifecycle = { state, ...(stateReason ? { stateReason } : {}), ...(startedAt ? { startedAt } : {}), ...(terminatedAt ? { terminatedAt } : {}) };
  const indeterminate: BootObservation = { condition: 'indeterminate', cessationConfirmed: false, consumption: 'unavailable', ...correlated, lifecycle };
  if (['ended', 'failed', 'removing'].includes(condition))
    return (await endUnasked(dependencies, record, machine, read.value)) ? stopped(lifecycle) : indeterminate;
  if (condition === 'running' || condition === 'pending')
    return { condition: 'active', cessationConfirmed: false, consumption: 'unavailable', ...correlated, lifecycle };
  return indeterminate;
}

/**
 * The record of a machine found ended, `failed` or `removing` (it will never run again), whatever stop was or was not asked: without one it
 * is a loss. A `failed` machine is ended first, a `removing` one only awaited; `false`: its end was not confirmed and nothing is recorded as
 * ended.
 */
async function endUnasked(dependencies: BootDependencies, record: BootRecord, machine: BootMachine, view: BootMachineView): Promise<boolean> {
  const { root, clock } = dependencies;
  await rm(join(await bootDirectory(root, record.environment, record.boot, dependencies.adapter), identityName), { force: true });
  let last = view;
  let ending = record;
  if (view.condition === 'failed' || view.condition === 'removing') {
    ending = { ...record, phase: 'ending', stop: record.stop ?? { reason: 'loss', requestedAt: iso(clock) } };
    await saveRecord(root, dependencies.adapter, ending);
    const cessation = await endAndConfirm(machine, clock, view.condition === 'failed');
    if (!cessation.confirmed) return false;
    last = cessation.view;
  }
  await saveRecord(root, dependencies.adapter, ended(ending, ending.stop?.reason ?? 'loss', clock, last));
  return true;
}

/**
 * Ticket 15: ends the record of a start whose RunMicrovm was never answered (`requested`, no MicroVM id), once the inventory of the
 * installation accounted for every MicroVM that start could have left. Nothing else may close such a record: the host alone cannot
 * tell whether a MicroVM exists. A record that has an id, or already ended, is left as it is.
 */
export async function closeUnansweredStart(
  dependencies: Pick<BootDependencies, 'root' | 'clock'>,
  { environment, boot }: { environment: EnvironmentRef; boot: BootRef },
  adapter: BootAdapter,
  /** The adapter's code of a start whose answer never came. */ code: string,
): Promise<boolean> {
  const record = await readBoot(dependencies.root, environment, boot, adapter);
  if (!record || record.phase !== 'requested' || machineIdOf(adapter, record)) return false;
  await rm(join(await bootDirectory(dependencies.root, environment, boot, adapter), identityName), { force: true });
  await saveRecord(dependencies.root, adapter, ended(record, 'end', dependencies.clock, undefined, code));
  return true;
}

/** One unanswered start: a boot record whose start was asked (`requested`) and never received a machine id. */
export type UnansweredStart = { environment: string; boot: string; workId: string };
/** The fields of a boot record the shared unanswered-start rule reads. */
export type UnansweredStartFields = Pick<BootRecord, 'phase' | 'environment' | 'boot' | 'workId'>;
/** The adapter's unanswered starts, optionally only the ones of the given Works. */
export function unansweredStarts<A extends BootAdapter>(adapter: A, records: readonly UnansweredStartFields[], workIds?: readonly string[]): UnansweredStart[] {
  return records
    .filter(record => record.phase === 'requested' && !machineIdOf(adapter, record as BootRecord) && (!workIds || workIds.includes(record.workId)))
    .map(record => ({ environment: record.environment, boot: record.boot, workId: record.workId }));
}
/**
 * What could still be an Unconfirmed start in an inventory: `running` are the Installation's resources no open boot record holds
 * still running, and `unverifiable` the ones the inventory could not attribute (or read directly). Another Work's live boot holds its
 * own resource, which is accounted for and never one of these.
 */
export type InventoryAbsenceFacts = { running: number; unverifiable: number };
/**
 * The decision both the controller-start reconciliation and the periodic probe take to close unanswered starts: only when the
 * inventory found nothing of the Installation running unaccounted and nothing unverifiable.
 */
export const inventoryProvesAbsence = ({ running, unverifiable }: InventoryAbsenceFacts) => running === 0 && unverifiable === 0;
/**
 * Closes the adapter's unanswered starts ONLY when the inventory proved the Sandbox absent (`inventoryProvesAbsence`); nothing is closed
 * otherwise. Both the controller-start reconciliation and the periodic probe call this same decision; the probe may limit it to one
 * Work's starts. The returned entries say which records were closed.
 */
export async function closeUnansweredStarts<A extends BootAdapter>(
  dependencies: Pick<BootDependencies, 'root' | 'clock'>,
  records: readonly BootRecordOf[A][],
  adapter: A,
  /** The adapter's code of a start whose answer never came. */ code: string,
  facts: InventoryAbsenceFacts,
  workIds?: readonly string[],
): Promise<(UnansweredStart & { closed: boolean })[]> {
  const proven = inventoryProvesAbsence(facts);
  const result: (UnansweredStart & { closed: boolean })[] = [];
  for (const start of unansweredStarts(adapter, records, workIds)) {
    const closed =
      proven &&
      (await closeUnansweredStart(dependencies, { environment: start.environment as EnvironmentRef, boot: start.boot as BootRef }, adapter, code).catch(
        // A record that could not be closed stays open: the failure is never claimed as closed and the next reconciliation or
        // probe reads the record again, so nothing is released from an unproven record.
        () => false,
      ));
    result.push({ ...start, closed });
  }
  return result;
}

/** The probe answer after the shared decision: closes the requested Works' unanswered starts when the facts prove absence. */
export async function probeUnansweredStarts<A extends BootAdapter>(
  dependencies: Pick<BootDependencies, 'root' | 'clock'>,
  records: readonly BootRecordOf[A][],
  adapter: A,
  code: string,
  facts: InventoryAbsenceFacts,
  workIds: readonly string[],
  at: string,
): Promise<RuntimeProbeResult> {
  const closed = await closeUnansweredStarts(dependencies, records, adapter, code, facts, workIds);
  return {
    status: 'probed',
    at,
    proven: inventoryProvesAbsence(facts),
    closed: closed.filter(item => item.closed).map(({ environment, boot, workId }) => ({ environment, boot, workId })),
  };
}
/** The boot-record entries of a reconciliation round from the closure decision's outcomes. */
export const unansweredStartOutcomes = (starts: readonly (UnansweredStart & { closed: boolean })[]) =>
  starts.map(({ environment, boot, workId, closed }) => ({ environment, boot, workId, action: closed ? ('closed' as const) : ('left-open' as const) }));

/** The probe mode answer of the reconciliation port: whether the inventory proved nothing running unaccounted and nothing unverifiable,
 * and the unanswered starts of the requested Works it closed. */
export type RuntimeProbeResult = {
  status: 'probed';
  at: string;
  proven: boolean;
  closed: UnansweredStart[];
};
/** What the reconciliation port answers in probe mode for one adapter: the inventory's proof, or why it could not answer. */
export type RuntimeProbe = RuntimeProbeResult | { status: 'unavailable'; code: string; detail: string } | { status: 'not-applicable' };

/**
 * The record of a stop without a channel: no final guest evidence. A stop asked again after one that collected keeps the evidence as that
 * stop left it.
 */
function uncollected(record: BootRecord, clock: BootClock): BootRecord {
  if (record.evidence.collected.some(item => item.label === 'stop')) return record;
  return {
    ...record,
    artifacts: record.artifacts ?? { status: 'lost', at: iso(clock), code: 'CHANNEL_UNAVAILABLE' },
    evidence: {
      ...record.evidence,
      lost: record.evidence.lost ?? 'The channel was never established or access was already withdrawn: no final guest evidence was collected.',
    },
  };
}

const stopReason = (reason: string): BootEndReason => (reason === 'planned-swap' || reason === 'loss' ? reason : 'end');

/**
 * Parar: collects the guest evidence over the channel, withdraws access (the session key is deleted; no token expiry is awaited), asks
 * the end of the machine and confirms cessation ONLY when the service reports it ended. Nothing of the disk is kept. `reason` is
 * `planned-swap`, `loss` or anything else for the end of the boot's use.
 */
export async function stopBoot(
  dependencies: BootDependencies,
  { environment, boot, reason }: { environment: EnvironmentRef; boot: BootRef; reason: string },
): Promise<StopResult> {
  const { root, clock, adapter } = dependencies;
  let record: BootRecord | null = await readBoot(root, environment, boot, adapter);
  if (!record) return { status: 'failure', code: 'BOOT_NOT_FOUND', cessationConfirmed: false };
  const confirmed: StopResult = { status: 'success', cessationConfirmed: true, termination: 'forced', guestFinalization: 'unavailable' };
  if (record.phase === 'ended') return confirmed;
  const { endpoint } = record;
  const machine = dependencies.machine(record);
  if (!machine || !endpoint) return { status: 'indeterminate', code: 'BOOT_IDENTITY_UNKNOWN', cessationConfirmed: false };
  const identityFile = join(await bootDirectory(root, environment, boot, adapter), identityName);
  const before = await machine.read();
  if (before.ok && before.value.condition === 'ended') {
    // It was already dead when the stop arrived: a loss unless a stop had been asked before, and nothing more can be collected.
    await rm(identityFile, { force: true });
    await saveRecord(root, adapter, ended(record, record.stop?.reason ?? 'loss', clock, before.value));
    return confirmed;
  }
  const requested = stopReason(reason);
  if (!record.stop)
    record = {
      ...record,
      stop: { reason: requested, requestedAt: iso(clock), ...(requested === 'end' && reason !== 'end' ? { detail: reason.slice(0, 256) } : {}) },
    };
  record = { ...record, phase: 'ending' };
  await saveRecord(root, adapter, record);
  const identity = await stat(identityFile).then(
    () => true,
    () => false,
  );
  if (record.hostKey && identity) {
    const channel = openChannel({
      ingressToken: machine.ingressToken,
      transport: dependencies.transport,
      endpoint,
      identityFile,
      hostKey: record.hostKey,
      now: clock.now,
    });
    const collected = await collectEvidence(dependencies, record, channel, 'stop').catch(() => null);
    // Decision 2c: review captures and the preserved request/instruction versions leave the guest NOW or never (V2-34).
    const artifacts = await collectArtifacts(dependencies, record, channel);
    channel.close();
    record = {
      ...(collected ?? {
        ...record,
        evidence: {
          ...record.evidence,
          lost: record.evidence.lost ?? 'The final collection over the channel failed: guest evidence after the last collection is lost.',
        },
      }),
      artifacts,
    };
  } else record = uncollected(record, clock);
  // Access is withdrawn by removing the session key and ending the machine; a still-valid token alone opens nothing without the key.
  await rm(identityFile, { force: true });
  await saveRecord(root, adapter, record);
  const cessation = await endAndConfirm(machine, clock);
  if (!cessation.confirmed) return { status: 'indeterminate', code: 'CESSATION_NOT_CONFIRMED', cessationConfirmed: false };
  await saveRecord(root, adapter, ended(record, record.stop?.reason ?? requested, clock, cessation.view));
  // The end was asked and confirmed, with no grace period to expire: not a forced termination, so an administrative stop over it is clean.
  return { ...confirmed, termination: 'unconfirmed' };
}

/**
 * The channel to an ACTIVE boot, opened by any host process from the boot's record (pinned host key, session key file): what tool calls
 * (ticket 05) and observation programs run over. Closing it, or stopping the boot, withdraws the access.
 */
export async function openBootChannel(
  dependencies: BootDependencies,
  {
    environment,
    boot,
    user = 'builder',
  }: {
    environment: EnvironmentRef;
    boot: BootRef;
    /** The guest Unix user every program of this channel runs as (ticket 05: chosen by the host from the bound role). */ user?: GuestUser;
  },
): Promise<{ status: 'open'; channel: LambdaChannel } | { status: 'unavailable'; code: string }> {
  const { adapter } = dependencies;
  const record = await readBoot(dependencies.root, environment, boot, adapter);
  if (!record) return { status: 'unavailable', code: 'BOOT_NOT_FOUND' };
  const machine = dependencies.machine(record);
  if (record.phase !== 'active' || !machine || !record.endpoint || !record.hostKey) return { status: 'unavailable', code: 'BOOT_NOT_ACTIVE' };
  const identityFile = join(await bootDirectory(dependencies.root, environment, boot, adapter), identityName);
  if (
    !(await stat(identityFile).then(
      () => true,
      () => false,
    ))
  )
    return { status: 'unavailable', code: 'BOOT_ACCESS_WITHDRAWN' };
  return {
    status: 'open',
    channel: openChannel({
      ingressToken: machine.ingressToken,
      transport: dependencies.transport,
      endpoint: record.endpoint,
      identityFile,
      hostKey: record.hostKey,
      now: dependencies.clock.now,
      user,
    }),
  };
}

const channelFile = 'channel.jsonl';
const channelEntrySchema = z.union([
  z.strictObject({
    kind: z.literal('effect'),
    at: instant,
    executionId: z.string(),
    invocationId: z.string(),
    role: z.string(),
    tool: z.enum(['bash', 'write', 'edit-source']),
    callId: z.string(),
    description: z.string(),
    outcome: z.enum(['orphan-ended', 'environment-ended', 'channel-unrecoverable']),
  }),
  z.strictObject({ kind: z.literal('unrecoverable'), at: instant, attempts: z.number().int().positive() }),
  // Diagnostics of a recovery (real run of 2026-11-22: an exhausted reconnection left nothing saying what each attempt met). One line
  // per step: `drop` is the reconnection after a lost connection (numbered attempts, with the service's word on the environment),
  // `interrupt` the end of a call the adapter itself cut (v2 ticket 09), `timeout` the end of a command that outlived its timeout.
  // `call` is the host's marker identity of the call; `outcome` is one of the fixed words of `end-call`. No output of a tool, no connection detail and no credential is ever here. It is not part
  // of the channel report: Control decides nothing from it.
  z.strictObject({
    kind: z.literal('recovery'),
    at: instant,
    cause: z.enum(['drop', 'interrupt', 'timeout']),
    call: z.string(),
    attempt: z.number().int().positive(),
    condition: z.enum(['active', 'ended', 'unknown']).optional(),
    action: z.enum(['end-call', 'rerun']).optional(),
    status: z.enum(['exited', 'refused', 'lost', 'closed']).optional(),
    code: z.string().optional(),
    exitCode: z.number().int().optional(),
    outcome: z.string().max(64).optional(),
  }),
]);
export type ChannelEntry = z.infer<typeof channelEntrySchema>;

/**
 * v2 ticket 11 (V2-21): the boot's durable record of what a dropped channel left unconfirmed, one JSON line per fact, written on the
 * host BEFORE the tool call answers. It outlives the boot and the process that served its tools; Control reads it (`readChannelReport`).
 */
export async function recordChannelEntry(root: string, environment: EnvironmentRef, boot: BootRef, entry: ChannelEntry, adapter: BootAdapter): Promise<void> {
  await appendFile(join(await bootDirectory(root, environment, boot, adapter), channelFile), `${JSON.stringify(channelEntrySchema.parse(entry))}\n`, {
    mode: 0o600,
  });
}
/** Every line of the boot's channel record, in order; empty when nothing was recorded. A line that cannot be read throws. */
export async function readChannelLog(root: string, environment: EnvironmentRef, boot: BootRef, adapter: BootAdapter): Promise<ChannelEntry[]> {
  if (!/^env-[a-f0-9]{64}$/.test(environment) || !bootRef.safeParse(boot).success) return [];
  let text: string;
  try {
    text = await readFile(join(await bootDirectory(root, environment, boot, adapter), channelFile), 'utf8');
  } catch (error) {
    if (missing(error)) return [];
    throw error;
  }
  return text
    .split('\n')
    .filter(Boolean)
    .map(line => channelEntrySchema.parse(JSON.parse(line)));
}
/** The channel report of one boot; empty when nothing was recorded. A line that cannot be read throws: an uncertain effect is never dropped silently. */
export async function readChannelReport(root: string, environment: EnvironmentRef, boot: BootRef, adapter: BootAdapter): Promise<ChannelReport> {
  const report: ChannelReport = { indeterminateEffects: [], unrecoverable: null };
  for (const entry of await readChannelLog(root, environment, boot, adapter)) {
    if (entry.kind === 'effect') {
      const { kind: _kind, ...effect } = entry;
      report.indeterminateEffects.push(effect satisfies IndeterminateEffect);
    } else if (entry.kind === 'unrecoverable') report.unrecoverable ??= { at: entry.at, attempts: entry.attempts };
  }
  return report;
}

/** Whether `environment` belongs to the adapter in this installation (it has a recorded image or boots). */
export async function isBootEnvironment(root: string, environment: EnvironmentRef, adapter: BootAdapter): Promise<boolean> {
  if (!/^env-[a-f0-9]{64}$/.test(environment)) return false;
  return stat(await workDirectory(root, environment, adapter)).then(
    () => true,
    () => false,
  );
}
