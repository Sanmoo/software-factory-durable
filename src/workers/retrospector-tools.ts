import type { ToolDefinition } from '#factory-pi';
import type { InvestigationShell } from '../sandbox/index.js';
import { budgetFor } from './oauth-qualification.js';

/**
 * What a Retrospector session asks of the Control: the result it registers, with the positions of the Candidates whose text it withheld
 * because it carried a known secret (their content never leaves the session). A refusal outside the format goes back to the same session as
 * a resend request; once the limit of resend requests is spent the refusal is terminal, the session ends and the attempt fails with the code.
 * There is no clone request (the clone of the repository is mounted before the session starts), no MCP and no `ask_user`.
 */
export type RetrospectorConclusion = { result: Record<string, unknown>; withheldSecrets: number[] };
export type RetrospectorConclusionAnswer = { status: 'recorded' } | { status: 'refused'; errors: { code: string; message: string }[]; terminal: boolean };
export type RetrospectorHost = { conclude(conclusion: RetrospectorConclusion): Promise<RetrospectorConclusionAnswer> };

/** The limits of ONE Retrospector session: the model budget fixed in the release for the `retro` role. */
export function retrospectorAttemptLimits(prompt: string, signal: AbortSignal) {
  if (signal.aborted) throw new Error('STALE_TOOL_CONTEXT');
  const limits = budgetFor('retro', 'retro-v1');
  if (Buffer.byteLength(prompt) > limits.promptBytes) throw new Error('WORKER_QUALIFICATION_CLOSED');
  return limits;
}

type Hooks = {
  shell: InvestigationShell;
  host: RetrospectorHost;
  /** Whether a text carries a value the session must never hand to the model. */
  withheld(text: string): boolean;
  concluded(): boolean;
  onConcluded(): void;
  /** A call of a session tool reached its implementation (operator metadata: how many times each tool ran). */
  onCall?(tool: string): void;
};
const schema = (properties: Record<string, unknown>, required: string[]) =>
  ({ type: 'object', additionalProperties: false, required, properties }) as unknown as ToolDefinition['parameters'];
const text = (value: string, details: Record<string, unknown> = {}) => ({ content: [{ type: 'text' as const, text: value }], details });
const quoted = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

/** One command in a new confinement. A killed or unavailable command is an error of that call only: the session goes on. */
async function run(hooks: Hooks, request: { command: string; cwd?: string }) {
  const result = await hooks.shell.exec(request);
  const output = result.output + (result.notice ? `\n[${result.notice}]` : '');
  if (hooks.withheld(output)) throw new Error('TOOL_OUTPUT_WITHHELD: the output carried a Factory credential and was not delivered.');
  if (result.status === 'failed') throw new Error(`${result.code}${output ? `\n${output}` : ''}`);
  return { output, exitCode: result.exitCode, signal: result.signal };
}

function bash(hooks: Hooks): ToolDefinition {
  return {
    name: 'bash',
    label: 'bash',
    executionMode: 'sequential',
    description:
      'Run one shell command in the Investigation Environment to read the clone of the repository (search with rg, read files, follow the ' +
      'history with git log/show/blame). Each call is a new confinement: no network, the clone and the index are read-only, only the ' +
      'temporary directory is writable, and no state but that directory survives between calls.',
    parameters: schema(
      {
        command: { type: 'string', minLength: 1, maxLength: 16384, description: 'The command line, run by the shell.' },
        cwd: { type: 'string', maxLength: 4096, description: 'Absolute working directory (default: the temporary directory).' },
      },
      ['command'],
    ),
    async execute(_id, args) {
      const input = args as { command?: unknown; cwd?: unknown };
      if (typeof input.command !== 'string' || !input.command.trim()) throw new Error('COMMAND_INVALID');
      const result = await run(hooks, { command: input.command, ...(typeof input.cwd === 'string' && input.cwd ? { cwd: input.cwd } : {}) });
      const status = result.signal ? `killed by ${result.signal}` : `exit code ${result.exitCode}`;
      return text(`${result.output}${result.output.endsWith('\n') || !result.output ? '' : '\n'}[${status}]`, {
        exitCode: result.exitCode,
        signal: result.signal,
      });
    },
  };
}

function read(hooks: Hooks): ToolDefinition {
  return {
    name: 'read',
    label: 'read',
    executionMode: 'sequential',
    description:
      'Read a text file by absolute path, with its line numbers: one index of the activation data, a file of the clone, or a file of the ' +
      'temporary directory. `offset` is the first line (1-based) and `limit` the number of lines (default 400).',
    parameters: schema(
      {
        path: { type: 'string', minLength: 1, maxLength: 4096, description: 'Absolute path of the file.' },
        offset: { type: 'integer', minimum: 1, maximum: 10000000 },
        limit: { type: 'integer', minimum: 1, maximum: 2000 },
      },
      ['path'],
    ),
    async execute(_id, args) {
      const input = args as { path?: unknown; offset?: unknown; limit?: unknown };
      const whole = (value: unknown, fallback: number, max: number) =>
        Number.isSafeInteger(value) && (value as number) >= 1 ? Math.min(value as number, max) : fallback;
      if (typeof input.path !== 'string' || !input.path.startsWith('/') || /[\u0000\n]/.test(input.path))
        throw new Error('READ_PATH_INVALID: an absolute path is required.');
      const first = whole(input.offset, 1, 10000000);
      const last = first + whole(input.limit, 400, 2000) - 1;
      const result = await run(hooks, { command: `cat -n -- ${quoted(input.path)} | sed -n '${first},${last}p'`, cwd: hooks.shell.temporary });
      return text(result.output || '[no line in that range]', { path: input.path, offset: first });
    },
  };
}

