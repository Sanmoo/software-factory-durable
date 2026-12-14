import { bootDiagnosisLimits } from '../boot/records.js';
import { lambdaGuestPin } from '../lambda/guest-image.js';
import { describeFailure, oneLine } from './failure.js';
import type { LizardCommandResult, LizardServiceResult } from './service.js';

/**
 * The rootfs of a Lizard environment: `docker export` of the built image leaves it here in the build Sandbox, a snapshot saves it, and
 * every Sandbox restored from that snapshot boots it in a chroot. The path is fixed, so a boot writes nothing into the snapshot to find it.
 */
export const lizardRootfs = '/img/rootfs';
/** The Factory agent inside the rootfs, at the path the other adapters' images carry it too. */
const lizardAgentPath = `${lambdaGuestPin.directory}/factory-agent`;
/**
 * Where the agent's boot writes its output: the VM's filesystem, outside the rootfs, so the words outlive the step that started it and a
 * diagnosis can read them before the Sandbox is deleted. The step and the diagnosis keep the same beginning of it.
 */
export const lizardBootLog = '/var/log/factory-boot.log';
/** How long the step that starts the agent watches it, before it says that nothing of the agent stayed up. */
const agentStartSeconds = 2;

/** One short command of the native exec: a name for the Operator and the argv the Sandbox runs without a shell. */
export type RootfsStep = { name: string; argv: string[] };

/**
 * The step that stops the VM's daemons and proves port 22 free for the environment: the VM's sshd rewrites its own process title, so a
 * `pkill -x` against the title never matches it. Each daemon is stopped through its OpenRC service and by the kernel name of its
 * processes (`/proc/<pid>/comm`), which the rewrite does not touch; a daemon the VM did not start is the usual case and not a failure.
 * The platform's own `socat` keeps port 22 on its link-local address, which the environment's sshd does not bind, so a listener counts
 * only on the wildcard or loopback addresses the VM's sshd holds and the environment's sshd needs.
 */
const stopVmDaemons = `pids_of() {
  found=
  for dir in /proc/[0-9]*; do
    comm=
    IFS= read -r comm 2>/dev/null < "$dir/comm" || :
    [ "$comm" = "$1" ] && found="$found \${dir#/proc/}"
  done
  printf '%s' "\${found# }"
}
stop_daemon() {
  command -v rc-service >/dev/null 2>&1 && rc-service "$2" stop >/dev/null 2>&1
  for pid in $(pids_of "$1"); do kill -TERM "$pid" 2>/dev/null; done
  tries=0
  while [ -n "$(pids_of "$1")" ] && [ "$tries" -lt 5 ]; do sleep 1; tries=$((tries + 1)); done
  for pid in $(pids_of "$1"); do kill -KILL "$pid" 2>/dev/null; done
  tries=0
  while [ -n "$(pids_of "$1")" ] && [ "$tries" -lt 2 ]; do sleep 1; tries=$((tries + 1)); done
}
stop_daemon sshd sshd
stop_daemon dockerd docker
held=
for table in /proc/net/tcp /proc/net/tcp6; do
  [ -r "$table" ] || continue
  while read -r slot address peer state rest; do
    [ "$state" = 0A ] || continue
    case "$address" in
      *:0016) ;;
      *) continue ;;
    esac
    case "\${address%:0016}" in
      00000000) held="$held, 0.0.0.0:22" ;;
      0100007F) held="$held, 127.0.0.1:22" ;;
      00000000000000000000000000000000) held="$held, [::]:22" ;;
      00000000000000000000000001000000) held="$held, [::1]:22" ;;
    esac
  done < "$table"
done
if [ -n "$held" ]; then
  echo "port 22 is still listening after stopping the VM sshd (\${held#, })" >&2
  exit 1
fi
alive=$(pids_of sshd)
if [ -n "$alive" ]; then
  echo "the VM sshd is still running (pid $alive)" >&2
  exit 1
fi
exit 0`;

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
 *   and a session reaching the VM's would refuse the key), and the agent only starts a `dockerd` when it finds none running. The step
 *   fails when the VM's `sshd` still holds port 22 or remains alive, so a boot never hands the session to it.
 */
