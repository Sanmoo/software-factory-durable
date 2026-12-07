import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import { createDaytonaSdkService } from '../../src/sandbox/daytona/sdk-service.js';

// The production service against a local stand-in of the Daytona API (`DAYTONA_V2_API_URL`): what the SDK puts on the wire.
test('a new Sandbox is created with the profile size fixed: each limit equals its request, CPU in cores of two vCPUs', async t => {
  const bodies: unknown[] = [];
  const server = createServer((request, response) => {
    let body = '';
    request.on('data', chunk => (body += chunk));
    request.on('end', () => {
      if (request.method === 'POST' && request.url === '/sandboxes') bodies.push(JSON.parse(body));
      response.writeHead(500, { 'content-type': 'application/json' }).end('{"error":"stand-in"}');
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const previous = process.env['DAYTONA_V2_API_URL'];
  process.env['DAYTONA_V2_API_URL'] = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  t.after(() => {
    server.close();
    if (previous === undefined) delete process.env['DAYTONA_V2_API_URL'];
    else process.env['DAYTONA_V2_API_URL'] = previous;
  });
  const created = await createDaytonaSdkService({ apiKey: 'dtn_' + 'test-key' }).createSandbox({
    image: 'img_1',
    region: 'us-1',
    cpu: 4,
    memoryGiB: 8,
    diskGiB: 20,
    labels: {},
    env: {},
    deleteAfterSeconds: 600,
  });
  assert.equal(created.ok, false);
  assert.equal(bodies.length, 1);
  const body = bodies[0] as Record<string, unknown>;
  assert.deepEqual(Object.fromEntries(Object.entries(body).filter(([key]) => /^(cpu|cores|memory|disk)/.test(key) && key !== 'cpu_arch')), {
    cpu: 2,
    cores_max: 2,
    memory_mib: 8192,
    memory_max_mib: 8192,
    disk_mib: 20480,
    disk_max_mib: 20480,
  });
});
