import { randomUUID } from 'node:crypto';
import type { ToolDefinition } from '#factory-pi';
import type { createRecords, OutputContext } from '../records/index.js';
import type { ToolContext, ToolProjection } from '../sandbox/index.js';
import type { QuestionChannel } from './ask-user.js';
import { copyReceipt } from './bash.js';
import { openMcpTools } from './mcp-client.js';
import type { Invocation } from './worker-start.js';

/** What a Builder session on any Harness lends to the tools of its MCP Profiles: its Records, its Sandbox and where its secrets go. */
type Options = {
  sandbox: ToolProjection;
  records: Awaited<ReturnType<typeof createRecords>>;
  oauth?: { registerSecret(value: string): void } | undefined;
  questions?: QuestionChannel | undefined;
};

/**
 * The copy of an MCP result: recorded whole in this worker's Records, then written by the Sandbox owner into a new file of the guest
 * through the tool projection (the Records root is the installation's, shared with the owner). The file's guest path and size.
 */
async function copyMcpResult(options: Options, context: ToolContext, captureContext: OutputContext, text: string, signal: AbortSignal) {
  const { callId } = captureContext;
  try {
    const output = await options.records.openOutput(captureContext);
    let capture: Awaited<ReturnType<typeof output.finish>>;
    try {
      const bytes = Buffer.from(text);
      for (let offset = 0; offset < bytes.length; offset += 65536) await output.write(bytes.subarray(offset, offset + 65536));
      capture = await output.finish();
    } catch (error) {
      await output.abort().catch(() => {
        // The error of the copy is the one thrown; an output not aborted is never a finished capture.
      });
      throw error;
    }
    const reply = await options.sandbox.executeTool(
      context,
      { name: 'mcp-result', operation: 'copy', capture: { reference: capture.reference, callId, bytes: capture.bytes }, callId: randomUUID() },
      undefined,
      signal,
    );
    const { path, bytes } = copyReceipt(reply, context.workId, 'factory-mcp');
    return { path, bytes };
  } catch {
    throw new Error('MCP_RESULT_NOT_COPIED');
  }
}

export const noMcp = {
  tools: [] as ToolDefinition[],
  names: [] as string[],
  calls: undefined as Record<string, number> | undefined,
  close: async () => {
    // Without MCP Profiles there is no client to close.
  },
};
export type BuilderMcp = typeof noMcp;
/** What a Builder result tells of its MCP calls: per server, only when it had MCP Profiles active (undefined is dropped on the IPC). */
export const mcpCallsOf = (mcp: BuilderMcp) => (mcp.calls ? { ...mcp.calls } : undefined);

/**
 * The tools of the repository's active MCP Profiles for a Builder session, on either Harness, none without them; another role with MCP
 * sources is refused. Their client lives in this process, opened for this activation and closed at its end: a source's token is a secret
 * of this worker from the moment it is read, never in the model, the guest or the Records.
 */
export async function builderMcp(options: Options, invocation: Invocation, signal: AbortSignal): Promise<BuilderMcp> {
  if (!invocation.mcp) return noMcp;
  if (invocation.context.role !== 'builder') throw new Error('WORKER_POLICY_ROLE_DENIED');
  const tokens: string[] = [];
  const { phaseId: _phase, ...captureContext } = invocation.context;
  const mcp = await openMcpTools(
    invocation.mcp,
    signal,
    text => tokens.some(token => text.includes(token)) || options.questions?.containsSecret(text) === true,
    {
      // Each call is a capture of the Records (through their secret filter), its outcome or the copy of its result under the same callId.
      async call(server, tool, args) {
        const callId = randomUUID();
        await options.records.record({ ...captureContext, callId }, { kind: 'mcp-call', server, tool, arguments: args });
        return callId;
      },
      async outcome(callId, server, tool, outcome) {
        await options.records.record({ ...captureContext, callId }, { kind: 'mcp-call', server, tool, outcome });
      },
      copy: (callId, text, callSignal) => copyMcpResult(options, invocation.context, { ...captureContext, callId }, text, callSignal),
    },
  );
  for (const token of mcp.secrets) {
    tokens.push(token);
    options.records.registerSecret(token);
    options.oauth?.registerSecret(token);
  }
  return { tools: mcp.tools, names: mcp.tools.map(tool => tool.name), calls: mcp.calls, close: mcp.close };
}
