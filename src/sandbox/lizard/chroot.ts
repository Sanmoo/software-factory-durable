import { lambdaGuestPin } from '../lambda/guest-image.js';
import type { LizardCommandResult, LizardServiceResult } from './service.js';

/**
 * The rootfs of a Lizard environment: `docker export` of the built image leaves it here in the build Sandbox, a snapshot saves it, and
 * every Sandbox restored from that snapshot boots it in a chroot. The path is fixed, so a boot writes nothing into the snapshot to find it.
 */
export const lizardRootfs = '/img/rootfs';
/** The Factory agent inside the rootfs, at the path the other adapters' images carry it too. */
export const lizardAgent = `${lambdaGuestPin.directory}/factory-agent`;

/** One short command of the native exec: a name for the Operator and the argv the Sandbox runs without a shell. */
export type RootfsStep = { name: string; argv: string[] };

/**
 * The steps that prepare the rootfs for the Factory agent, in order, each one a short call of the native exec:
 *
 * - the rootfs bound OVER ITSELF, because the root of a `chroot` must be a mount point: without it `docker run` dies with a failed
 *   `remount /`;
 * - `/proc`, `/sys` (rbind) and `/dev` (rbind), which the environment's `dockerd` and the Builder's containers read;
 * - cgroup2 at `<rootfs>/sys/fs/cgroup`, because the VM mounts it only under `/run/lizard-cg` and the rbind of `/sys` carries an empty
 *   cgroup directory into the rootfs, where the environment's `dockerd` refuses to start;
 * - the resolver, so the environment resolves names as the VM does;
 * - the VM's `dockerd` and `sshd` stopped: the environment starts its own, its `sshd` needs port 22 (which the VM's OpenRC service holds,
 *   and a session reaching the VM's would refuse the key), and the agent only starts a `dockerd` when it finds none running.
 */
export function rootfsPreparation(rootfs: string = lizardRootfs): RootfsStep[] {
  return [
    { name: 'bind-rootfs', argv: ['mount', '--bind', rootfs, rootfs] },
    { name: 'mount-proc', argv: ['mount', '-t', 'proc', 'proc', `${rootfs}/proc`] },
    { name: 'mount-sys', argv: ['mount', '--rbind', '/sys', `${rootfs}/sys`] },
    { name: 'mount-dev', argv: ['mount', '--rbind', '/dev', `${rootfs}/dev`] },
    { name: 'mount-cgroup2', argv: ['mount', '-t', 'cgroup2', 'cgroup2', `${rootfs}/sys/fs/cgroup`] },
    { name: 'resolv-conf', argv: ['cp', '/etc/resolv.conf', `${rootfs}/etc/resolv.conf`] },
    // No matching process is the usual case for a daemon the VM did not start: only a failing `sh` is a failure.
    { name: 'stop-vm-daemons', argv: ['/bin/sh', '-c', 'pkill -x dockerd; pkill -x sshd; exit 0'] },
  ];
}

/** What the agent boots with: the session's PUBLIC key and the boot's identity. Nothing secret is ever put here. */
export type BootPayload = { builder: string; boot: string };

/**
 * The agent started in the rootfs, detached from the native exec (which has no stdin and ends a command at 600 s): `setsid`, no stdin,
 * the boot payload as its environment only, its output in the rootfs' log. The Work's boot and the verification boot both start here.
 */
export function agentBoot(payload: BootPayload, rootfs: string = lizardRootfs): RootfsStep {
  const environment = shellQuote(`FACTORY_BOOT_PAYLOAD=${JSON.stringify(payload)}`);
  return {
    name: 'agent-boot',
    argv: ['/bin/sh', '-c', `${environment} setsid chroot ${rootfs} ${lizardAgent} boot >/var/log/factory-boot.log 2>&1 </dev/null &`],
  };
}

/** The Environment contract checked inside the booted rootfs by the agent's doctor, which reports on the standard output. */
export function doctorInRootfs(rootfs: string = lizardRootfs): string[] {
  return ['chroot', rootfs, lizardAgent, 'doctor'];
}

/** The native exec of one Sandbox: one short command, to its end, with Lizard's own limit. */
export type NativeExec = (argv: readonly string[]) => Promise<LizardServiceResult<LizardCommandResult>>;

export type RootfsBoot = { ok: true } | { ok: false; code: string; detail: string };

/**
 * Prepares the rootfs and starts the agent in it, step by step: the first step the Sandbox refuses stops the boot with its name and the
 * reason. Both the verification of an environment and the boot of a Work go through here, so an environment is never checked with a boot
 * the Work would not get.
 */
export async function bootRootfs(run: NativeExec, { payload, rootfs = lizardRootfs }: { payload: BootPayload; rootfs?: string }): Promise<RootfsBoot> {
  for (const step of [...rootfsPreparation(rootfs), agentBoot(payload, rootfs)]) {
    const result = await run(step.argv);
    if (!result.ok) return { ok: false, code: 'SANDBOX_ROOTFS_PREPARATION_FAILED', detail: `${step.name}: ${describe(result.failure)}` };
    if (result.value.exitCode !== 0)
      return {
        ok: false,
        code: 'SANDBOX_ROOTFS_PREPARATION_FAILED',
        detail: `${step.name}: exit ${result.value.exitCode} ${oneLine(result.value.stderr || result.value.stdout)}`.trim(),
      };
  }
  return { ok: true };
}

const describe = (failure: { kind: string; code?: string; detail?: string }) => [failure.kind, failure.code, failure.detail].filter(Boolean).join(' ');
const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim().slice(0, 300);
/** A shell word that carries `text` unchanged, whatever quotes it holds. */
function shellQuote(text: string): string {
  return `'${text.replaceAll("'", `'\\''`)}'`;
}
