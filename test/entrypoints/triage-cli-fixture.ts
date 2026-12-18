// The operator of a world whose Control runs in this process: the CLI's `main`, in-process, over the controller socket.
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { serveControl } from '../../src/entrypoints/controller/serve.js';
import type { triageWorld } from '../control/triage-investigation-fixture.js';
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

/** The operator of a world: a command's view in `--json`, and the same command printed as the Operator reads it in `text`. */
export type InProcessOperator = ((...args: string[]) => Promise<CliResult>) & { text: (...args: string[]) => Promise<CliResult> };

/** Runs the CLI's `main` in-process against the world's Control over the same socket; what it prints is captured as its output. */
export async function inProcessOperator(t: { after(fn: () => Promise<void> | void): void }, w: World): Promise<InProcessOperator> {
  await serve(t, w);
  return Object.assign(cliOf(w, 'json'), { text: cliOf(w, 'text') });
}

/** The `main` of this process against the world's Control: `--json` for the view, the command as given for the text the Operator reads. */
function cliOf(w: World, format: 'json' | 'text') {
  return async (...args: string[]): Promise<CliResult> => {
    const result = await runMain([...args, '--root', w.root, ...(format === 'json' ? ['--json'] : [])]);
    return { ...result, json: result.stdout ? JSON.parse(result.stdout) : undefined };
  };
}
