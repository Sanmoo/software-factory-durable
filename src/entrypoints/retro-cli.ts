// The `factory retros` and `factory retro ...` commands, run against the controller of the installation; what a line asks for and the exit
// code of the answer are decided in retro-cli-arguments.ts.
import { parseRetroCommand, retroResponseCode, retroUsage, type ParsedRetroCommand } from './retro-cli-arguments.js';
import { againstController, exchangeOnce, operatorRoot, print, type OperatorExchange } from './operator-cli.js';

async function send(root: string, parsed: ParsedRetroCommand, exchange: OperatorExchange): Promise<number> {
  const response = await exchangeOnce(exchange, root, parsed.request, parsed.requestId);
  print(response.payload, parsed.json);
  return retroResponseCode(response);
}

/** Whether a command line belongs here. */
export const isRetroCommand = (command: string | undefined) => command === 'retro' || command === 'retros';
/** Runs one `retros`/`retro` command line against the controller of the installation; returns the process exit code. */
export async function retroCommand(args: string[], deps: { installation: string | undefined; exchange: OperatorExchange }): Promise<number> {
  const parsed = parseRetroCommand(args);
  if (!parsed) {
    console.error(JSON.stringify({ code: 'INVALID_ARGUMENTS', message: `factory <${retroUsage}> [--root <installation>] [--json] [--request-id <id>]` }));
    return 2;
  }
  const root = await operatorRoot(parsed.root, deps.installation);
  if (root === undefined) return 2;
  return againstController(parsed.request.mode === 'accept', () => send(root, parsed, deps.exchange));
}
