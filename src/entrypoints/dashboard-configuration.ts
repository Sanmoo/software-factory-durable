import { lstat, readFile } from 'node:fs/promises';
import { BlockList, isIP } from 'node:net';
import { join } from 'node:path';
import type { Diagnostic } from '../contracts/index.js';
import type { DashboardConfiguration } from './configuration-schema.js';

// Kept apart from configuration.ts so the Painel composition reads its block without reaching the Sandbox.

export { dashboardSchema, type DashboardConfiguration } from './configuration-schema.js';

const loopback = new BlockList();
loopback.addSubnet('127.0.0.0', 8, 'ipv4');
loopback.addAddress('::1', 'ipv6');
/** Loopback is 127.0.0.0/8 or ::1; `host` is an IP literal. */
export const isLoopback = (host: string) => loopback.check(host, isIP(host) === 6 ? 'ipv6' : 'ipv4');

export const dashboardPasswordMinimum = 16;
export type DashboardPassword = { status: 'ok'; password: string } | { status: 'invalid'; reason: 'missing' | 'mode' | 'short' };
/** Reads the Painel password: a regular file of mode 0600, at least 16 characters once a final line break is dropped. */
export async function readDashboardPassword(root: string, passwordFile: string): Promise<DashboardPassword> {
  const path = join(root, passwordFile);
  let content: string;
  try {
    const info = await lstat(path);
    if (!info.isFile()) return { status: 'invalid', reason: 'missing' };
    if ((info.mode & 0o777) !== 0o600) return { status: 'invalid', reason: 'mode' };
    content = await readFile(path, 'utf8');
  } catch {
    return { status: 'invalid', reason: 'missing' };
  }
  const password = content.replace(/\r?\n$/, '');
  return [...password].length < dashboardPasswordMinimum ? { status: 'invalid', reason: 'short' } : { status: 'ok', password };
}

const passwordProblem = {
  missing: 'is missing or not a regular file',
  mode: 'does not have mode 0600',
  short: `has fewer than ${dashboardPasswordMinimum} characters`,
};
/** What doctor can tell about the Painel without starting it: a listen address it would refuse and the password file. */
export async function dashboardDiagnostics(root: string, dashboard: DashboardConfiguration): Promise<Diagnostic[]> {
  const exposed = !isLoopback(dashboard.listen.host);
  const checks: Diagnostic[] = [
    {
      id: 'dashboard:listen',
      status: exposed && !dashboard.auth ? 'blocked' : 'ok',
      message:
        exposed && !dashboard.auth
          ? `The Painel listens on ${dashboard.listen.host}, outside loopback, without auth; factory web refuses to start.`
          : `The Painel listens on ${dashboard.listen.host}:${dashboard.listen.port}${dashboard.auth ? ' with auth' : ''}; whether it runs or the port is free is not checked.`,
      nextStep: 'Operator sets `dashboard.auth`, or a loopback `dashboard.listen.host`, in config.yaml.',
    },
  ];
  if (!dashboard.auth) return checks;
  const password = await readDashboardPassword(root, dashboard.auth.passwordFile);
  checks.push({
    id: 'dashboard:password-file',
    status: password.status === 'ok' ? 'ok' : 'blocked',
    message: password.status === 'ok' ? 'The Painel password file is valid.' : `The Painel password file ${passwordProblem[password.reason]}.`,
    nextStep: `Operator writes a password of at least ${dashboardPasswordMinimum} characters to \`${dashboard.auth.passwordFile}\` with mode 0600.`,
  });
  return checks;
}
