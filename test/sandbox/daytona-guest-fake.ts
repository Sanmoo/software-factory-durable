import { guestFake, type FakeGuestHost } from './lambda-guest-fake.js';
import type { daytonaAccountFake } from './daytona-service-fake.js';

/** The host of a preview URL the fake organization issues for a port of a Sandbox. */
const previewHost = (port: number, id: string) => `${port}-${id}.preview.daytona.test`;

/**
 * The in-process guest of `lambda-guest-fake.ts`, bound to the Sandboxes of the fake Daytona organization (`daytona-service-fake.ts`): a
 * connection enters by the preview URL of the bridge port, admitted while the Sandbox is `started` and the preview token is one Daytona
 * issued for that Sandbox and port, unexpired. The guest is born from the boot payload of the Sandbox's environment; every image the
 * Factory builds has the agent as its command.
 */
export function daytonaGuestFake(fake: ReturnType<typeof daytonaAccountFake>) {
  return guestFake(daytonaGuestHost(fake));
}

/** The Sandboxes of the fake Daytona organization as the guest fake's host. */
export function daytonaGuestHost(fake: ReturnType<typeof daytonaAccountFake>): FakeGuestHost {
  const sandboxOf = (endpoint: string) => fake.account.sandboxes.find(sandbox => endpoint.endsWith(`-${sandbox.id}.preview.daytona.test`));
  return {
    machine(endpoint) {
      const sandbox = sandboxOf(endpoint);
      return sandbox
        ? {
            id: sandbox.id,
            payload: sandbox.env['FACTORY_BOOT_PAYLOAD'] ?? '{}',
            runningAt: Date.parse(sandbox.createdAt!) + fake.account.creatingSeconds * 1000,
            agent: true,
          }
        : null;
    },
    alive: id => fake.account.sandboxes.find(sandbox => sandbox.id === id)?.state === 'started',
    admits({ endpoint, port, token }) {
      fake.settle();
      const sandbox = sandboxOf(endpoint);
      if (!sandbox || sandbox.state !== 'started' || endpoint !== previewHost(port, sandbox.id)) return 'gone';
      return fake.account.previewTokens.some(
        issued => issued.token === token && issued.sandboxId === sandbox.id && issued.port === port && fake.account.clock.now < issued.expiresAt,
      )
        ? 'admitted'
        : 'forbidden';
    },
    now: () => fake.account.clock.now,
    settle: () => fake.settle(),
  };
}
