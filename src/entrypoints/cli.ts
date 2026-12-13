import { resolve } from 'node:path';
import { realpath } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import type { Socket } from 'node:net';
import { fileURLToPath } from 'node:url';
import { connect, protocolVersion, type Envelope } from '../protocol/index.js';
import { pathToFileURL } from 'node:url';
import { triageUsage } from './triage-cli-arguments.js';
import { isTriageCommand, triageCommand } from './triage-cli.js';
import { retroUsage } from './retro-cli-arguments.js';
import { isRetroCommand, retroCommand } from './retro-cli.js';
import { releaseInstallationRoot, releaseNodeRefusal } from './release.js';
import { commandPayload, confirmationExitCode, exitCode, isMutable, parseCommand, shouldConfirm, type ParsedCommand } from './cli-arguments.js';

const usage =
  'factory <setup|doctor|cleanup-images [<image name>] [--yes]|alert <unit>|definition validate <factory.yaml>|run|web|status|list [--cursor <n> --limit <n>]|show <work> [--cursor <n> --limit <n>]|history <work>|logs <work> [--after <capture>] [--read <capture> [--offset <n>]]|usage [<work>]|question <id>|pause|unpause|answer <question> <text>|grant <work> (--corrections <n>|--recoveries <n>|--continuations <n>|--cost <usd>)|update-scope <work> --reason <text>|authorize-readiness <work> --reason <text>|repair <work> --reason <text>|reevaluate-publication <work> --reason <text>|cancel <work>|resume <work> [--override-blocked-recovery <reference> --request-id <id>|--new-review-round --request-id <id>|--retry-blocked-start <code> [--remedy recreate-artifact-seed] --request-id <id>]|reopen <work>|new <owner/repo#number> [--keep-predecessor-pr]|cleanup <work> --select <logs,sessions,environment,remote-branch> [--yes]|cleanup-confirm <work> <plan>|forget <work> [--yes]|forget-confirm <work> <plan>|request <id>|' +
  triageUsage +
  `|${retroUsage}` +
  '|upgrade <check|apply|status|resume|rollback> [--migrate <id>]> [--root <installation>] [--json] [--request-id <id>] [doctor --authenticated] [setup --service [--service-directory <absolute dir>]] [history|logs: --execution <id> --role <builder|standards|spec> --limit <n>; history: --cursor <n>]; factory login [--harness claude-code|--provider opencode-go] --root <canonical-absolute-installation> [--api-key (claude-code only)]';
const upgradeUsage =
  'factory upgrade <check|apply|status|resume|rollback> [--root <installation>] [--migrate <migration id>[,<next id>...]] — run with the NEW release: ' +
  'node <root>/releases/<id>/dist/src/entrypoints/cli.js upgrade ... (the host `node`, in the range the new release declares)';

async function exchange(root: string, kind: 'inspect' | 'accept', payload: Envelope['payload'], id: string, runId: string | null) {
  const endpoint = resolve(await realpath(root), 'run', 'control.sock');
  const channel = await connect(endpoint, 'local-operator');
  // `access` and `triage complete` read or write a tracker before they answer.
  const timeout = setTimeout(() => channel.close(), payload.kind === 'access' || payload.operation === 'triage-complete' ? 120000 : 5000);
  try {
    await channel.send({ protocol_version: protocolVersion, controller_run_id: runId, message_id: id, reply_to: null, kind, payload });
    for await (const response of channel.messages) {
      if (response.reply_to !== id || !response.controller_run_id) throw new Error('INVALID_RESPONSE');
      return response;
    }
    throw new Error('CONNECTION_LOST');
  } finally {
    clearTimeout(timeout);
    channel.close();
  }
}

