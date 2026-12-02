import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { listen, protocolVersion, type Envelope } from '../../src/protocol/index.js';
import { workerRuntimeDirectory } from '../../src/platform/host/index.js';

/**
 * A scripted owner endpoint for the real Workers facade and Protocol: it records every request, answers a launch as requested, then
 * reports the worker started with `receipt` and completed with `completion`.
 */
export async function scriptedOwner(
  t: { after(fn: () => Promise<void>): void },
  binding: { workId: string; environmentRef: string; bootRef: string },
  receipt: { workId: string; id: string },
  completion: Record<string, unknown>,
) {
  const { workId, environmentRef, bootRef: boot } = binding;
  const root = await mkdtemp(join(tmpdir(), 'sf-owner-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const environment = join(root, 'environments', environmentRef);
  await mkdir(environment, { recursive: true, mode: 0o700 });
  await writeFile(join(environment, 'owner.json'), JSON.stringify({ workId, environment: environmentRef }), { mode: 0o600 });
  await writeFile(join(environment, 'current.json'), JSON.stringify({ environment: environmentRef, boot }), { mode: 0o600 });
  const runtime = workerRuntimeDirectory(root, boot);
  await mkdir(runtime, { recursive: true, mode: 0o700 });
  await writeFile(join(runtime, 'owner.json'), JSON.stringify({ environment: environmentRef, boot }), { mode: 0o600 });
  const received: Envelope[] = [];
  const server = await listen(
    join(runtime, 'owner'),
    {
      async message(request, channel) {
        received.push(request);
        if (request.kind !== 'launch-worker') return;
        const launch = request.message_id;
        const context = request.payload.context as { executionId: string; invocationId: string };
        await channel.send({
          protocol_version: protocolVersion,
          controller_run_id: null,
          message_id: launch,
          reply_to: launch,
          kind: 'worker-launch-result',
          payload: { status: 'requested', worker: context.invocationId },
        });
        const frame = (kind: string, payload: Record<string, unknown>) =>
          channel.send({ protocol_version: protocolVersion, controller_run_id: null, message_id: launch, reply_to: launch, kind, payload: payload as never });
        void (async () => {
          await frame('worker-started', { receipt, invocation: { executionId: context.executionId, invocationId: context.invocationId } });
          await frame('worker-completed', completion);
        })();
      },
    },
    { kind: 'host-boot', binding },
  );
  t.after(() => server.close());
  return { root, received };
}
