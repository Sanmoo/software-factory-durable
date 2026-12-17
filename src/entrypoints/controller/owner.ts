import { lstat, unlink } from 'node:fs/promises';
import { inspectStorage, openControl } from '../../control/index.js';
import { upgradeBlocksStart } from './upgrade.js';
import { serveControl } from './serve.js';
import { controllerPaths, createServiceHeartbeat, onParentLost, startFailureCause, verifyControllerLock } from '../../platform/host/index.js';
import {
  definitionComposer,
  readConfiguration,
  retroIssueSources,
  retroRepositoryOutputs,
  type FactoryDefinitionEffective,
  type TicketSourceConfiguration,
  type TriageAvailability,
} from '../configuration.js';
import {
  factoryDefinitionBranch,
  liveFactoryDefinition,
  type FactoryDefinitionComposer,
  type FactoryDefinitionReport,
  type FactoryDefinitionTip,
} from '../factory-definition.js';
import { createInvestigationHostProbe } from '../../sandbox/index.js';
import { applicationRoot, inspectRelease } from '../release.js';
import type { ComposedFactoryDefinition, composeFactoryDefinition, composeRuntimeInventory, FactoryDefinitionCompositionEffective } from './composition.js';
import type { createGitHubAccess } from '../../platform/github/index.js';
import type { Control, RetroOptions } from '../../control/index.js';

/**
 * The Retro Control registers by the operator's command: the `retro` block of the Factory definition, the executable repositories it serves,
 * in the configured order, and the repository outputs available to it. Absent without the block, and then no command registers a Retro.
 */
const retroOptions = (effective: {
  retro?: RetroOptions['settings'] | undefined;
  repositories: readonly { repository: string }[];
  triage: TriageAvailability;
  ticketSources: readonly TicketSourceConfiguration[];
}): RetroOptions | undefined =>
  effective.retro
    ? {
        settings: effective.retro,
        repositories: effective.repositories.map(item => item.repository),
        repositoryOutputs: retroRepositoryOutputs(effective),
        issueSources: retroIssueSources(effective),
      }
    : undefined;

/**
 * What the per-adapter runtime inventory tells the Operator. False when the start is refused: a retired adapter whose boot may
 * still run. An adapter whose MicroVMs could not be listed is named, and only its Slots stay closed.
 */
function reportInventory(
  unavailable: Awaited<ReturnType<typeof composeRuntimeInventory>>['unavailable'],
  refused: Awaited<ReturnType<typeof composeRuntimeInventory>>['refused'],
) {
  if (refused) {
    console.error(
      JSON.stringify({
        ...refused,
        message: `The ${refused.adapter} Sandbox adapter is no longer configured, but a boot of it may still run; storage was not opened. List the adapter in \`sandboxes\` again so the controller reconciles it, then retire it.`,
      }),
    );
    return false;
  }
  for (const item of unavailable ?? [])
    console.error(
      JSON.stringify({
        code: 'RUNTIME_INVENTORY_UNKNOWN',
        adapter: item.adapter,
        reason: item.code,
        detail: item.detail,
        message: `The ${item.adapter} adapter's MicroVMs could not be listed; nothing was terminated and its Slots stay closed. Restore the access (\`factory doctor\`) and restart the controller.`,
      }),
    );
  return true;
}

/**
 * How this Controller composes the Factory definition it validates, for the release it runs: the one composition of everything the
 * definition decides, over the installation's configuration — or a refusal, which makes the definition invalid like an error of the schema.
 * `access` creates the GitHub access of a definition (never a grant: the composition it reaches builds the ports). The composition module is
 * loaded when a definition is composed, so a start refused before that (storage, release) never loads it.
 */
const compositionFactory =
  (root: string, release: Awaited<ReturnType<typeof inspectRelease>>, access: typeof createGitHubAccess) =>
  async (effective: FactoryDefinitionEffective, triage: TriageAvailability) =>
    (await import('./composition.js')).composeFactoryDefinition({
      root,
      effective,
      triage,
      github: access({ root, ...effective.githubApp }),
      ...(release.release ? { release: release.release.release } : {}),
    });

/**
 * What Control uses of the definition in force: what its validation already composed, or — the installation's own factory.yaml, which no
 * branch tip decides — the same composition, run here. A refusal refuses the start: nothing of the definition is partially applied.
 */
