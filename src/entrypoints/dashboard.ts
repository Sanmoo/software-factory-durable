import { createHash } from 'node:crypto';
import { lstat, readFile, realpath } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { basename, join, resolve } from 'node:path';
import { parseDocument } from 'yaml';
import { refreshSeconds, serveDashboard } from '../dashboard/index.js';
import { dashboardSchema, isLoopback, readDashboardPassword, type DashboardConfiguration } from './dashboard-configuration.js';
import { applicationRoot, releaseInstallationRoot } from './release.js';

// `factory web`: the composition root of the Painel. It reads only the `dashboard` block of config.yaml (once, at start), never the
// Sandbox or any other module the rest of the configuration names.

const log = (entry: Record<string, unknown>) => process.stderr.write(`${JSON.stringify(entry)}\n`);
class Refusal extends Error {}
function refuse(code: string, message: string): never {
  log({ code, message });
  throw new Refusal(code);
}

async function readDashboard(root: string): Promise<DashboardConfiguration> {
  let input: unknown;
  try {
    const path = join(root, 'config.yaml');
    if (!(await lstat(path)).isFile()) throw new Error('not a regular file');
    const document = parseDocument(await readFile(path, 'utf8'), { uniqueKeys: true });
    if (document.errors.length || document.warnings.length) throw new Error('invalid YAML');
    input = document.toJS({ maxAliasCount: 0 });
  } catch {
    // Parser diagnostics can contain the offending scalar (including a secret).
    refuse('CONFIGURATION_UNREADABLE', 'config.yaml is missing, not a regular file or not valid YAML.');
  }
  const parsed = dashboardSchema.safeParse((input as { dashboard?: unknown } | null)?.dashboard);
  if (!parsed.success)
    refuse('CONFIGURATION_INVALID', `Invalid dashboard block at ${parsed.error.issues.map(issue => ['dashboard', ...issue.path].join('.')).join(', ')}.`);
  return parsed.data;
}

async function readAuth(root: string, auth: NonNullable<DashboardConfiguration['auth']>) {
  const password = await readDashboardPassword(root, auth.passwordFile);
  if (password.status !== 'ok') refuse('DASHBOARD_PASSWORD_INVALID', `The password file ${auth.passwordFile} is ${password.reason}; run factory doctor.`);
  return { username: auth.username, password: password.password };
}

/** SHA-256 of `<root>/factory`, undefined when it is absent (a development checkout has none). Reads only the launcher. */
const launcherDigest = (root: string) =>
  readFile(join(root, 'factory')).then(
    bytes => createHash('sha256').update(bytes).digest('hex'),
    () => undefined,
  );
const releaseReplacedExit = 75;

/** Ends the process when the launcher it started under changed or vanished, so the service unit restarts it on the new release. */
async function releaseGuard(root: string): Promise<() => Promise<void>> {
  const started = await launcherDigest(root);
  return async () => {
    if (started === undefined || (await launcherDigest(root)) === started) return;
    log({ code: 'RELEASE_REPLACED', message: 'release trocada; inicie de novo' });
    process.exit(releaseReplacedExit);
  };
}

async function start(root: string) {
  const dashboard = await readDashboard(root);
  const { host, port } = dashboard.listen;
  if (!isLoopback(host) && !dashboard.auth)
    refuse('DASHBOARD_EXPOSED_WITHOUT_AUTH', `The Painel would listen on ${host}, outside loopback, without auth; set dashboard.auth or a loopback host.`);
  const auth = dashboard.auth && (await readAuth(root, dashboard.auth));
  const beforeCycle = await releaseGuard(root);
  const server = serveDashboard({ endpoint: resolve(root, 'run', 'control.sock'), ...(auth ? { auth } : {}), beforeCycle, log });
  // With no tab open no page load runs the check, so a timer runs it too; unref'd, it never keeps the process alive by itself.
  setInterval(() => void beforeCycle(), refreshSeconds * 1000).unref();
  await new Promise<void>((done, failed) => {
    server.once('error', failed);
    server.listen(port, host, done);
  }).catch((error: NodeJS.ErrnoException) =>
    refuse(error.code === 'EADDRINUSE' ? 'DASHBOARD_PORT_IN_USE' : 'DASHBOARD_LISTEN_FAILED', `The Painel cannot listen on ${host}:${port}.`),
  );
  const bound = server.address() as AddressInfo;
  const address = bound.family === 'IPv6' ? `[${bound.address}]:${bound.port}` : `${bound.address}:${bound.port}`;
  const release = releaseInstallationRoot() === undefined ? 'development' : basename(applicationRoot());
  log({ event: 'started', address, release, auth: auth !== undefined });
  if (auth && !isLoopback(host)) log({ event: 'warning', message: 'serve só HTTP; senha trafega em claro sem TLS externo ou rede cifrada' });
  return server;
}

/** Stops accepting, gives the answers in flight up to 5 s, then exits 0. */
const stopGraceMs = 5000;
function stopOnSignal(server: Awaited<ReturnType<typeof start>>) {
  const stop = () => {
    const grace = setTimeout(() => server.closeAllConnections(), stopGraceMs);
    server.close(() => {
      clearTimeout(grace);
      process.exit(0);
    });
  };
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
}

try {
  stopOnSignal(await start(await realpath(process.argv[2] ?? '.')));
} catch (error) {
  if (!(error instanceof Refusal)) log({ code: 'DASHBOARD_START_FAILED', message: 'The installation root cannot be read.' });
  process.exitCode = 2;
}
