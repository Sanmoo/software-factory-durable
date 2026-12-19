import { parse, stringify } from 'yaml';
import { factoryDefinitionBlocks } from '../../src/entrypoints/configuration-schema.js';

// Without I/O, so the schema's unit tests share it with the tests that write the files (configuration.fixture.ts).

/**
 * The `models` block of a schema 4 document as the installation guide migrates it: every role's model becomes a Profile of the same
 * name in `modelProfiles`, and the role names it. A role that is not a model object stays as written, for the cases that refuse it.
 */
function profiled(models: unknown): { modelProfiles: Record<string, unknown>; models: unknown } {
  if (typeof models !== 'object' || models === null) return { modelProfiles: {}, models };
  const entries = Object.entries(models);
  return {
    modelProfiles: Object.fromEntries(entries.filter(([, model]) => typeof model === 'object' && model !== null && !Array.isArray(model))),
    models: Object.fromEntries(entries.map(([role, model]) => [role, typeof model === 'object' && model !== null && !Array.isArray(model) ? role : model])),
  };
}

/**
 * A schema 4 document migrated as the installation guide says: the Factory definition blocks move to factory.yaml (schemaVersion 2, with
 * a Profile for each role's model), the rest stays in config.yaml (schemaVersion 5). Any other top-level key stays in config.yaml.
 */
export function migrated(v4: string): { installation: string; definition: string } {
  const { schemaVersion: _version, ...document } = parse(v4) as Record<string, unknown>;
  const moved = 'models' in document ? { ...document, ...profiled(document['models']) } : document;
  const blocks = (definition: boolean) =>
    Object.fromEntries(Object.entries(moved).filter(([key]) => (factoryDefinitionBlocks as readonly string[]).includes(key) === definition));
  return { installation: stringify({ schemaVersion: 5, ...blocks(false) }), definition: stringify({ schemaVersion: 2, ...blocks(true) }) };
}
