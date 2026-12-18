import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { CredentialIssuanceError } from '../../src/contracts/index.js';
import { createSandbox, type BootRef, type EnvironmentRef } from '../../src/sandbox/index.js';
import { createLizardSdkService } from '../../src/sandbox/lizard/sdk-service.js';

// The production service against a local stand-in of the Lizard API (`LIZARD_API_URL`): what the SDK puts on the wire for the slice the
// adapter uses. No Lizard account, no network beyond 127.0.0.1.
const key = ['liz', 'wire-key'].join('_');
type Seen = { method: string; url: string; apiKey: string | undefined; body: Record<string, unknown> | null };

function standIn(answer: (seen: Seen) => { status: number; body: unknown }) {
  const seen: Seen[] = [];
  const server = createServer((request, response) => {
    let text = '';
    request.on('data', chunk => (text += chunk));
    request.on('end', () => {
      const entry: Seen = {
        method: request.method ?? '',
        url: request.url ?? '',
        apiKey: request.headers['x-api-key'] as string | undefined,
        body: text ? (JSON.parse(text) as Record<string, unknown>) : null,
      };
      seen.push(entry);
      const { status, body } = answer(entry);
      response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
    });
  });
  return { seen, server };
}

async function served(t: { after(fn: () => unknown): void }, answer: (seen: Seen) => { status: number; body: unknown }) {
  const { seen, server } = standIn(answer);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const previous = process.env['LIZARD_API_URL'];
  process.env['LIZARD_API_URL'] = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  t.after(() => {
    server.close();
    if (previous === undefined) delete process.env['LIZARD_API_URL'];
    else process.env['LIZARD_API_URL'] = previous;
  });
  return seen;
}

const projects = { status: 200, body: [{ id: 'proj_acme', name: 'Acme', slug: 'acme' }] };

test('a Sandbox of the profile is created from its snapshot with the metadata, the size, the region and the deadline, and read back', async t => {
  const seen = await served(t, entry => {
    if (entry.url === '/api/projects') return projects;
    if (entry.method === 'POST' && entry.url === '/api/sandboxes') return { status: 200, body: { sandboxId: 'sbx_1' } };
    if (entry.method === 'GET' && entry.url === '/api/sandboxes/sbx_1')
      return {
        status: 200,
        body: {
          sandboxId: 'sbx_1',
          template: 'base',
          status: 'running',
          size: 'small',
          region: 'us-east-1',
          startedAt: '2026-12-12T00:00:00.000Z',
          endAt: '2026-12-12T00:10:00.000Z',
          metadata: { 'factory-installation': 'acme' },
        },
      };
    return { status: 404, body: { code: 'not_found' } };
  });
  const created = await createLizardSdkService({ apiKey: key, projectId: 'proj_acme' }).createSandbox({
    template: 'base',
    snapshotId: 'snap_1',
    size: 'small',
    region: 'us-east-1',
    metadata: { 'factory-installation': 'acme' },
    deleteAfterSeconds: 600,
  });
  assert.ok(created.ok);
  if (!created.ok) return;
  const post = seen.find(entry => entry.method === 'POST');
  assert.deepEqual(Object.fromEntries(Object.entries(post!.body!).filter(([field]) => field !== 'template')) as Record<string, unknown>, {
    snapshotId: 'snap_1',
    size: 'small',
    timeoutMs: 600_000,
    onTimeout: 'delete',
    projectId: 'proj_acme',
    metadata: { 'factory-installation': 'acme' },
    region: 'us-east-1',
  });
  assert.equal(post!.body!['template'], 'base');
  // The port answers with Lizard's own read: the state, the labels and the deadline of the Sandbox.
  assert.deepEqual(created.value, {
    id: 'sbx_1',
    state: 'running',
    metadata: { 'factory-installation': 'acme' },
    size: 'small',
    region: 'us-east-1',
    startedAt: '2026-12-12T00:00:00.000Z',
    endAt: '2026-12-12T00:10:00.000Z',
  });
  // The key reaches the API in the header the SDK sends, never in a body.
  assert.equal(seen.filter(entry => entry.apiKey !== key).length, 0);
  assert.doesNotMatch(JSON.stringify(seen.map(entry => entry.body)), new RegExp(key));
});

