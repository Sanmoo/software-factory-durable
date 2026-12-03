import { randomUUID } from 'node:crypto';
import { mkdir, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { createSdkMcpServer, query, tool, type HookCallbackMatcher, type SDKMessage, type SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import { createSyntheticSourceInfo, formatSkillsForPrompt, type PromptTemplate, type ToolDefinition } from '#factory-pi';
import { expandPromptTemplate } from '#factory-pi-prompt-templates';
import { defaultWorkerThinkingLevel, effectDescriptionLimit, effectTextWithheld, type InterruptionCause } from '../contracts/index.js';
import type { createRecords, OutputReference } from '../records/index.js';
import type { ToolProjection } from '../sandbox/index.js';
import { builderBash } from './bash.js';
import {
  claudeCodeCredentialVariables,
  claudeCodeEnvironment,
  claudeCodeExecutable,
  readClaudeCodeCredential,
  type ClaudeCodeCredential,
} from './claude-code.js';
import { builderEdit } from './edit.js';
import { reviewerRead } from './read.js';
import { builderToolNames } from './session-ref.js';
import { loadSkillPack, skillPackForRole, skillPacks } from './skill-pack.js';
import type { ClaudeCodeProfile, Invocation } from './worker-start.js';
import { builderWrite } from './write.js';

type Options = {
  profile: ClaudeCodeProfile;
  sandbox: ToolProjection;
  records: Awaited<ReturnType<typeof createRecords>>;
  oauth: { acknowledgeSecrets(values: readonly string[]): Promise<void>; registerSecret(value: string): void; publicInputIsSafe(): boolean };
};

/** The in-process MCP server that serves the Factory's tools; the Harness announces each one as `mcp__factory__<name>`. */
const server = 'factory';
export const announcedToolName = (name: string) => `mcp__${server}__${name}`;

/** One Pi tool definition behind MCP: the same schema and execution. A thrown error is the tool's error result, the text the Pi shows. */
export function mcpTool(definition: ToolDefinition, signal: AbortSignal) {
  const schema = z.fromJSONSchema(JSON.parse(JSON.stringify(definition.parameters))) as z.ZodObject;
  return tool(definition.name, definition.description, schema.shape, async args => {
    try {
      const result = await definition.execute(randomUUID(), args, signal, undefined, undefined as never);
      return {
        content: result.content.map(block =>
          block.type === 'text' ? { type: 'text' as const, text: block.text } : { type: 'image' as const, data: block.data, mimeType: block.mimeType },
        ),
      };
    } catch (error) {
      return { content: [{ type: 'text' as const, text: error instanceof Error ? error.message : String(error) }], isError: true };
    }
  });
}

/** Denies any call to a tool outside the session's set; a failure of the hook itself blocks the call. */
export function toolGuard(allowed: readonly string[]): HookCallbackMatcher {
  return {
    hooks: [
      async input =>
        input.hook_event_name === 'PreToolUse' && allowed.includes(input.tool_name)
          ? {}
          : { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'Not a Factory tool.' } },
    ],
    onFailure: 'block',
  };
}

/** The Factory prompt with the index of the role's skills (their files are read with `read` in the Sandbox), and the pack's prompt templates. */
async function factoryPrompts(invocation: Invocation, systemPrompt: string) {
  if (invocation.skillPack === undefined) return { systemPrompt, prompt: invocation.prompt };
  const selected = skillPacks[invocation.skillPack];
  const loaded = await loadSkillPack(selected.directory, selected.id);
  if (loaded.id !== selected.id) throw new Error('WORKER_SKILL_PACK_DRIFT');
  const pack = skillPackForRole(loaded, 'builder');
  const sourceInfo = createSyntheticSourceInfo(selected.guestDirectory, { source: `factory:${selected.id}`, scope: 'temporary', origin: 'package' });
  const skills = pack.skills.map(skill => ({
    name: skill.name,
    description: skill.description,
    filePath: `${selected.guestDirectory}/${skill.path}`,
    baseDir: `${selected.guestDirectory}/${skill.path.replace(/\/SKILL\.md$/, '')}`,
    sourceInfo,
    disableModelInvocation: !skill.modelInvocation,
  }));
  const templates: PromptTemplate[] = pack.prompts.map(item => ({ ...item, filePath: `${selected.guestDirectory}/${item.path}`, sourceInfo }));
  return { systemPrompt: systemPrompt + formatSkillsForPrompt(skills), prompt: expandPromptTemplate(invocation.prompt, templates) };
}

/** The role's own, new and empty Claude Code configuration and working directories, inside the worker's private profile directory. */
async function privateDirectories(profileDirectory: string) {
  const config = join(profileDirectory, 'claude-code-config');
  const work = join(profileDirectory, 'claude-code-work');
  for (const path of [config, work]) await mkdir(path, { mode: 0o700 });
  return { config, work };
}

/** The native session file the binary wrote for `sessionId`, found by name only: its content is never read. */
async function nativeSessionFile(config: string, sessionId: string | undefined) {
  if (!sessionId) return null;
  const entries = await readdir(join(config, 'projects'), { recursive: true, withFileTypes: true }).catch(() => []);
  const entry = entries.find(item => item.isFile() && item.name === `${sessionId}.jsonl`);
  return entry ? join(entry.parentPath, entry.name) : null;
}

const userMessage = (content: string | [], shouldQuery: boolean): SDKUserMessage => ({
  type: 'user',
  message: { role: 'user', content },
  parent_tool_use_id: null,
  shouldQuery,
});

/** Why the session must stop at this message: the announced inventory is not the session's set, or a model other than the profile's answered. */
export function refusalOf(message: SDKMessage, expected: readonly string[], modelId: string) {
  if (message.type === 'system' && message.subtype === 'init') {
    if ([...message.tools].sort().join() !== [...expected].sort().join()) return 'WORKER_TOOLS_DRIFT';
    if (message.model !== modelId) return 'WORKER_MODEL_MISMATCH';
  }
  if (message.type === 'assistant' && message.message.model !== modelId) return 'WORKER_MODEL_MISMATCH';
  return undefined;
}

/** For a Builder this Harness serves: the credential of the role, read from its file and registered as a secret here and with the boot owner before any use. */
async function registeredCredential(options: Options, invocation: Invocation) {
  if (invocation.context.role !== 'builder') throw new Error('WORKER_ROLE_UNSUPPORTED');
  // shortcut: the review handoff, the Question, the budget and the MCP Profiles are not on this Harness yet (the configuration refuses
  // it); each gets its own path here before the configuration accepts the Harness.
  if (invocation.handoff !== undefined || invocation.mcp !== undefined) throw new Error('WORKER_HANDOFF_UNAVAILABLE');
  const credential = await readClaudeCodeCredential(options.profile.credentialFile);
  options.records.registerSecret(credential.value);
  options.oauth.registerSecret(credential.value);
  await options.oauth.acknowledgeSecrets([credential.value]);
  if (!options.oauth.publicInputIsSafe()) throw new Error('WORKER_BOOTSTRAP_INVALID');
  return credential;
}

/**
 * One abort ends the subprocess: the owner's, the explicit Host deadline, or a critical tool failure. The first cause a tool knew is kept;
 * its command leaves this worker only through the Records secret filter, bounded.
 */
function interruption(invocation: Invocation, records: Options['records']) {
  const abort = new AbortController();
  const outside = AbortSignal.any([invocation.signal, ...(invocation.deadlineMs === undefined ? [] : [AbortSignal.timeout(invocation.deadlineMs)])]);
  const stop = () => abort.abort();
  outside.addEventListener('abort', stop, { once: true });
  if (outside.aborted) stop();
  let cause: InterruptionCause | undefined;
  return {
    abort,
    cause: () => cause,
    release: () => outside.removeEventListener('abort', stop),
    critical(known?: InterruptionCause) {
      if (known && !cause) {
        let command = effectTextWithheld;
        try {
          command = records.filterText(known.command).slice(0, effectDescriptionLimit);
        } catch {
          /* withheld, never the raw text */
        }
        cause = { ...known, command };
      }
      abort.abort();
    },
  };
}

/** The Builder's tools for its Host policies, by logical name: the Pi's definitions, executed in the Sandbox. */
function builderTools(invocation: Invocation, sandbox: ToolProjection, critical: (cause?: InterruptionCause) => void) {
  const context = invocation.context;
  const definitions: Record<string, () => ToolDefinition> = {
    write: () => builderWrite(context, sandbox, critical),
    bash: () => builderBash(context, sandbox, critical, invocation.copyOutput === true, undefined, undefined, invocation.pushPolicy),
    read: () => reviewerRead(context, sandbox, critical),
    edit: () => builderEdit(context, sandbox, critical, invocation.editSourceMaxBytes),
  };
  // The Host derives the set as for the Pi; shortcut: ask_user and handoff are not offered yet, until the Question and the review run here.
  const names = builderToolNames({ ...invocation, handoff: false }).filter(name => name in definitions);
  return names.map(name => definitions[name]!());
}

/** The environment of the subprocess, whole: nothing of the operator's is inherited, and exactly one credential, of the declared type. */
function subprocessEnvironment(profile: ClaudeCodeProfile, credential: ClaudeCodeCredential, config: string) {
  return {
    ...claudeCodeEnvironment,
    PATH: process.env.PATH ?? '',
    LANG: 'C',
    LC_ALL: 'C',
    TMPDIR: process.env.TMPDIR ?? '',
    XDG_CACHE_HOME: process.env.XDG_CACHE_HOME ?? '',
    HOME: config,
    CLAUDE_CONFIG_DIR: config,
    [claudeCodeCredentialVariables[credential.type]]: credential.value,
    ...(profile.baseUrl === undefined ? {} : { ANTHROPIC_BASE_URL: profile.baseUrl }),
  };
}

/**
 * The session's input. The prompt is first appended without inference: the binary announces its inventory before any request to the
 * model, and the turn starts only once `verified` says that inventory is the session's set. The input stays open until `finished`.
 */
function sessionInput(prompt: string) {
  let verify!: (passed: boolean) => void;
  const verified = new Promise<boolean>(resolve => (verify = resolve));
  let finish!: () => void;
  const finished = new Promise<void>(resolve => (finish = resolve));
  async function* input() {
    yield userMessage(prompt, false);
    if (!(await verified)) return;
    yield userMessage([], true);
    await finished;
  }
  return { input: input(), verify, finish };
}

/** Follows the session to the end of the Builder's turn, or to the first message that refuses it. */
async function follow(session: AsyncIterable<SDKMessage>, verify: (passed: boolean) => void, announced: readonly string[], modelId: string) {
  let sessionId: string | undefined;
  let results = 0;
  for await (const message of session) {
    const refusal = refusalOf(message, announced, modelId);
    if (refusal) return { refusal, sessionId };
    if (message.type === 'system' && message.subtype === 'init') {
      sessionId ??= message.session_id;
      verify(true);
    }
    // The first result ends the inference-free append of the prompt; the second, the Builder's turn.
    if (message.type === 'result' && ++results === 2) return { result: message, sessionId };
  }
  return { sessionId };
}

/**
 * The Builder's session on the Claude Code Harness, run by the Agent SDK with the pinned binary as a subprocess: the Factory's prompt and
 * tools (the Pi's definitions, served by MCP in this process, executed in the Sandbox), none of the binary's own tools, and none of the
 * operator's own Claude Code configuration. Called only after the worker composition synced its start evidence.
 */
export async function executeSession(options: Options, invocation: Invocation, receipt: OutputReference) {
  const { profile } = options;
  const credential = await registeredCredential(options, invocation);
  const { systemPrompt, prompt } = await factoryPrompts(invocation, profile.systemPrompt);
  const directories = await privateDirectories(profile.directory);
  const ending = interruption(invocation, options.records);
  const { signal } = ending.abort;
  const tools = builderTools(invocation, options.sandbox, cause => ending.critical(cause));
  const announced = tools.map(definition => announcedToolName(definition.name));
  const input = sessionInput(prompt);
  const session = query({
    prompt: input.input,
    options: {
      pathToClaudeCodeExecutable: claudeCodeExecutable(),
      abortController: ending.abort,
      cwd: directories.work,
      env: subprocessEnvironment(profile, credential, directories.config),
      tools: [],
      mcpServers: { [server]: createSdkMcpServer({ name: server, version: '1.0.0', tools: tools.map(definition => mcpTool(definition, signal)) }) },
      strictMcpConfig: true,
      settingSources: [],
      systemPrompt,
      model: profile.modelId,
      effort: profile.thinkingLevel ?? defaultWorkerThinkingLevel,
      permissionMode: 'dontAsk',
      allowedTools: announced,
      hooks: { PreToolUse: [toolGuard(announced)] },
    },
  });
  let followed: Awaited<ReturnType<typeof follow>> = { sessionId: undefined };
  try {
    followed = await follow(session, input.verify, announced, profile.modelId);
  } catch (error) {
    if (!signal.aborted) throw error;
  } finally {
    ending.release();
    input.verify(false);
    input.finish();
    session.close();
  }
  if (followed.refusal) throw new Error(followed.refusal);
  const cause = ending.cause();
  return {
    status: !signal.aborted && followed.result?.subtype === 'success' ? ('completed' as const) : ('interrupted' as const),
    receipt,
    sessionFile: await nativeSessionFile(directories.config, followed.sessionId),
    sessionTools: tools.map(definition => definition.name).sort(),
    ...(cause ? { cause } : {}),
  };
}