async function definitionInForce(
  compose: typeof composeFactoryDefinition,
  composed: ComposedFactoryDefinition | undefined,
  effective: FactoryDefinitionCompositionEffective & { triage: TriageAvailability },
  root: string,
  github: ReturnType<typeof createGitHubAccess>,
  release: Awaited<ReturnType<typeof inspectRelease>>,
) {
  if (composed) return { status: 'composed' as const, composed };
  // The installation's own factory.yaml: its Triage is the one this reading already decided.
  return compose({ root, effective, triage: effective.triage, github, ...(release.release ? { release: release.release.release } : {}) });
}
/** The ports Control is opened with: the composed definition's access, and its Execution, Triage and Retro where the composition has them. */
const portsOf = (composed: ComposedFactoryDefinition) => ({
  access: composed.access,
  ...(composed.execution ? { execution: composed.execution } : {}),
  ...(composed.triage ? { triage: composed.triage } : {}),
  ...(composed.retroInvestigation ? { retroInvestigation: composed.retroInvestigation } : {}),
});
/** What the Operator reads of a tip that was not applied while the applied copy runs (without a copy, the refusal of the start says it). */
function reportFactoryDefinitionTip(report: FactoryDefinitionReport | undefined) {
  const tip = report?.tip;
  if (!report || !tip || report.commit === null) return;
  const branch = factoryDefinitionBranch(report);
  console.error(
    JSON.stringify(
      'unread' in tip
        ? {
            code: 'FACTORY_DEFINITION_BRANCH_UNREAD',
            reason: tip.unread,
            applied: report.commit,
            message: `${branch} was not read; the controller starts from the applied copy ${report.commit}.`,
          }
        : {
            code: 'FACTORY_DEFINITION_TIP_REFUSED',
            commit: tip.commit,
            errors: tip.errors,
            applied: report.commit,
            message: `The tip ${tip.commit} of ${branch} is invalid; the controller keeps the applied copy ${report.commit}.`,
          },
    ),
  );
}

/** The owner's exit code: a clean stop of the Operator, or a failure (a Factory definition is applied inside the run, never by stopping it). */
const exitCode = (end: Awaited<ReturnType<Control['run']>>) => (end.kind === 'clean' ? 0 : 1);

/**
 * The definition of a repository the run follows: the port Control asks at the end of each cycle, or nothing without a repository (the
 * installation's own factory.yaml is read only at the start). A start that applied no definition of a repository has no port.
 */
const liveDefinitionOf = (
  root: string,
  report: FactoryDefinitionReport | undefined,
  composed: ComposedFactoryDefinition,
  readTip: () => Promise<FactoryDefinitionTip>,
  compose: FactoryDefinitionComposer<ComposedFactoryDefinition>,
) => (report?.commit ? liveFactoryDefinition(root, { report: { ...report, commit: report.commit }, composed }, readTip, compose) : undefined);

