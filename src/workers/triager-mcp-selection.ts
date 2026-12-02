import { join } from 'node:path';
import { z } from 'zod';

// Which MCP sources and tools an attempt of the Triager gets from the installation's registered and active MCP Profiles. No I/O: the
// client that connects to them is triager-mcp.ts.

/** What the installation registered (`mcpServers`, `mcpProfiles`) and activated (`triager.mcpProfiles`). */
export type McpRegistration = {
  servers: readonly { id: string; url: string; tokenFile?: string | undefined }[];
  profiles: readonly { id: string; server: string; tools: 'all' | readonly string[] }[];
  /** Ids of the active MCP Profiles: they add up, for every Triage of the installation. */
  active: readonly string[];
  /** How long one request to a server may take (default 60 s). */
  requestTimeoutMs?: number;
  /** How long a server has to answer when the session starts (default 10 s). */
  startupTimeoutMs?: number;
};

export const triagerMcpSchema = z.strictObject({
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
/** The MCP part of an attempt's bootstrap: one source per server with an active profile, with the union of what its profiles select. */
export type TriagerMcp = z.infer<typeof triagerMcpSchema>;

/** The servers the active profiles select from, each with the union of their selections (`all` wins). An unknown reference is refused. */
export function activeMcpSources(root: string, registration: McpRegistration): TriagerMcp {
  const sources = new Map<string, TriagerMcp['sources'][number]>();
  for (const id of registration.active) {
    const profile = registration.profiles.find(item => item.id === id);
    const server = registration.servers.find(item => item.id === profile?.server);
    if (!profile || !server) throw new Error('TRIAGER_MCP_PROFILE_UNKNOWN');
    const known = sources.get(server.id) ?? {
      server: server.id,
      url: server.url,
      tokenFile: server.tokenFile ? join(root, server.tokenFile) : null,
      tools: [],
    };
    const tools = known.tools === 'all' || profile.tools === 'all' ? ('all' as const) : [...new Set([...known.tools, ...profile.tools])];
    sources.set(server.id, { ...known, tools });
  }
  return {
    requestTimeoutMs: registration.requestTimeoutMs ?? 60_000,
    startupTimeoutMs: registration.startupTimeoutMs ?? 10_000,
    sources: [...sources.values()],
  };
}