export function rootfsPreparation(rootfs: string = lizardRootfs): RootfsStep[] {
  return [
    { name: 'bind-rootfs', argv: ['mount', '--bind', rootfs, rootfs] },
    { name: 'mount-proc', argv: ['mount', '-t', 'proc', 'proc', `${rootfs}/proc`] },
    { name: 'mount-sys', argv: ['mount', '--rbind', '/sys', `${rootfs}/sys`] },
    { name: 'mount-dev', argv: ['mount', '--rbind', '/dev', `${rootfs}/dev`] },
    { name: 'mount-cgroup2', argv: ['mount', '-t', 'cgroup2', 'cgroup2', `${rootfs}/sys/fs/cgroup`] },
    { name: 'resolv-conf', argv: ['cp', '/etc/resolv.conf', `${rootfs}/etc/resolv.conf`] },
    { name: 'stop-vm-daemons', argv: ['/bin/sh', '-c', stopVmDaemons] },
  ];
}

/** What the agent boots with: the session's PUBLIC key and the boot's identity. Nothing secret is ever put here. */
export type BootPayload = { builder: string; boot: string };

/** Where the step that starts the agent finds it and writes its log; the rootfs' own paths unless a test runs it somewhere else. */
export type AgentPaths = { agent?: string | undefined; log?: string | undefined };

/**
 * The agent started in the rootfs, detached from the native exec (which has no stdin and ends a command at 600 s): `setsid`, no stdin,
 * the boot payload as its environment only, its output in the VM's log. The Work's boot and the verification boot both start here.
 *
 * The step answers success only when something of the agent is still alive a moment after it was detached: a shell that never ran it (a
 * payload word quoted whole, an agent that is not there) and an agent that dies at once both leave nothing, and the log's beginning is
 * then the step's own failure. A step that ends in `&` cannot report an exit status, so the watch is what tells them apart.
 */
export function agentBoot(payload: BootPayload, rootfs: string = lizardRootfs, paths: AgentPaths = {}): RootfsStep {
  const agent = paths.agent ?? lizardAgentPath;
  const log = paths.log ?? lizardBootLog;
  // The shell recognizes an assignment only when the name and the `=` are bare: the value alone goes quoted, so a payload with quotes,
  // spaces and braces reaches the agent as the environment it is.
  const environment = `FACTORY_BOOT_PAYLOAD=${shellQuote(JSON.stringify(payload))}`;
  return {
    name: 'agent-boot',
    argv: [
      '/bin/sh',
      '-c',
      `${environment} setsid chroot ${rootfs} ${agent} boot >${log} 2>&1 </dev/null & pid=$!; sleep ${agentStartSeconds}; ` +
        `kill -0 "$pid" 2>/dev/null && exit 0; echo 'agent-boot: the agent did not stay up' >&2; ` +
        `[ -s ${log} ] && head -c ${bootDiagnosisLimits.bootLog} ${log} >&2; exit 1`,
    ],
  };
}

/** The Environment contract checked inside the booted rootfs by the agent's doctor, which reports on the standard output. */
export function doctorInRootfs(rootfs: string = lizardRootfs): string[] {
  return ['chroot', rootfs, lizardAgentPath, 'doctor'];
}

/** The native exec of one Sandbox: one short command, to its end, with Lizard's own limit. */
export type NativeExec = (argv: readonly string[]) => Promise<LizardServiceResult<LizardCommandResult>>;

export type RootfsBoot = { ok: true } | { ok: false; code: string; detail: string };

/** What a boot of the rootfs carries besides the payload: where it boots, and where a test finds the agent and its log. */
export type RootfsBootOptions = { payload: BootPayload; rootfs?: string } & AgentPaths;

/**
 * Prepares the rootfs and starts the agent in it, step by step: the first step the Sandbox refuses stops the boot with its name and the
 * reason. Both the verification of an environment and the boot of a Work go through here, so an environment is never checked with a boot
 * the Work would not get; an agent that does not stay up fails here too.
 */
export async function bootRootfs(run: NativeExec, { payload, rootfs = lizardRootfs, agent, log }: RootfsBootOptions): Promise<RootfsBoot> {
  for (const step of [...rootfsPreparation(rootfs), agentBoot(payload, rootfs, { agent, log })]) {
    const result = await run(step.argv);
    if (!result.ok) return { ok: false, code: 'SANDBOX_ROOTFS_PREPARATION_FAILED', detail: `${step.name}: ${describeFailure(result.failure)}` };
    if (result.value.exitCode !== 0)
      return {
        ok: false,
        code: 'SANDBOX_ROOTFS_PREPARATION_FAILED',
        detail: `${step.name}: exit ${result.value.exitCode} ${oneLine(result.value.stderr || result.value.stdout)}`.trim(),
      };
  }
  return { ok: true };
}

/** A shell word that carries `text` unchanged, whatever quotes it holds. */
function shellQuote(text: string): string {
  return `'${text.replaceAll("'", `'\\''`)}'`;
}