test('a key the API refuses and an API that does not answer are told apart, without the key', async t => {
  const refused = await served(t, entry =>
    entry.url === '/api/projects' ? { status: 401, body: { message: `Invalid API key ${key}` } } : { status: 404, body: {} },
  );
  const service = createLizardSdkService({ apiKey: key, projectId: 'proj_refused' });
  const banned = await service.projects();
  assert.deepEqual(banned.ok ? null : [banned.failure.kind, banned.failure.detail?.includes(key)], ['unauthorized', false]);
  assert.equal(refused.length, 1);
  // A closed port: the API did not answer at all.
  const previous = process.env['LIZARD_API_URL'];
  process.env['LIZARD_API_URL'] = 'http://127.0.0.1:9';
  t.after(() => {
    if (previous === undefined) delete process.env['LIZARD_API_URL'];
    else process.env['LIZARD_API_URL'] = previous;
  });
  const down = await createLizardSdkService({ apiKey: key, projectId: 'proj_down' }).projects();
  assert.equal(down.ok ? null : down.failure.kind, 'unreachable');
});

test('a fetch credential that does not come fails the start and the preservation gate with their codes and the cause, never the token', async t => {
  const root = await mkdtemp(join(tmpdir(), 'factory-lizard-credential-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const token = 'ghs_' + 'syntheticFetchTokenInAMessage';
  const sandboxFailingWith = (error: unknown) =>
    createSandbox({
      root,
      adapter: 'lizard',
      repositoryFetch: {
        fetch: async () => {
          throw error;
        },
        revoke: async () => ({ kind: 'revoked' as const, nextStep: 'synthetic' }),
      },
    });
  const environment = `env-${'a'.repeat(64)}` as EnvironmentRef;
  const configuration = {
    adapter: 'lizard',
    schemaVersion: 1,
    installation: 'acme',
    apiKeyFile: 'credentials/lizard-api-key',
    projectId: 'proj_acme',
    region: 'us-east-1',
    size: 'small',
  };
  const attempt = async (error: unknown) => {
    const sandbox = sandboxFailingWith(error);
    return [
      await sandbox.start({ environment, configuration, checkout: { repository: 'acme/shop', commit: '1'.repeat(40), installationId: 2 } }),
      await sandbox.preservationGate({ environment, boot: 'boot-1' as BootRef, repository: 'acme/shop', installationId: 2, branch: 'factory/work-1' }),
    ];
  };
  const github = await attempt(new CredentialIssuanceError('GITHUB_ACCESS_DENIED', 'known-rejected', token, 403, 'Resource not accessible by integration'));
  const cause = 'GITHUB_ACCESS_DENIED HTTP 403: Resource not accessible by integration';
  assert.deepEqual(github, [
    { status: 'failure', code: 'CHECKOUT_CREDENTIAL_UNAVAILABLE', detail: cause },
    { status: 'unavailable', code: 'CHECKOUT_CREDENTIAL_UNAVAILABLE', detail: cause },
  ]);
  // Neither a status nor a message when GitHub did not answer: the code alone.
  assert.deepEqual(
    (await attempt(new CredentialIssuanceError('GITHUB_TOKEN_ISSUANCE_UNKNOWN', 'unknown', token))).map(result => 'detail' in result && result.detail),
    ['GITHUB_TOKEN_ISSUANCE_UNKNOWN', 'GITHUB_TOKEN_ISSUANCE_UNKNOWN'],
  );
  const other = await attempt(new RangeError(`bad ${token}`));
  assert.deepEqual(
    other.map(result => 'detail' in result && result.detail),
    ['RangeError', 'RangeError'],
  );
  assert.doesNotMatch(JSON.stringify([github, other]), new RegExp(token));
});
