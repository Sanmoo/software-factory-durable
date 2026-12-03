import { z } from 'zod';

/**
 * The MCP part of an agent's bootstrap (the Triager's attempt, the Builder's Execution): one source per server with an active MCP Profile,
 * with the union of what its profiles select. The token stays in its file: the bootstrap carries the path, read by the agent process.
 */
export const mcpSourcesSchema = z.strictObject({
  requestTimeoutMs: z.number().int().positive(),
  startupTimeoutMs: z.number().int().positive(),
  sources: z.array(
    z.strictObject({
      server: z.string().min(1),
      url: z.url(),
      /** Absolute path of the server's token file, read by the agent: the token itself is never written anywhere else. */
      tokenFile: z.string().min(1).nullable(),
      tools: z.union([z.literal('all'), z.array(z.string().min(1))]),
    }),
  ),
});
export type McpSources = z.infer<typeof mcpSourcesSchema>;