/** The strings of a Candidate, at any depth: a known secret in any of them withholds the Candidate as a whole. */
function candidateTexts(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return value.flatMap(candidateTexts);
  if (value !== null && typeof value === 'object') return Object.values(value).flatMap(candidateTexts);
  return [];
}

/**
 * The result as the session hands it to the Control: a Candidate carrying a known secret is withheld (its content never leaves the session)
 * and named by its position, so the Factory rejects it alone with the reason and never shows the secret.
 */
function withheldSecrets(result: Record<string, unknown>, withheld: (text: string) => boolean): RetrospectorConclusion {
  if (!Array.isArray(result.candidates)) return { result, withheldSecrets: [] };
  const withheldSecrets: number[] = [];
  const candidates = result.candidates.map((entry, position) => {
    if (!candidateTexts(entry).some(withheld)) return entry;
    withheldSecrets.push(position);
    return null;
  });
  return withheldSecrets.length ? { result: { ...result, candidates }, withheldSecrets } : { result, withheldSecrets };
}

/**
 * The fixed resend request of a result the Factory refused, modelled on the Reviewers' Resubmission request: it names the error and asks for
 * only the whole result again, in the format the agent already has, without redoing the investigation or repeating the refused result.
 */
export function retroResubmissionRequest(errors: readonly { code: string; message: string }[]): string {
  const detail = errors.map(error => `${error.code}: ${error.message}`).join(' ');
  return (
    `Your result was not accepted by the Factory, and nothing was recorded (${errors.map(error => error.code).join(', ') || 'RETRO_RESULT_INVALID'}): ${detail} ` +
    'Send ONLY the whole result again, calling `concluir_retro` with the corrected JSON: do not redo the investigation, do not read the inputs ' +
    'again, and do not repeat, quote or repair the refused result. Your tools stay available if one detail is needed, and the investigation ' +
    'you already did is what the new result states.'
  );
}

function conclude(hooks: Hooks): ToolDefinition {
  return {
    name: 'concluir_retro',
    label: 'concluir_retro',
    executionMode: 'sequential',
    description:
      'Record the result of this Retro: `works` states every Work handed to this Retro and `candidates` lists the changes proposed, ' +
      'in order of severity. A result outside the format is refused and the Factory asks again in this session, within the limit of resend ' +
      'requests: nothing is recorded, and once the limit is spent this attempt fails and the Works stay eligible for the next Retro. A ' +
      'Candidate citing a Work outside the sequence, carrying a known secret, control characters or size above the limit falls alone. Once ' +
      'accepted nothing else runs in this session, and ending without calling it records nothing.',
    parameters: {
      type: 'object',
      additionalProperties: true,
      properties: {
        works: {
          description:
            'One entry per Work handed to this Retro, in the order of the activation data: `work_id`, `state` (investigated, addressed ' +
            'or not-reached) and, when addressed, `reference` (the commit of the clone that treated it).',
        },
        candidates: {
          description:
            'The Candidates in order of severity (an empty list when this Retro proposes nothing), each with `destination` (repository or ' +
            'factory), `category` (navigation, automated-check, review-standard, agents-md, tool-economy, no-op, information-access or ' +
            'environment), `title`, `text`, `audience` (operator or maintainer; Factory only) and `evidence` (the Works that sustain it, ' +
            'each with `work_id` and `moment`).',
        },
      },
    } as unknown as ToolDefinition['parameters'],
    async execute(_id, args) {
      if (hooks.concluded()) throw new Error('RETRO_ALREADY_RECORDED: the result is recorded; nothing else runs.');
      const result = args !== null && typeof args === 'object' && !Array.isArray(args) ? (args as Record<string, unknown>) : {};
      const answer = await hooks.host.conclude(withheldSecrets(result, hooks.withheld));
      if (answer.status === 'refused') {
        if (answer.terminal) {
          // The resend limit is spent: nothing was recorded, the session ends and the attempt fails with the code of the refusal.
          const detail = answer.errors.map(error => `${error.code}: ${error.message}`).join(' ');
          hooks.onConcluded();
          throw new Error(`RETRO_RESULT_NOT_RECORDED: ${detail} Nothing was recorded; the Retro fails with a code and its Works stay eligible.`);
        }
        // Outside the format: the refusal goes back to the SAME session as a resend request, with the error.
        throw new Error(retroResubmissionRequest(answer.errors));
      }
      hooks.onConcluded();
      return text('Recorded the result of this Retro.', { recorded: true });
    },
  };
}

/** The three tools of a Retrospector session, in the order they are offered: the shell and read of the environment, and the result. */
export function retrospectorTools(hooks: Hooks): ToolDefinition[] {
  const counted = (tool: ToolDefinition): ToolDefinition => ({
    ...tool,
    async execute(...args) {
      hooks.onCall?.(tool.name);
      return tool.execute(...args);
    },
  });
  return [counted(bash(hooks)), counted(read(hooks)), counted(conclude(hooks))];
}
