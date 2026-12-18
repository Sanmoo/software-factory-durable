import assert from 'node:assert/strict';
import { join } from 'node:path';
import { openControl } from '../../src/control/index.js';
import { readConfiguration } from '../../src/entrypoints/configuration.js';
import { composeFactoryDefinition, composeRuntimeInventory, composeTriageDetails } from '../../src/entrypoints/controller/composition.js';
import { serveControl } from '../../src/entrypoints/controller/serve.js';
import { createGitHubAccess, type GhPort } from '../../src/platform/github/index.js';

/**
 * The controller of a prepared installation, in this process: the Control the owner opens from the installation's own files (its
 * configuration, the access of its own factory.yaml, its runtime inventory), running and served on the installation's operator socket.
 * As in a development checkout, no Execution is composed. `gh` is the in-process port of a GitHub world; without it, the `gh` on the PATH.
 * `stop` ends the run as the Operator's stop does and returns how it ended; the test's end stops a run still going.
 */
export async function controllerInProcess(t: { after(fn: () => Promise<unknown>): void }, root: string, gh?: GhPort) {
  const { configuration } = await readConfiguration(root);
  assert.ok(configuration.valid, JSON.stringify(configuration));
  const effective = configuration.effective;
  const github = createGitHubAccess({ root, ...effective.githubApp, ...(gh ? { gh } : {}) });
  const definition = await composeFactoryDefinition({ root, effective, triage: effective.triage, github });
  assert.equal(definition.status, 'composed', JSON.stringify(definition));
  const { runtimeInventory } = await composeRuntimeInventory({ root, effective });
  const control = await openControl({
    storagePath: join(root, 'data/control.sqlite'),
    runtimeInventory,
    access: definition.composed.access,
    polling: { intervalSeconds: effective.pollingSeconds },
    triageDetails: composeTriageDetails(root),
  });
  const status = (await control.inspect({ kind: 'status' })) as { controller_run_id: string };
  const abort = new AbortController();
  const running = control.run(abort.signal);
  const server = await serveControl(join(root, 'run/control.sock'), control, status.controller_run_id, () => abort.abort());
  const end = async () => {
    abort.abort();
    const ended = await running;
    await server.close();
    return ended;
  };
  let stopped: ReturnType<typeof end> | undefined;
  const stop = () => (stopped ??= end());
  t.after(stop);
  return { control, run: status.controller_run_id, stop };
}