async function operational(root: string, parsed: ParsedCommand) {
  const { command, requested, json } = parsed;
  const mutable = isMutable(command);
  const id = parsed.requestId ?? randomUUID();
  // Present identity BEFORE sending; stdout remains a single machine-readable result.
  if (mutable) console.error(JSON.stringify({ code: 'REQUEST_IDENTIFIED', request_id: id }));
  try {
    const status = await exchange(root, 'inspect', { kind: 'status' }, randomUUID(), null);
    if (status.kind !== 'view') throw new Error('INVALID_RESPONSE');
    const response =
      command === 'status'
        ? status
        : await exchange(root, mutable ? 'accept' : 'inspect', commandPayload(parsed, id), mutable ? id : randomUUID(), status.controller_run_id);
    // `--yes` (automation): the plan is shown and then confirmed by a second request with its own identity; the controller performs exactly the
    // same revalidation as for a separate `cleanup-confirm` (nothing is skipped).
    const plan = shouldConfirm(parsed, response);
    if (plan !== null) {
      const confirmId = `${id}-confirm`;
      console.error(JSON.stringify({ code: 'REQUEST_IDENTIFIED', request_id: confirmId }));
      const confirmation = await exchange(
        root,
        'accept',
        {
          request_id: confirmId,
          operation: command === 'forget' ? 'forget-confirm' : 'cleanup-confirm',
          work_id: requested!,
          plan_id: plan,
          origin: 'local-cli',
        },
        confirmId,
        status.controller_run_id,
      );
      console.log(JSON.stringify({ plan: response.payload, confirmation: confirmation.payload }, null, json ? undefined : 2));
      return confirmationExitCode(confirmation);
    }
    console.log(json ? JSON.stringify(response.payload) : JSON.stringify(response.payload, null, 2));
    return exitCode(response);
  } catch {
    console.error(
      JSON.stringify({
        code: mutable ? 'REQUEST_INDETERMINATE' : 'CONTROLLER_UNAVAILABLE',
        ...(mutable ? { request_id: id } : {}),
        scope: mutable ? 'request' : 'installation',
        outcome: mutable ? 'indeterminate' : 'unavailable',
        message: mutable
          ? 'Query or repeat this same request identity and content; do not invent a replacement ID.'
          : 'Start the controller; operational inspection never opens SQLite offline.',
        nextStep: mutable
          ? `factory request ${id}`
          : 'Start the controller (`factory run` or its service) and repeat the query; unavailability is not an empty result.',
      }),
    );
    return mutable ? 4 : 3;
  }
}

/** Runs the controller (`run`, `upgrade`) or the Painel (`web`) in its own process, so this CLI never loads their import graph. */
async function launch(root: string, upgrade?: string[], entry: './controller.js' | './dashboard.js' = './controller.js'): Promise<number> {
  // fd 3: the child's parent pipe; the controller launcher stops its owner when this process dies (onParentLost).
  const child = spawn(process.execPath, [fileURLToPath(new URL(entry, import.meta.url)), root, ...(upgrade ? ['upgrade', ...upgrade] : [])], {
    stdio: ['inherit', 'inherit', 'inherit', 'pipe'],
  });
  (child.stdio[3] as Socket).unref();
  const terminate = () => child.kill('SIGTERM');
  const interrupt = () => child.kill('SIGINT');
  process.on('SIGTERM', terminate);
  process.on('SIGINT', interrupt);
  try {
    return await new Promise<number>((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', code => resolve(code ?? 1));
    });
  } finally {
    process.off('SIGTERM', terminate);
    process.off('SIGINT', interrupt);
  }
}

/** The installation root of `<command> --root <root>`, or undefined after reporting the refusal. */
function loginRoot(args: string[], installation: string | undefined): string | undefined {
  // Strict explicit root only; never accept an auth file, provider, key value, JSON
  // output, environment/profile default or silently canonicalize aliases.
  const root = args[2];
  if (args.length === 3 && args[1] === '--root' && root?.startsWith('/') && resolve(root) === root && (installation === undefined || root === installation))
    return root;
  console.error(JSON.stringify({ code: installation !== undefined && root !== installation ? 'RELEASE_ROOT_MISMATCH' : 'INVALID_ARGUMENTS' }));
  return undefined;
}

/**
 * `login --root <root>` is the Pi login; `login --harness claude-code --root <root> [--api-key]`, the Claude Code one;
 * `login --provider opencode-go --root <root>`, the API key of opencode-go.
 */
async function login(args: string[], installation: string | undefined): Promise<number> {
  const { kind, rootArguments } = loginKind(args);
  const root = loginRoot(rootArguments, installation);
  if (root === undefined) return 2;
  const { claudeCodeLogin, firstHumanLogin, opencodeGoLogin } = await import('./setup.js');
  if (kind === 'opencode-go') return opencodeGoLogin(root);
  if (kind === 'pi') return firstHumanLogin(root);
  return claudeCodeLogin(root, kind === 'claude-code-api-key' ? 'api-key' : 'subscription-token');
}
/** Which login the arguments ask for, and what remains of them: `<word> --root <root>`, the Pi login's own shape. */
function loginKind(args: string[]) {
  if (args[1] === '--provider' && args[2] === 'opencode-go') return { kind: 'opencode-go' as const, rootArguments: args.slice(2) };
  if (args[1] !== '--harness' || args[2] !== 'claude-code') return { kind: 'pi' as const, rootArguments: args };
  const apiKey = args.at(-1) === '--api-key';
  return { kind: apiKey ? ('claude-code-api-key' as const) : ('claude-code' as const), rootArguments: args.slice(2, apiKey ? -1 : undefined) };
}

