// One real Investigation Environment attempt with the fixture agent, shared by the real-environment tests: a Factory root (shared when
// two occupants of one installation are opened), the port of its occupant over that occupant's own directory, and the command round trip
// over the agent's socket.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { TestContext } from 'node:test';
import {
  createInvestigationEnvironment,
  investigationEnvironmentRoot,
  triageOccupantKind,
  type InvestigationCommandResult,
  type InvestigationLimits,
  type InvestigationOccupantKind,
} from '../../src/sandbox/index.js';
import { until } from '../runner/budget.js';

const fixture = fileURLToPath(new URL('./investigation-agent-fixture.js', import.meta.url));
/** A canary credential the agent holds and no command inside the confinement sees. */
export const credential = `canary-${randomBytes(8).toString('hex')}`;

/** A command that ran to its end, whatever its exit code. */
export const completed = (result: InvestigationCommandResult) => {
  assert.equal(result.status, 'completed', JSON.stringify(result));
  assert.ok(result.status === 'completed');
  return result;
};

/**
 * Opens one real attempt (`t.after` stops it and removes the Factory root it created itself; a shared Factory root belongs to whoever
 * opened it) and returns how to command it over the agent's socket.
 */
export async function openAttempt(
  t: Pick<TestContext, 'after'>,
  limits: InvestigationLimits,
  options: { occupantKind?: InvestigationOccupantKind; reference?: string; factoryRoot?: string } = {},
) {
  const occupantKind = options.occupantKind ?? triageOccupantKind;
  const factoryRoot = options.factoryRoot ?? (await mkdtemp(join(tmpdir(), 'fie-')));
  const root = investigationEnvironmentRoot(occupantKind, factoryRoot);
  const port = createInvestigationEnvironment({ occupantKind, root, factoryRoot });
  const attempt = options.reference ?? `t${randomBytes(6).toString('hex')}-1`;
  const socket = join(factoryRoot, `agent-${occupantKind}-${attempt}.sock`);
  const intent = await port.plan(attempt);
  const opened = await port.open(intent, {
    limits,
    agent: {
      executable: process.execPath,
      argv: [fixture, root, factoryRoot, occupantKind, attempt, socket],
      env: { GH_TOKEN: credential, FACTORY_MCP_TOKEN: credential },
    },
  });
  t.after(async () => {
    await port.stop(intent);
    if (!options.factoryRoot) await rm(factoryRoot, { recursive: true, force: true });
  });
  assert.equal(opened.status, 'success', JSON.stringify(opened));
  assert.ok(opened.status === 'success');
  const exec = (command: string, cwd?: string) =>
    until(`the agent of ${attempt} answering ${command}`, async () => {
      try {
        return await new Promise<InvestigationCommandResult>((resolve, reject) => {
          let answer = '';
          const connection = connect(socket);
          connection.setEncoding('utf8');
          connection.on('error', reject);
          connection.on('data', chunk => (answer += chunk));
          connection.on('end', () => resolve(JSON.parse(answer) as InvestigationCommandResult));
          connection.on('connect', () => connection.write(`${JSON.stringify({ command, cwd })}\n`));
        });
      } catch (error) {
        // Only the agent not listening yet is retried; a command is never sent twice.
        if (error instanceof Error && 'code' in error && (error.code === 'ENOENT' || error.code === 'ECONNREFUSED')) return undefined;
        throw error;
      }
    });
  return { port, factoryRoot, root, attempt, socket, intent, record: opened.record, mounts: opened.mounts, exec };
}
