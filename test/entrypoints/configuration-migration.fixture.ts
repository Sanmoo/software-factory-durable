import { parse, stringify } from 'yaml';
import { factoryDefinitionBlocks } from '../../src/entrypoints/configuration-schema.js';

// Without I/O, so the schema's unit tests share it with the tests that write the files (configuration.fixture.ts).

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