/** The doctor's line of the Slots of each adapter of a valid configuration, in the Operator's order. */
function sandboxSlots(configuration: { valid: false } | { valid: true; effective: { sandboxes: readonly { adapter: string; concurrency: number }[] } }) {
  if (!configuration.valid) return '';
  return `Sandboxes: ${configuration.effective.sandboxes.map(item => `${item.adapter} ${item.concurrency} Slot${item.concurrency === 1 ? '' : 's'}`).join(', ')}\n`;
}

/** One line per configuration error: its code, the file when it names one, its path and its message; never a value. */
const errorLines = (errors: readonly { code: string; path: string; file?: string; message?: string }[]) =>
  errors.map(error => `${error.code}: ${error.file ? `${error.file} ` : ''}${error.path}${error.message ? ` — ${error.message}` : ''}`).join('\n');

/** `definition validate <file>`: the installation's validator over a factory.yaml; it writes, applies and asks the controller nothing. */
async function validateDefinition(root: string, file: string, json: boolean): Promise<number> {
  const { readFactoryDefinition } = await import('./configuration.js');
  const definition = await readFactoryDefinition(root, file);
  const report = definition.valid
    ? { code: 'FACTORY_DEFINITION_VALID', file, root }
    : { code: 'FACTORY_DEFINITION_INVALID', file, root, errors: definition.errors };
  console.log(
    json
      ? JSON.stringify(report)
      : definition.valid
        ? `${report.code}: ${file} is valid for this Release and this Installation (${root}).`
        : `${report.code}: ${file}\n${errorLines(definition.errors)}`,
  );
  return definition.valid ? 0 : 2;
}

/** The command families with their own tables (`triage-cli.ts`, `retro-cli.ts`), or null for the installation's own table. */
const ownCommandLine = async (args: string[], deps: { installation: string | undefined; exchange: typeof exchange }): Promise<number | null> => {
  if (isTriageCommand(args[0])) return triageCommand(args, deps);
  if (isRetroCommand(args[0])) return retroCommand(args, deps);
  return null;
};

