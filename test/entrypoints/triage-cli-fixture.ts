// The operator of a Triage world, through the REAL CLI over the controller socket: as a process, or the same `main` in-process.
import { spawn } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { serveControl } from '../../src/entrypoints/controller/serve.js';
import type { triageWorld } from '../control/triage-investigation-fixture.js';
import { ended } from '../runner/budget.js';
import { runMain } from './cli-main.fixture.js';

/** Any installation whose Control runs in this process: its root and its Control. */
type World = Pick<Awaited<ReturnType<typeof triageWorld>>, 'root' | 'control'>;
export type CliResult = { code: number | null; stdout: string; stderr: string; json: unknown };

/** Serves the world's Control on the installation's operator socket. */
async function serve(t: { after(fn: () => Promise<void> | void): void }, w: World) {
  await mkdir(join(w.root, 'run'), { recursive: true, mode: 0o700 });
  const status = (await w.control().inspect({ kind: 'status' })) as { controller_run_id: string };
  const server = await serveControl(join(w.root, 'run', 'control.sock'), w.control(), status.controller_run_id, () => {});
  t.after(() => server.close());
}

/** Runs the built CLI against the world's Control, one process per command. */
export async function operator(t: { after(fn: () => Promise<void> | void): void }, w: World) {
  await serve(t, w);
  return processCli(w);
}

/** Runs the CLI's `main` in-process against the world's Control over the same socket; what it prints is captured as its output. */
export async function inProcessOperator(t: { after(fn: () => Promise<void> | void): void }, w: World) {
  await serve(t, w);
  return Object.assign(inProcessCli(w), { text: inProcessText(w) });
}

/** Both operators over one socket: `main` in-process for the views, the process for what only the process shows. */
export async function operators(t: { after(fn: () => Promise<void> | void): void }, w: World) {
  await serve(t, w);
  return { cli: inProcessCli(w), processCli: processCli(w) };
}

function processCli(w: World) {
  return async (...args: string[]): Promise<CliResult> => {
    const child = spawn(process.execPath, [resolve('dist/src/entrypoints/cli.js'), ...args, '--root', w.root, '--json'], {
      env: { PATH: process.env.PATH ?? '', HOME: '/forbidden-personal-profile' },
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true,
    });
    let stdout = '',
      stderr = '';
    child.stdout.on('data', data => (stdout += String(data)));
    child.stderr.on('data', data => (stderr += String(data)));
    const { code } = await ended(child, () => `factory ${args.join(' ')}`);
    return { code, stdout, stderr, json: stdout ? JSON.parse(stdout) : undefined };
  };
}

function inProcessCli(w: World) {
  return async (...args: string[]): Promise<CliResult> => {
    const result = await runMain([...args, '--root', w.root, '--json']);
    return { ...result, json: result.stdout ? JSON.parse(result.stdout) : undefined };
  };
}

/** The same `main` in-process, printing the text the Operator reads: the command as given, without `--json` added. */
function inProcessText(w: World) {
  return async (...args: string[]): Promise<CliResult> => {
    const result = await runMain([...args, '--root', w.root]);
    return { ...result, json: result.stdout ? JSON.parse(result.stdout) : undefined };
  };
}