async function own(root: string): Promise<number> {
  process.umask(0o077);
  const paths = await controllerPaths(root);
  await verifyControllerLock(paths.lockPath);
  // A distributed release must pass its checks (manifest, location, explicit selection, Node range, private directories)
  // BEFORE storage; a development checkout carries no release and composes no execution (EXECUTION_NOT_ENABLED).
  const release = await inspectRelease(paths.root, applicationRoot());
  const blocked = release.checks.filter(check => check.status === 'blocked');
  if (blocked.length > 0) {
    console.error(
      JSON.stringify({
        code: 'RELEASE_INVALID',
        checks: blocked.map(check => ({ id: check.id, message: check.message })),
        message: 'Run the release this installation selects; storage was not opened and nothing is repaired.',
      }),
    );
    return 2;
  }
  // Ticket 33: an interrupted upgrade, or a storage not in this release's operational format, is refused before the storage is opened.
  const pending = await upgradeBlocksStart(paths.root);
  if (pending) {
    console.error(JSON.stringify({ ...pending, message: 'The controller does not start during an incomplete upgrade; storage was not opened.' }));
    return 2;
  }
  const storage = await inspectStorage(paths.storagePath);
  if (storage.kind === 'storage' && storage.operational !== 'ready') {
    console.error(
      JSON.stringify({
        code: storage.operational === 'migration-required' ? 'STORAGE_MIGRATION_REQUIRED' : 'STORAGE_INCOMPATIBLE',
        format: storage.format,
        supported: storage.current,
        problems: storage.problems.map(problem => problem.code),
        message:
          storage.operational === 'migration-required'
            ? 'This release operates the storage only after the explicitly requested upgrade migration (`upgrade check`); nothing was written.'
            : 'This release cannot operate this storage; nothing was written. Keep the release that operates it.',
      }),
    );
    return 2;
  }
  // Loaded once the start is allowed: the Factory definition of a repository is read at the tip of its branch, through GitHub.
  const { createGitHubAccess } = await import('../../platform/github/index.js');
  const { readFactoryDefinitionTip, withFactoryDefinition } = await import('./factory-definition-tip.js');
  const composition = compositionFactory(paths.root, release, createGitHubAccess);
  // The composition of the definition is part of its validation: a tip it refuses is refused as an invalid tip.
  const validated = await readConfiguration(paths.root, {
    factoryDefinitionTip: (app, source) => readFactoryDefinitionTip(createGitHubAccess({ root: paths.root, ...app }), source),
    composeFactoryDefinition: composition,
  });
  if (!validated.configuration.valid) {
    console.error(
      JSON.stringify({
        code: 'CONFIGURATION_INVALID',
        errors: validated.configuration.errors,
        message: 'Complete the explicit configuration before starting the controller; storage was not opened.',
      }),
    );
    return 2;
  }
  reportFactoryDefinitionTip(validated.definition);
  try {
    const socket = await lstat(paths.endpoint);
    if (!socket.isSocket() || socket.uid !== process.getuid?.()) throw new Error('UNSAFE_SOCKET_PATH');
    await unlink(paths.endpoint); // Only an obsolete own socket, after exclusive ownership.
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
  }
  // Only a Pi session loads the pi SDK; a missing one refuses the start here, before the storage opens, not in the first Work.
  await (await import('../../workers/index.js')).resolvePiSdk();
  // Loaded once the start is allowed: the composition reaches Workers, module loading a refused start would pay.
  const { composeFactoryDefinition, composeRuntimeInventory, composeTriageDetails } = await import('./composition.js');
  const github = createGitHubAccess({ root: paths.root, ...validated.configuration.effective.githubApp });
  const inForce = await definitionInForce(composeFactoryDefinition, validated.composition, validated.configuration.effective, paths.root, github, release);
  if (inForce.status === 'refused') {
    console.error(
      JSON.stringify({ code: 'CONFIGURATION_UNSUPPORTED', reason: inForce.code, roles: inForce.roles, message: `${inForce.reason} Storage was not opened.` }),
    );
    return 2;
  }
  const composed = inForce.composed;
  const stop = new AbortController();
  const terminate = () => stop.abort();
  process.on('SIGINT', terminate);
  process.on('SIGTERM', terminate);
  onParentLost(() => {
    console.error(
      JSON.stringify({
        code: 'CONTROLLER_PARENT_LOST',
        message: 'The launcher process above the owner died; stopping administratively as on SIGTERM. Start `factory run` again to resume.',
      }),
    );
    terminate();
  });
  const effective = validated.configuration.effective;
  // The Factory definition of a repository: its branch tip is read again each polling cycle, and a valid new one becomes the definition in
  // force at the end of that cycle, with no pause and no restart.
  const report = validated.definition;
  // A new tip is read each cycle and composed before it is applied: the same composition its validation runs, over the installation's
  // configuration and the Triage the tip asks of this Host.
  // A valid reading is one over an installation's own configuration (an unreadable config.yaml has none).
  const composerInForce = definitionComposer(validated.installation!, createInvestigationHostProbe(), composition);
  const definition = report ? liveDefinitionOf(paths.root, report, composed, () => readFactoryDefinitionTip(github, report), composerInForce) : undefined;
  // Polling cadence comes only from the validated configuration (default 60 s); no reload or per-Work override.
  // Host inventory of own runtime resources, after the lock and before the storage opens (attributed, never ignored).
  // Repair-free reconciliation of host Git caches a dead owner left in preparation (proved quiescent + read-only verified, else kept blocked).
  // Each configured adapter is inventoried by its own means (the Lambda account by the installation tag).
  const { runtimeInventory, unavailable, refused } = await composeRuntimeInventory({ root: paths.root, effective });
  if (!reportInventory(unavailable, refused)) return 2;
  // The unit's liveness: `READY=1` once this start ended and the controller answers, `WATCHDOG=1` at the end of every polling cycle.
  const heartbeat = createServiceHeartbeat();
  const control = await openControl({
    storagePath: paths.storagePath,
    runtimeInventory,
    // Executable repositories are Ticket origins; dependency-only repositories are read solely for native blocked_by.
    ...portsOf(composed),
    polling: { intervalSeconds: effective.pollingSeconds, heartbeat: () => heartbeat.watchdog() },
    triageDetails: composeTriageDetails(paths.root),
    // The Retro exists only with its block: the served repositories are the executable ones, in the configured order.
    retro: retroOptions(effective),
    definition,
  });
  const status = await control.inspect({ kind: 'status' });
  if (!('controller_run_id' in status)) throw new Error('INVALID_CONTROL_STATUS');
  const runId = status.controller_run_id;
  const running = control.run(stop.signal);
  let server;
  try {
    server = await serveControl(paths.endpoint, withFactoryDefinition(control, definition), runId, () => stop.abort());
    heartbeat.ready();
    return exitCode(await running);
  } finally {
    await server?.close();
    stop.abort();
    await running;
    process.off('SIGINT', terminate);
    process.off('SIGTERM', terminate);
  }
}
try {
  process.exitCode = await own(process.argv[2] ?? '.');
} catch (error) {
  console.error(
    JSON.stringify({
      code: 'CONTROLLER_START_FAILED',
      ...startFailureCause(error),
      message: 'Exclusive private storage and compatible persistence are required; no automatic repair.',
    }),
  );
  process.exitCode = 3;
}
