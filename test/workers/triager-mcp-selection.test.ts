import assert from 'node:assert/strict';
import { test } from 'node:test';
import { activeMcpSources, type McpRegistration } from '../../src/workers/triager-mcp-selection.js';

// What an attempt's bootstrap carries of the installation's MCP Profiles: one source per server of an active profile.
const registration = (overrides: Partial<McpRegistration> = {}): McpRegistration => ({
  servers: [
    { id: 'fonte', url: 'https://fonte.example/mcp', tokenFile: 'credentials/fonte-token' },
    { id: 'outra', url: 'https://outra.example/mcp' },
  ],
  profiles: [
    { id: 'erros', server: 'fonte', tools: ['buscar_erros', 'consultar_trace'] },
    { id: 'traces', server: 'fonte', tools: ['consultar_trace', 'listar'] },
    { id: 'tudo', server: 'fonte', tools: 'all' },
    { id: 'outra', server: 'outra', tools: ['ler'] },
  ],
  active: ['erros'],
  ...overrides,
});

test('the active profiles select their tools; the token file is resolved under the installation root; the time limits have defaults', () => {
  assert.deepEqual(activeMcpSources('/srv/factory', registration()), {
    requestTimeoutMs: 60_000,
    startupTimeoutMs: 10_000,
    sources: [
      { server: 'fonte', url: 'https://fonte.example/mcp', tokenFile: '/srv/factory/credentials/fonte-token', tools: ['buscar_erros', 'consultar_trace'] },
    ],
  });
  const timed = activeMcpSources('/srv/factory', registration({ active: ['outra'], requestTimeoutMs: 300, startupTimeoutMs: 200 }));
  assert.deepEqual(timed, {
    requestTimeoutMs: 300,
    startupTimeoutMs: 200,
    sources: [{ server: 'outra', url: 'https://outra.example/mcp', tokenFile: null, tools: ['ler'] }],
  });
});

test('two active profiles of one server add up to one source; `all` wins over any list; other servers are sources of their own', () => {
  const tools = (active: string[]) => activeMcpSources('/r', registration({ active })).sources.map(source => [source.server, source.tools]);
  assert.deepEqual(tools(['erros', 'traces']), [['fonte', ['buscar_erros', 'consultar_trace', 'listar']]]);
  assert.deepEqual(tools(['erros', 'tudo']), [['fonte', 'all']]);
  assert.deepEqual(tools(['tudo', 'traces']), [['fonte', 'all']]);
  assert.deepEqual(tools(['erros', 'outra']), [
    ['fonte', ['buscar_erros', 'consultar_trace']],
    ['outra', ['ler']],
  ]);
  assert.deepEqual(tools([]), [], 'without an active profile no source is selected');
});

test('an active profile that is not registered, or whose server is not, is refused', () => {
  assert.throws(() => activeMcpSources('/r', registration({ active: ['ausente'] })), /^Error: TRIAGER_MCP_PROFILE_UNKNOWN$/);
  const orphan = registration({ profiles: [{ id: 'solto', server: 'nenhum', tools: 'all' }], active: ['solto'] });
  assert.throws(() => activeMcpSources('/r', orphan), /^Error: TRIAGER_MCP_PROFILE_UNKNOWN$/);
});
