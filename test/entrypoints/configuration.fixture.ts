import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parse, stringify } from 'yaml';
import { factoryDefinitionBlocks } from '../../src/entrypoints/configuration-schema.js';

// A complete config.yaml of schema 4, shared by the configuration read in process and the doctor that reports it. The AWS profile name
// cannot exist, so a doctor process that runs the `aws` CLI never reaches a real account.
export const lambdaEntry = '{adapter: lambda, concurrency: 1, schemaVersion: 1, awsProfile: factory-test-no-such-profile, installation: acme}';
export const configuration = `schemaVersion: 4
models:
  builder: {provider: example, model: builder-model}
  standards: {provider: example, model: standards-model}
  spec: {provider: example, model: spec-model}
  triager: {provider: example, model: triager-model}
githubApp: {appId: 123, privateKeyFile: credentials/app.pem}
sandboxes:
  - ${lambdaEntry}
ticketSources:
  - {tracker: github, repository: owner/project, discover: true}
repositories:
  - repository: owner/project
    base: main
    installationId: 456
    workflows: false
`;

/**
 * A schema 4 document migrated as the installation guide says: the Factory definition blocks move to factory.yaml (schemaVersion 1), the
 * rest stays in config.yaml (schemaVersion 5). Any other top-level key stays in config.yaml.
 */
export function migrated(v4: string): { installation: string; definition: string } {
  const { schemaVersion: _version, ...document } = parse(v4) as Record<string, unknown>;
  const blocks = (definition: boolean) =>
    Object.fromEntries(Object.entries(document).filter(([key]) => (factoryDefinitionBlocks as readonly string[]).includes(key) === definition));
  return { installation: stringify({ schemaVersion: 5, ...blocks(false) }), definition: stringify({ schemaVersion: 1, ...blocks(true) }) };
}

/** Writes config.yaml and factory.yaml of a schema 4 document, migrated, under `root`. */
export async function writeMigratedConfiguration(root: string, v4: string, options: { mode?: number } = {}): Promise<void> {
  const { installation, definition } = migrated(v4);
  await writeFile(join(root, 'config.yaml'), installation, options);
  await writeFile(join(root, 'factory.yaml'), definition, options);
}

/** Writes each named credential file (`credentials/<name>`, a synthetic content of mode 0600), as a Factory definition that cites it requires. */
export async function writeCredentialFiles(root: string, ...names: string[]): Promise<void> {
  await mkdir(join(root, 'credentials'), { recursive: true, mode: 0o700 });
  for (const name of names) await writeFile(join(root, 'credentials', name), 'synthetic-credential\n', { mode: 0o600 });
}
