import { lstat, mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { userInfo } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { openSync, closeSync, writeSync, constants } from 'node:fs';
import { isatty } from 'node:tty';
import { createRecords } from '../records/index.js';
import { declaredPollingSeconds, defaultPollingSeconds } from './configuration-schema.js';
import { tolerantDocument } from './configuration-document.js';
import { spawn } from 'node:child_process';
import {
  claudeCodeEnvironment,
  claudeCodeExecutable,
  firstFactoryOAuthLogin,
  saveClaudeCodeCredential,
  saveOpencodeGoCredential,
  type ClaudeCodeCredential,
} from '../workers/index.js';
// The CLI reaches Workers only through setup: the pi SDK check of setup and doctor.
export { resolvePiSdk } from '../workers/index.js';

const directories = ['releases', 'credentials', 'data', 'environments', 'run'];
const initialConfiguration = `# The Installation configuration: complete the GitHub App and the Sandbox adapter before operation.
# The Factory definition (models, repositories, Ticket sources) is in factory.yaml. Never put secret values in this file.
schemaVersion: 5
githubApp:
  appId: null
  privateKeyFile: credentials/github-app.pem
sandboxes:
  - adapter: lambda
    concurrency: 1
    schemaVersion: 1
    awsProfile: null
    installation: null
`;
const initialDefinition = `# The Factory definition: complete explicit models before operation.
# No repositories or Ticket sources are authorized by setup. Never put secret values in this file.
schemaVersion: 1
models:
  builder: { provider: null, model: null }
  standards: { provider: null, model: null }
  spec: { provider: null, model: null }
  triager: { provider: null, model: null }
repositories: []
ticketSources: []
`;
const files = { 'config.yaml': initialConfiguration, 'factory.yaml': initialDefinition };

export async function setup(root: string): Promise<{ root: string; created: string[] }> {
  await mkdir(root, { recursive: true, mode: 0o700 });
  const canonicalRoot = await realpath(root);
  // Preflight every known path before creating children; never follow/repair unknown content.
  for (const name of [...directories, ...Object.keys(files)]) {
    try {
      const info = await lstat(join(canonicalRoot, name));
      if (info.isSymbolicLink() || (name in files ? !info.isFile() : !info.isDirectory())) {
        throw new Error(`Unsafe installation path: ${name}`);
      }
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
    }
  }
  const created: string[] = [];
  for (const name of directories) {
    try {
      await mkdir(join(canonicalRoot, name), { mode: 0o700 });
      created.push(name);
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error;
      const existing = await lstat(join(canonicalRoot, name));
      if (!existing.isDirectory() || existing.isSymbolicLink()) throw new Error(`Unsafe installation path: ${name}`);
    }
  }
  return { root: canonicalRoot, created: [...created, ...(await createFiles(canonicalRoot))] };
}

/** Writes each initial file the installation lacks, never replacing one; the names of the files written. */
async function createFiles(root: string): Promise<string[]> {
  const created: string[] = [];
  for (const [name, text] of Object.entries(files)) {
    try {
      await writeFile(join(root, name), text, { flag: 'wx', mode: 0o600 });
      created.push(name);
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error;
    }
  }
  return created;
}

// The watchdog tolerates three polling intervals of silence (one slow cycle is no failure), and never drops under 5 min: the interval is
// the operator's, the patience is the unit's.
const watchdogPollingIntervals = 3;
const minimumWatchdogSeconds = 300;
// A crash restarts the controller after 5 s; five crashes within 10 min are a defect, not a transient failure, and the unit stays `failed`.
const restartSeconds = 5;
const startLimitIntervalSec = 600;
const startLimitBurst = 5;

/** The unit's `WatchdogSec` in seconds: silence of three polling intervals, never below the safe minimum of 5 min. */
function watchdogSeconds(pollingSeconds: number): number {
  return Math.max(minimumWatchdogSeconds, pollingSeconds * watchdogPollingIntervals);
}

/** The units `setup --service` writes for an installation, all named by the same hash of its root. */
function unitNames(root: string) {
  const hash = createHash('sha256').update(root).digest('hex').slice(0, 12);
  return {
    controller: `software-factory-${hash}.service`,
    alert: `software-factory-alert-${hash}.service`,
    dashboard: `software-factory-web-${hash}.service`,
  };
}

/**
 * Optional controller user service, written ONLY on explicit request (`setup --service`) and never started, enabled or reloaded:
 * registration with systemd stays an explicit administrator step. It runs the SAME installation launcher as the foreground `factory run`,
 * hence the same controller and stable storage lock; it grants no extra privilege (workers never get host administration). It restarts
 * after a crash, never after a refused start, kills and restarts a controller that stops completing cycles (`WatchdogSec`), and starts
 * the alert unit when it enters `failed`.
 */
export function serviceDefinition(root: string, pollingSeconds = defaultPollingSeconds) {
  const path = servicePath(root);
  const { controller: unit, alert } = unitNames(root);
  const watchdog = watchdogSeconds(pollingSeconds);
  const text = `# Generated by \`factory setup --service\` for ${root}. Not started or enabled by setup.
# Register explicitly: systemctl --user daemon-reload && systemctl --user start ${unit}
# WatchdogSec: three polling intervals (${pollingSeconds} s), never below 5 min; the controller signals every completed cycle.
[Unit]
Description=Software Factory controller (${root})
StartLimitIntervalSec=${startLimitIntervalSec}
StartLimitBurst=${startLimitBurst}
OnFailure=${alert}

[Service]
Type=notify
NotifyAccess=all
WorkingDirectory=${root}
${path}
ExecStart=${root}/factory run
KillMode=mixed
KillSignal=SIGTERM
TimeoutStartSec=${watchdog}
TimeoutStopSec=120
Restart=on-failure
RestartSec=${restartSeconds}
RestartPreventExitStatus=2 3 73
WatchdogSec=${watchdog}
UMask=0077
NoNewPrivileges=yes

[Install]
WantedBy=default.target
`;
  return { unit, text };
}

const safePath = (path: string) => /^\/[A-Za-z0-9._/-]+$/.test(path) && !path.includes('//') && !path.split('/').some(part => part === '.' || part === '..');

/**
 * The service finds the Node that ran `setup --service` (a version manager's included), then the system PATH. Moving that Node
 * means running the setup again. A root or Node directory a unit file cannot carry unquoted is refused.
 */
function servicePath(root: string, node = dirname(process.execPath)) {
  if (!safePath(root) || !safePath(node)) throw new Error('SERVICE_PATH_UNSUPPORTED');
  return `Environment=PATH=${node}:/usr/local/bin:/usr/bin:/bin`;
}

/**
 * The alert unit the controller's `OnFailure=` starts: it runs `factory alert <controller unit>`, which reads the installation's own
 * config.yaml and journal and posts the reason in the webhook the installation declares. It runs once and is neither restarted nor
 * watched; the reason it could not alert reaches the journal on its stderr.
 */
export function alertServiceDefinition(root: string) {
  const { controller, alert } = unitNames(root);
  const text = `# Generated by \`factory setup --service\` for ${root}. Not started or enabled by setup.
# The controller's OnFailure= starts it when that unit enters \`failed\`; it posts the reason in the webhook config.yaml declares.
[Unit]
Description=Software Factory alert (${root})

[Service]
Type=oneshot
WorkingDirectory=${root}
${servicePath(root)}
ExecStart=${root}/factory alert ${controller}
UMask=0077
NoNewPrivileges=yes
`;
  return { unit: alert, text };
}

/** The Painel's user service, next to the controller's (same hash). It restarts after any exit, including a release swap, and needs no controller. */
export function dashboardServiceDefinition(root: string) {
  const unit = unitNames(root).dashboard;
  const text = `# Generated by \`factory setup --service\` for ${root}. Not started or enabled by setup.
# Register explicitly: systemctl --user daemon-reload && systemctl --user start ${unit}
[Unit]
Description=Software Factory Painel (${root})
StartLimitIntervalSec=0

[Service]
Type=exec
WorkingDirectory=${root}
${servicePath(root)}
ExecStart=${root}/factory web
Restart=on-failure
RestartSec=5
UMask=0077
NoNewPrivileges=yes

[Install]
WantedBy=default.target
`;
  return { unit, text };
}

/** The account's standard systemd user unit directory, from the account database (passwd), never from HOME or XDG_CONFIG_HOME. */
export function standardServiceDirectory(): string {
  return join(userInfo().homedir, '.config', 'systemd', 'user');
}

type WrittenUnit = { unit: string; path: string; state: 'created' | 'preserved' };

/**
 * The polling interval the installation declares now; `setup --service` runs beside an incomplete or invalid document, and keeps the
 * default. It reads the document exactly as the rest of the installation does, so a `config.yaml` that is not a regular file of the root
 * is no document at all here either.
 */
async function installedPollingSeconds(root: string): Promise<number> {
  const read = await tolerantDocument(join(root, 'config.yaml'));
  return read === undefined ? defaultPollingSeconds : declaredPollingSeconds(read.document);
}

/** Writes the controller unit, the alert unit it starts on failure and then the Painel's; each one an installation already has is preserved. */
export async function setupService(root: string, directory?: string): Promise<WrittenUnit & { alert: WrittenUnit; dashboard: WrittenUnit }> {
  const controller = serviceDefinition(root, await installedPollingSeconds(root));
  // Explicit absolute directory (operator/tests) or the account's standard systemd user path; never an environment-selected one.
  if (directory !== undefined && (!isAbsolute(directory) || resolve(directory) !== directory)) throw new Error('SERVICE_DIRECTORY_UNSUPPORTED');
  const target = directory ?? standardServiceDirectory();
  await mkdir(target, { recursive: true, mode: 0o700 });
  return {
    ...(await writeUnit(target, controller)),
    alert: await writeUnit(target, alertServiceDefinition(root)),
    dashboard: await writeUnit(target, dashboardServiceDefinition(root)),
  };
}

async function writeUnit(target: string, { unit, text }: { unit: string; text: string }): Promise<WrittenUnit> {
  const path = join(target, unit);
  try {
    await writeFile(path, text, { flag: 'wx', mode: 0o600 });
    return { unit, path, state: 'created' };
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error;
    const existing = await lstat(path);
    // An existing definition is never overwritten: identical is preserved, anything else is an explicit conflict.
    if (!existing.isFile() || existing.isSymbolicLink() || (await readFile(path, 'utf8')) !== text) throw new Error('SERVICE_UNIT_CONFLICT');
    return { unit, path, state: 'preserved' };
  }
}

/** Human-only terminal adapter. No authorization URLs go through process stdio,
 * Records, JSONL or sessions; no browser opener and no input/code capture. */
export async function firstHumanLogin(root: string): Promise<number> {
  let terminal: number | undefined;
  const controller = new AbortController();
  const cancel = () => controller.abort();
  try {
    if (process.stdin.isTTY !== true) throw new Error('TTY_REQUIRED');
    terminal = openSync('/dev/tty', constants.O_WRONLY | constants.O_NOCTTY);
    if (!isatty(terminal)) throw new Error('TTY_REQUIRED');
    const fd = terminal;
    process.on('SIGINT', cancel);
    process.on('SIGTERM', cancel);
    const records = await createRecords({ root }); // Register-only: no events/session/output capture.
    await firstFactoryOAuthLogin({
      factoryRoot: root,
      records,
      signal: controller.signal,
      tty: {
        isTTY: true,
        authorizationURL(url) {
          writeSync(fd, `Open this authorization URL in your browser on this host. Do not paste codes or URLs here.\n${url}\n`);
        },
      },
    });
    writeSync(fd, 'Factory OAuth credential created. Model access and runtime operation are not qualified.\n');
    return 0;
  } catch {
    // Never serialize any native error, cause, stack, URL or response body.
    if (terminal !== undefined) {
      try {
        writeSync(terminal, 'Factory OAuth login unavailable. No automatic repair or retry.\n');
      } catch {
        /* Closed. */
      }
    }
    return 2;
  } finally {
    process.off('SIGINT', cancel);
    process.off('SIGTERM', cancel);
    if (terminal !== undefined) {
      try {
        closeSync(terminal);
      } catch {
        /* Never expose raw terminal errors. */
      }
    }
  }
}

/**
 * `factory login --harness claude-code`: for a subscription token, runs the release binary's `setup-token` on the operator's terminal,
 * never reading its output; then takes the pasted value without echo, checks its format and saves the installation's credential file.
 * Nothing is renewed: when the credential expires or is revoked, the operator runs the login again.
 */
export async function claudeCodeLogin(root: string, type: ClaudeCodeCredential['type']): Promise<number> {
  const { stdin: input, stdout: output } = process;
  if (!input.isTTY || !output.isTTY) {
    console.error(JSON.stringify({ code: 'TTY_REQUIRED' }));
    return 2;
  }
  try {
    if (type === 'subscription-token') {
      const code = await new Promise<number | null>((resolve, reject) => {
        const child = spawn(claudeCodeExecutable(), ['setup-token'], { stdio: 'inherit', env: { ...process.env, ...claudeCodeEnvironment } });
        child.once('error', reject);
        child.once('exit', resolve);
      });
      if (code !== 0) throw new Error('CLAUDE_CODE_SETUP_TOKEN_FAILED');
    }
    const value = await readHidden(
      input,
      output,
      `Paste the Claude Code ${type === 'api-key' ? 'API key' : 'subscription token'} (it is not shown), then press Enter: `,
      'CLAUDE_CODE_LOGIN_CANCELLED',
    );
    output.write('\n');
    await saveClaudeCodeCredential(root, type, value);
    output.write(`Claude Code credential saved (${type}). It is never renewed: when it expires or is revoked, run this login again.\n`);
    return 0;
  } catch (error) {
    // Only our own codes are shown: no native message can carry the value.
    const code = error instanceof Error && /^CLAUDE_CODE_[A-Z_]+$/.test(error.message) ? error.message : 'CLAUDE_CODE_LOGIN_FAILED';
    output.write(`\n${code}: no credential saved.\n`);
    return 2;
  }
}

/**
 * `factory login --provider opencode-go`: takes the OpenCode Go API key pasted on the operator's terminal without echo, checks its format and
 * saves the installation's credential file. Nothing is renewed: when the key is revoked, the operator runs the login again.
 */
export async function opencodeGoLogin(root: string): Promise<number> {
  const { stdin: input, stdout: output } = process;
  if (!input.isTTY || !output.isTTY) {
    console.error(JSON.stringify({ code: 'TTY_REQUIRED' }));
    return 2;
  }
  try {
    const value = await readHidden(input, output, 'Paste the OpenCode Go API key (it is not shown), then press Enter: ', 'OPENCODE_GO_LOGIN_CANCELLED');
    output.write('\n');
    await saveOpencodeGoCredential(root, value);
    output.write('OpenCode Go API key saved. Its acceptance by the API is not tested here: `factory doctor` checks the file, the first Execution the key.\n');
    return 0;
  } catch (error) {
    // Only our own codes are shown: no native message can carry the value.
    const code = error instanceof Error && /^OPENCODE_GO_[A-Z_]+$/.test(error.message) ? error.message : 'OPENCODE_GO_LOGIN_FAILED';
    output.write(`\n${code}: no credential saved.\n`);
    return 2;
  }
}

/** One line from the terminal in raw mode, set before the prompt shows, so nothing is echoed. Bracketed-paste markers are dropped; Ctrl-C or Ctrl-D cancels with `cancelled`. */
function readHidden(input: NodeJS.ReadStream, output: NodeJS.WriteStream, prompt: string, cancelled: string): Promise<string> {
  return new Promise((resolve, reject) => {
    let value = '';
    const finish = (settle: () => void) => {
      input.off('data', onData);
      input.setRawMode(false);
      input.pause();
      settle();
    };
    const onData = (chunk: Buffer) => {
      for (const character of chunk.toString('utf8').replace(/\x1b\[20[01]~/g, '')) {
        if (character === '\r' || character === '\n') return finish(() => resolve(value.trim()));
        if (character === '\x03' || character === '\x04') return finish(() => reject(new Error(cancelled)));
        value = character === '\x7f' || character === '\b' ? value.slice(0, -1) : value + character;
      }
    };
    input.setRawMode(true);
    input.on('data', onData);
    input.resume();
    output.write(prompt);
  });
}