export async function main(args: string[]): Promise<number> {
  if (args.length === 1 && args[0] === '--help') {
    console.log(usage);
    return 0;
  }
  const command = args[0];
  const installation = releaseInstallationRoot();
  // `triages` and `triage ...` have their own command table (triage-cli.ts).
  // `triages`/`triage ...` and `retros`/`retro ...` have command tables of their own.
  const own = await ownCommandLine(args, { installation, exchange });
  if (own !== null) return own;
  if (command === 'login') return login(args, installation);
  // Ticket 33: `upgrade <check|apply|status|resume|rollback> [--migrate <id>]`, run by the NEW release under the canonical-storage lock.
  if (command === 'upgrade') {
    const sub = args[1];
    const rest = args.slice(2);
    let upgradeRoot = installation ?? resolve('.');
    if (rest[0] === '--root' && rest[1]) {
      upgradeRoot = resolve(rest[1]);
      rest.splice(0, 2);
    }
    const migrate =
      rest.length === 2 && rest[0] === '--migrate' && /^[a-z0-9-]{1,64}(,[a-z0-9-]{1,64}){0,7}$/.test(rest[1]!) && (sub === 'apply' || sub === 'check');
    if (!['check', 'apply', 'status', 'resume', 'rollback'].includes(sub ?? '') || (rest.length && !migrate)) {
      console.error(JSON.stringify({ code: 'INVALID_ARGUMENTS', message: upgradeUsage }));
      return 2;
    }
    if (installation !== undefined && (await realpath(upgradeRoot).catch(() => upgradeRoot)) !== installation) {
      console.error(JSON.stringify({ code: 'RELEASE_ROOT_MISMATCH', message: 'This release serves only its own installation root.' }));
      return 2;
    }
    try {
      const code = await launch(upgradeRoot, [sub!, ...rest]);
      if (code === 73)
        console.error(
          JSON.stringify({ code: 'CONTROLLER_RUNNING', message: 'Stop the controller (paused, clean exit) before upgrading; the lock is never taken over.' }),
        );
      return code;
    } catch {
      console.error(JSON.stringify({ code: 'LOCAL_IO_FAILED', message: 'Check installation paths, types and permissions; no automatic repair.' }));
      return 2;
    }
  }
  const parsed = parseCommand(args, installation !== undefined);
  if (!parsed) {
    console.error(JSON.stringify({ code: 'INVALID_ARGUMENTS', message: usage }));
    return 2;
  }
  // A release serves exactly its own installation root (releases/<id> of it); a development checkout uses --root or the cwd.
  const root = parsed.root !== undefined ? resolve(parsed.root) : (installation ?? resolve('.'));
  const { json, service, serviceDirectory, authenticated } = parsed;
  if (installation !== undefined && (await realpath(root).catch(() => root)) !== installation) {
    console.error(
      JSON.stringify({
        code: 'RELEASE_ROOT_MISMATCH',
        message: "This release serves only its own installation root; use that root's launcher. No relocation by copy.",
      }),
    );
    return 2;
  }
  try {
    // The commands that reach neither the controller nor setup's Workers.
    const own: Record<string, () => Promise<number>> = {
      run: () => launch(root),
      web: () => launch(root, undefined, './dashboard.js'),
      definition: () => validateDefinition(root, resolve(parsed.definitionFile!), json),
      // The alert unit generated by `setup --service` runs this when the controller's unit is `failed`: it reads the installation's own
      // files and journal, never the controller.
      alert: async () => (await import('./alert.js')).alert(root, parsed.requested!),
    };
    if (Object.hasOwn(own, parsed.command)) return await own[parsed.command]!();
    if (command !== 'setup' && command !== 'doctor' && command !== 'cleanup-images') {
      return await operational(root, parsed);
    }
    if (command === 'cleanup-images') {
      const { cleanupImages, imageCleanupExitCode, imageCleanupText } = await import('./image-cleanup.js');
      const report = await cleanupImages(root, { image: parsed.imageName, confirm: parsed.imagesConfirmed });
      console.log(json ? JSON.stringify(report) : imageCleanupText(report));
      return imageCleanupExitCode(report);
    }
    // Loaded on demand: setup and doctor reach Workers, module loading every `run` or query would pay.
    const { setup, setupService, resolvePiSdk } = await import('./setup.js');
    // The pi SDK is resolved, never loaded: setup and doctor fail on a missing one as when they loaded it.
    await resolvePiSdk();
    const { doctor } = await import('./doctor.js');
    if (command === 'doctor' && authenticated) return await operational(root, parsed);
    if (command === 'doctor') {
      const report = await doctor(root);
      const errors = !report.configuration.valid ? errorLines(report.configuration.errors) + '\n' : '';
      console.log(
        json
          ? JSON.stringify(report)
          : `${report.code} (${report.scope})\nRoot: ${report.paths.root}\nNode: ${report.versions.node}\n${sandboxSlots(report.configuration)}${errors}` +
              report.checks.map(check => `${check.id}: ${check.status} — ${check.message} Next: ${check.nextStep}`).join('\n'),
      );
      if (report.code === 'RELEASE_INVALID') return 3;
      return report.configuration.valid ? (report.code === 'PREREQUISITES_MISSING' ? 3 : 0) : 2;
    }
    const prepared = await setup(root);
    let unit: Awaited<ReturnType<typeof setupService>> | undefined;
    if (service) {
      try {
        unit = await setupService(prepared.root, serviceDirectory);
      } catch (error) {
        const code =
          error instanceof Error && ['SERVICE_UNIT_CONFLICT', 'SERVICE_PATH_UNSUPPORTED'].includes(error.message) ? error.message : 'SERVICE_DEFINITION_FAILED';
        console.error(
          JSON.stringify({ code, message: 'Existing unit definitions are never overwritten; inspect it explicitly. Nothing was started or enabled.' }),
        );
        return 2;
      }
    }
    const result = {
      code: 'SETUP_PREPARED',
      ...prepared,
      ...(unit
        ? {
            service: {
              ...unit,
              registered: false,
              nextStep: `Administrator: systemctl --user daemon-reload && systemctl --user start ${unit.unit} (same lock as the foreground run); the Painel's ${unit.dashboard.unit} starts on its own, in any order.`,
            },
          }
        : {}),
      diagnostics: await doctor(prepared.root),
    };
    console.log(
      json
        ? JSON.stringify(result)
        : `Prepared ${result.root}; created: ${result.created.join(', ') || 'none'}.${unit ? ` Service definitions ${unit.state}: ${unit.path}, ${unit.alert.unit} ${unit.alert.state}, ${unit.dashboard.state}: ${unit.dashboard.path} (not started).` : ''}\n${result.diagnostics.code}: preparation is not runtime qualification. Run doctor --json for details.`,
    );
    return 0;
  } catch {
    console.error(JSON.stringify({ code: 'LOCAL_IO_FAILED', message: 'Check installation paths, types and permissions; no automatic repair.' }));
    return 2;
  }
}

/**
 * A release runs only on a Node in its declared range, before any command. `doctor` is exempt, so it can show `release:node` blocked, and
 * so is `alert`, so the reason a refused start leaves in the journal reaches the webhook even when the Node itself is the reason.
 */
async function entry(args: string[]): Promise<number> {
  const refusal = args[0] === 'doctor' || args[0] === 'alert' ? undefined : await releaseNodeRefusal();
  if (!refusal) return main(args);
  console.error(JSON.stringify(refusal));
  return 3;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exitCode = await entry(process.argv.slice(2));
}
