import { join } from 'node:path';
import type { McpSources } from '../platform/host/index.js';

// Which MCP sources and tools an agent gets from the installation's registered MCP Profiles and the ones active for it (the Triager's
// `triager.mcpProfiles`, a repository's `repositories[].mcpProfiles` for its Builder). No I/O: the client that connects to them is mcp-client.ts.

export type { McpSources };

/** What the installation registered (`mcpServers`, `mcpProfiles`) and the ids active for one agent. */
export type McpRegistration = {
  servers: readonly { id: string; url: string; tokenFile?: string | undefined }[];
  profiles: readonly { id: string; server: string; tools: 'all' | readonly string[] }[];
  /** Ids of the active MCP Profiles: they add up. */
  active: readonly string[];
  /** How long one request to a server may take (default 60 s). */
  requestTimeoutMs?: number;
  /** How long a server has to answer when the session starts (default 10 s). */
  startupTimeoutMs?: number;
};

/** The servers the active profiles select from, each with the union of their selections (`all` wins). An unknown reference is refused. */
export function activeMcpSources(root: string, registration: McpRegistration): McpSources {
  const sources = new Map<string, McpSources['sources'][number]>();
  for (const id of registration.active) {
    const profile = registration.profiles.find(item => item.id === id);
    const server = registration.servers.find(item => item.id === profile?.server);
    if (!profile || !server) throw new Error('MCP_PROFILE_UNKNOWN');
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
