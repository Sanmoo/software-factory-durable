import { randomUUID } from 'node:crypto';
import { createGitHubAccess } from '../../src/platform/github/index.js';
import { composeProductionExecution } from '../../src/entrypoints/controller/composition.js';
import { productionProfile } from '../../src/entrypoints/release.js';
import type { BootWorkerLauncher } from '../../src/sandbox/index.js';
import { accountClock, accountImageWait, lambdaAccountFake } from '../sandbox/lambda-service-fake.js';
import { lambdaGuestFake, testGuestAgentSource } from '../sandbox/lambda-guest-fake.js';
import { daytonaAccountFake } from '../sandbox/daytona-service-fake.js';
import { daytonaGuestFake } from '../sandbox/daytona-guest-fake.js';
import { worldScope } from './github-world-fixture.js';

// What the crashing controller child and its successor both compose (`lambda-crash-reconciliation.test.ts`,
// `daytona-crash-reconciliation.test.ts`): the PRODUCTION execution composition with the Lambda (or Daytona) adapter, over the fake AWS account kept in a FILE (the account outlives the process, as the real
// one does), a fresh in-process guest per process (a guest is reached only through the channel) and a worker that never finishes.
export const tip = 'b'.repeat(40);
export const remoteUrl = 'https://github.com/acme/project.git';
const model = { provider: productionProfile.model.providerId, model: productionProfile.model.modelId };
export const lambdaEffective = {
  models: { builder: model, standards: model, spec: model },
  repositories: [{ ...worldScope, correctionLimit: 3, recoveryLimit: 3 }],
  dependencyRepositories: [],
  ticketSources: [{ tracker: 'github' as const, repository: worldScope.repository, discover: true }],
  triage: { status: 'off' as const },
  sandboxes: [{ adapter: 'lambda', concurrency: 1, configuration: { adapter: 'lambda', schemaVersion: 1, awsProfile: 'factory', installation: 'acme' } }],
};

/** The same installation with the `daytona` adapter, its API key file under the root (`credentials/daytona-api-key`). */
export const daytonaEffective = {
  ...lambdaEffective,
  sandboxes: [
    {
      adapter: 'daytona',
      concurrency: 1,
      configuration: { adapter: 'daytona', schemaVersion: 1, installation: 'acme', apiKeyFile: 'credentials/daytona-api-key' },
    },
  ],
};

/** The Builder's worker process: it reports its start and then works forever (the boot is in progress when the controller dies). */
function foreverWorker(launched: string[]): BootWorkerLauncher {
  return async request => {
    launched.push(`${request.context.role}:${request.context.phaseId}`);
    return {
      started: Promise.resolve({
        receipt: { workId: request.context.workId, id: randomUUID() },
        invocation: { executionId: request.context.executionId, invocationId: request.context.invocationId },
      }),
      completed: new Promise<never>(() => {}),
      deliver: async () => false,
    };
  };
}

export async function composeLambdaCrashInstallation(input: { root: string; executable: string; accountFile: string }) {
  const github = createGitHubAccess({ root: input.root, executable: input.executable, appId: 1, privateKeyFile: 'credentials/app.pem' });
  const fake = lambdaAccountFake({ stateFile: input.accountFile });
  const guests = lambdaGuestFake(fake);
  guests.world.origins[remoteUrl] = { commits: [tip], token: token => token.startsWith('synthetic-installation-secret-') };
  const clock = accountClock(fake);
  const launched: string[] = [];
  const workerLauncher = foreverWorker(launched);
  const lambda = { service: fake.service, transport: guests.transport, clock, imageWait: accountImageWait(clock), workerLauncher, agent: testGuestAgentSource };
  const composed = await composeProductionExecution({
    root: input.root,
    effective: lambdaEffective,
    github,
    lambda,
  });
  if (composed.status !== 'composed') throw new Error(`not composed: ${JSON.stringify(composed)}`);
  return { github, fake, guests, clock, lambda, ports: composed.ports, launched };
}

/** The same with the Daytona adapter, over the fake Daytona organization kept in the FILE `accountFile`. */
export async function composeDaytonaCrashInstallation(input: { root: string; executable: string; accountFile: string }) {
  const github = createGitHubAccess({ root: input.root, executable: input.executable, appId: 1, privateKeyFile: 'credentials/app.pem' });
  const met = { exitCode: 0, output: JSON.stringify({ contract: 'met', root: '/', items: [{ id: 'git', status: 'ok' }] }) };
  const fake = daytonaAccountFake({ commands: { '/opt/factory/factory-agent': met } }, { stateFile: input.accountFile });
  const guests = daytonaGuestFake(fake);
  guests.world.origins[remoteUrl] = { commits: [tip], token: token => token.startsWith('synthetic-installation-secret-') };
  const clock = { now: () => fake.account.clock.now, sleep: async (milliseconds: number) => fake.advance(milliseconds / 1000) };
  const launched: string[] = [];
  const workerLauncher = foreverWorker(launched);
  const daytona = {
    service: fake.service,
    transport: guests.transport,
    clock,
    imageWait: { intervalSeconds: 10, buildTimeoutSeconds: 1800, ...clock },
    workerLauncher,
    agent: testGuestAgentSource,
  };
  const composed = await composeProductionExecution({ root: input.root, effective: daytonaEffective, github, daytona });
  if (composed.status !== 'composed') throw new Error(`not composed: ${JSON.stringify(composed)}`);
  return { github, fake, guests, clock, daytona, ports: composed.ports, launched };
}
