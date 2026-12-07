import { execFile } from 'node:child_process';
import type { Diagnostic } from '../contracts/index.js';

/** The host executables of the SSH channel every Sandbox adapter reaches its guest by (`ssh-transport.ts`): the OpenSSH client and its WebSocket `ProxyCommand`. */
export const channelHostTools = ['ssh', 'websocat'] as const;
export type ChannelHostTool = (typeof channelHostTools)[number];

/** Whether a host tool can be run at all from the PATH the process has. Injectable: tests never depend on the real host. */
export type HostToolProbe = (executable: ChannelHostTool) => Promise<boolean>;

/** The argument that makes each tool print its version and exit, touching nothing. */
const versionArgument: Record<ChannelHostTool, string> = { ssh: '-V', websocat: '--version' };

/**
 * Runs the tool's version command (no shell) with the environment the channel itself would use. Any exit means it can be run; what could
 * not be spawned (absent from the PATH, not executable) cannot, exactly as `createAwsCliRunner` reads `unavailable`.
 */
export function createHostToolProbe({ environment = process.env }: { environment?: NodeJS.ProcessEnv } = {}): HostToolProbe {
  return executable =>
    new Promise(resolve => {
      execFile(executable, [versionArgument[executable]], { env: environment, encoding: 'utf8' }, error => resolve(!error || typeof error.code === 'number'));
    });
}

/**
 * The host executables of the channel, each with its own cause: without them the first boot fails, whatever the adapter's account allows.
 * Only "can it be run from the PATH of this process" is checked; the channel itself is proven by a real boot. The ids are the same for
 * every adapter, so an installation that lists several shows each check once.
 */
export async function hostToolChecks(hostTool: HostToolProbe): Promise<Diagnostic[]> {
  const purpose = {
    ssh: 'the Sandbox adapters reach the guest over SSH with the system OpenSSH client',
    websocat: 'the SSH connection to the guest is carried in a WebSocket by `websocat`',
  };
  const checks: Diagnostic[] = [];
  for (const executable of channelHostTools) {
    checks.push(
      (await hostTool(executable).catch(() => false))
        ? { id: `host-${executable}`, status: 'ok', message: `The \`${executable}\` executable can be run from the PATH of this process.`, nextStep: 'None.' }
        : {
            id: `host-${executable}`,
            status: 'blocked',
            message: `The \`${executable}\` executable cannot be run from the PATH of this process; ${purpose[executable]}.`,
            nextStep: `Administrator must install \`${executable}\` on this host and put it in the PATH of the account that runs the Factory; validate never installs packages.`,
          },
    );
  }
  return checks;
}
