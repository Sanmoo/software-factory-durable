import { main } from '../../src/entrypoints/cli.js';

/** Runs the CLI's `main` in this process; what it prints through the console is captured as its output, one line per call. */
export async function runMain(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const stdout: string[] = [],
    stderr: string[] = [];
  const { log, error } = console;
  console.log = (line: string) => void stdout.push(line);
  console.error = (line: string) => void stderr.push(line);
  try {
    const code = await main(args);
    return { code, stdout: stdout.join('\n'), stderr: stderr.join('\n') };
  } finally {
    console.log = log;
    console.error = error;
  }
}
