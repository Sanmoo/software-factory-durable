import { guestFake, type FakeGuestHost } from './lambda-guest-fake.js';
import type { lizardAccountFake } from './lizard-service-fake.js';

/** The bridge port of a boot: the only port the Factory publishes on a Lizard Sandbox. */
const bridgePort = 8022;

/**
 * The in-process guest of `lambda-guest-fake.ts`, bound to the Sandboxes of the fake Lizard account (`lizard-service-fake.ts`): a connection
 * enters by the hostname Lizard published the bridge port on, admitted while the Sandbox runs and the access token is one Lizard issued for
 * that Sandbox and port. A Lizard Sandbox gets no environment at creation, so the guest is born from the boot payload the native exec handed
 * to the agent (`agentBoot` in `chroot.ts`): every Sandbox restored from the Factory's snapshot boots the agent.
 */
export function lizardGuestFake(fake: ReturnType<typeof lizardAccountFake>) {
  return guestFake(lizardGuestHost(fake));
}

/** The Sandboxes of the fake Lizard account as the guest fake's host. */
export function lizardGuestHost(fake: ReturnType<typeof lizardAccountFake>): FakeGuestHost {
  const sandboxOf = (endpoint: string) => {
    const exposed = fake.account.exposedPorts.find(port => port.hostname === endpoint);
    return exposed ? fake.account.sandboxes.find(sandbox => sandbox.id === exposed.sandboxId) : undefined;
  };
  /** The boot payload the native exec handed to `agentBoot` in this Sandbox; `{}` while no agent was started in it. */
  const payloadOf = (sandboxId: string) =>
    fake.calls
      .filter(call => call.operation === 'run' && (call.input as { sandboxId: string }).sandboxId === sandboxId)
      .map(call => (call.input as { argv: readonly string[] }).argv.join(' '))
      .findLast(text => text.includes('FACTORY_BOOT_PAYLOAD='))
      ?.match(/FACTORY_BOOT_PAYLOAD=(\{[^}]*\})/)?.[1] ?? '{}';
  return {
    machine(endpoint) {
      const sandbox = sandboxOf(endpoint);
      if (!sandbox) return null;
      const startedAt = Date.parse(sandbox.startedAt ?? new Date(fake.account.clock.now).toISOString());
      return {
        id: sandbox.id,
        payload: payloadOf(sandbox.id),
        runningAt: startedAt + fake.account.startingSeconds * 1000,
        agent: true,
      };
    },
    alive: id => fake.account.sandboxes.find(sandbox => sandbox.id === id)?.state === 'running',
    admits({ endpoint, port, token }) {
      fake.settle();
      const sandbox = sandboxOf(endpoint);
      if (!sandbox || sandbox.state !== 'running' || port !== bridgePort) return 'gone';
      return fake.account.exposedPorts.some(issued => issued.sandboxId === sandbox.id && issued.port === port && issued.token === token)
        ? 'admitted'
        : 'forbidden';
    },
    now: () => fake.account.clock.now,
    settle: () => fake.settle(),
  };
}
