import { setup } from '../../src/entrypoints/setup.js';
import { writeMigratedConfiguration } from './configuration.fixture.js';

/** Complete synthetic configuration, as a schema 4 document; no repositories, credentials, models or sandbox are used by these tests. */
export const controllerConfiguration = `schemaVersion: 4
models:
  builder: {provider: synthetic, model: unused}
  standards: {provider: synthetic, model: unused}
  spec: {provider: synthetic, model: unused}
  triager: {provider: synthetic, model: unused}
githubApp: {appId: 1, privateKeyFile: credentials/unused.pem}
sandboxes:
  - {adapter: lambda, concurrency: 1, schemaVersion: 1, awsProfile: factory-test-no-such-profile, installation: acme}
repositories: []
ticketSources: []
`;

/** A set-up installation holding `controllerConfiguration`, migrated into config.yaml and factory.yaml. */
export async function prepareController(root: string): Promise<void> {
  await setup(root);
  await writeMigratedConfiguration(root, controllerConfiguration, { mode: 0o600 });
}
